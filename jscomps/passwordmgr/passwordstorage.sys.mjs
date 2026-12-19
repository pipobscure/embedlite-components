/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The login storage of the embedding: desktop Firefox's (logins.json), or,
// once the application has chosen a credential provider, the provider's
// logins (see EmbedLiteCredentials.sys.mjs). EmbedLiteGlobalHelper maps
// resource://passwordmgr/ here in place of the engine's own copy.
//
// With a provider, the provider matches logins to pages, stores them and
// keeps their passwords; nothing of them is written to the profile. Logins
// saved in logins.json before stay there, unused until the provider is
// removed again. Searching a locked provider finds nothing, and saving to or
// changing a login in a locked provider unlocks it first.

import { LoginManagerStorage_json } from "resource://gre/modules/storage-json.sys.mjs";
import { LoginManagerRustStorage } from "resource://gre/modules/storage-rust.sys.mjs";
import { LoginManagerRustMirror } from "resource://gre/modules/LoginManagerRustMirror.sys.mjs";

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  EmbedLiteCredentials:
    "resource://embedlite-components/EmbedLiteCredentials.sys.mjs",
  LoginHelper: "resource://gre/modules/LoginHelper.sys.mjs",
});

const LoginInfo = Components.Constructor(
  "@mozilla.org/login-manager/loginInfo;1",
  "nsILoginInfo",
  "init"
);

// Logins of the provider carry its ids in their GUIDs.
const GUID_PREFIX = "credential-provider:";

function providerId(guid) {
  return guid?.startsWith(GUID_PREFIX) ? guid.slice(GUID_PREFIX.length) : null;
}

export class LoginManagerStorage extends LoginManagerStorage_json {
  static #storage = null;
  static #initializationPromise = null;

  // The provider's logins found last, by GUID, for searches by GUID: the
  // login manager looks up a login picked from earlier results that way.
  #found = new Map();

  static create(callback) {
    if (!this.#initializationPromise) {
      this.#storage = new LoginManagerStorage();
      let rustStorage = new LoginManagerRustStorage();
      this.#initializationPromise = this.#storage
        .initialize()
        .then(() => rustStorage.initialize())
        .then(() => {
          new LoginManagerRustMirror(this.#storage, rustStorage);
        });
    }

    this.#initializationPromise.then(() => callback?.());

    return this.#storage;
  }

  get #useProvider() {
    return lazy.EmbedLiteCredentials.enabled;
  }

  // A login of the provider for the page that asked. The provider has
  // decided that it belongs to the page, so it takes the page's origin, and
  // a login for a form fills any form of the page.
  #toLoginInfo(login, origin, httpRealm) {
    let info = new LoginInfo(
      origin,
      httpRealm ? null : "",
      httpRealm || null,
      login.username || "",
      login.password || "",
      login.usernameField || "",
      login.passwordField || ""
    );
    info.QueryInterface(Ci.nsILoginMetaInfo);
    info.guid = GUID_PREFIX + login.id;
    for (let field of ["timeCreated", "timeLastUsed", "timePasswordChanged"]) {
      if (Number.isFinite(login[field])) {
        info[field] = login[field];
      }
    }
    return info;
  }

  // The provider's answer about a login, completed from the login it was
  // asked about.
  #merge(login, answer) {
    return {
      id: answer?.id,
      username: answer?.username ?? login.username,
      password: answer?.password ?? login.password,
      usernameField: answer?.usernameField ?? login.usernameField,
      passwordField: answer?.passwordField ?? login.passwordField,
      timeCreated: answer?.timeCreated,
      timeLastUsed: answer?.timeLastUsed,
      timePasswordChanged: answer?.timePasswordChanged,
    };
  }

  #remember(logins) {
    for (let login of logins) {
      this.#found.set(login.guid, login);
    }
    return logins;
  }

  async searchLoginsAsync(matchData, includeDeleted) {
    if (!this.#useProvider) {
      return super.searchLoginsAsync(matchData, includeDeleted);
    }

    if ("guid" in matchData) {
      let login = this.#found.get(matchData.guid);
      return login ? [login] : [];
    }
    if (!matchData.origin) {
      return [];
    }

    let result;
    try {
      let httpRealm = matchData.httpRealm ?? null;
      result = await lazy.EmbedLiteCredentials.request({
        type: "search",
        origin: matchData.origin,
        formActionOrigin: httpRealm ? null : matchData.formActionOrigin || "",
        httpRealm,
      });
    } catch (error) {
      if (!["locked", "unavailable", "cancelled"].includes(error.code)) {
        console.warn("Credential provider search failed:", error.code);
      }
      return [];
    }

    let logins = (result.logins || [])
      .filter(login => login && login.id != null && login.password)
      .map(login =>
        this.#toLoginInfo(login, matchData.origin, matchData.httpRealm)
      );
    return this.#remember(logins);
  }

  async countLoginsAsync(origin, formActionOrigin, httpRealm) {
    if (!this.#useProvider) {
      return super.countLoginsAsync(origin, formActionOrigin, httpRealm);
    }
    if (!origin) {
      return 0;
    }
    let logins = await this.searchLoginsAsync({
      origin,
      formActionOrigin: formActionOrigin || null,
      httpRealm: httpRealm || null,
    });
    return logins.length;
  }

  async getAllLogins(includeDeleted) {
    if (!this.#useProvider) {
      return super.getAllLogins(includeDeleted);
    }
    // The provider lists its logins itself.
    return [];
  }

  async addLoginsAsync(logins, continueOnDuplicates = false) {
    if (!this.#useProvider) {
      return super.addLoginsAsync(logins, continueOnDuplicates);
    }

    let added = [];
    for (let login of logins) {
      // Saving a login the provider already has for the page changes its
      // password: the provider decides what is the same login.
      let result = await lazy.EmbedLiteCredentials.requestUnlocked({
        type: "save",
        origin: login.origin,
        formActionOrigin: login.formActionOrigin,
        httpRealm: login.httpRealm,
        username: login.username,
        password: login.password,
        usernameField: login.usernameField,
        passwordField: login.passwordField,
      });
      if (!result.login || result.login.id == null) {
        throw new Error("The credential provider did not return the login");
      }
      let saved = this.#toLoginInfo(
        this.#merge(login, result.login),
        login.origin,
        login.httpRealm
      );
      this.#remember([saved]);
      lazy.LoginHelper.notifyStorageChanged("addLogin", saved);
      added.push(saved);
    }
    return added;
  }

  async modifyLoginAsync(oldLogin, newLoginData, fromSync) {
    if (!this.#useProvider) {
      return super.modifyLoginAsync(oldLogin, newLoginData, fromSync);
    }

    let id = providerId(oldLogin.QueryInterface(Ci.nsILoginMetaInfo).guid);
    if (id === null) {
      throw new Error("No matching logins");
    }
    let newLogin = lazy.LoginHelper.buildModifiedLogin(oldLogin, newLoginData);
    // Use counts and times stay with the provider.
    if (
      newLogin.username === oldLogin.username &&
      newLogin.password === oldLogin.password
    ) {
      return newLogin;
    }

    let result = await lazy.EmbedLiteCredentials.requestUnlocked({
      type: "update",
      loginId: id,
      origin: oldLogin.origin,
      username: newLogin.username,
      password: newLogin.password,
    });
    let updated = this.#toLoginInfo(
      { ...this.#merge(newLogin, result.login), id },
      oldLogin.origin,
      oldLogin.httpRealm
    );
    this.#remember([updated]);
    lazy.LoginHelper.notifyStorageChanged("modifyLogin", [oldLogin, updated]);
    return updated;
  }

  async removeLoginAsync(login, fromSync) {
    if (!this.#useProvider) {
      return super.removeLoginAsync(login, fromSync);
    }
    throw new Error("Logins are removed in the password manager");
  }

  async recordPasswordUseAsync(login) {
    if (!this.#useProvider) {
      return super.recordPasswordUseAsync(login);
    }
    return undefined;
  }
}
