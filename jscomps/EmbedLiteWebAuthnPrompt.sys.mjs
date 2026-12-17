/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Answers the "webauthn-prompt" notifications of Gecko's WebAuthn service.
// Desktop Firefox shows these with WebAuthnPromptHelper and PopupNotifications,
// which EmbedLite does not have. Without an answer, a request that needs one
// (attestation consent, choosing between passkeys, a PIN) waits until the
// page's timeout. Questions go through the prompt service, which EmbedLite
// already shows as native dialogs.

const lazy = {};
ChromeUtils.defineLazyGetter(lazy, "webauthnService", () =>
  Cc["@mozilla.org/webauthn/service;1"].getService(Ci.nsIWebAuthnService)
);

const loggerScope = {};
Services.scriptloader.loadSubScript(
  "chrome://embedlite/content/Logger.js",
  loggerScope
);
const { Logger } = loggerScope;

const MODAL_TYPE = Ci.nsIPrompt.MODAL_TYPE_TAB;

export const EmbedLiteWebAuthnPrompt = {
  // Transaction whose question is on screen, so a late answer to a
  // transaction that has since been cancelled is dropped.
  _tid: 0,

  init() {
    Services.obs.addObserver(this, "webauthn-prompt");
  },

  observe(aSubject, aTopic, aData) {
    let data;
    try {
      data = JSON.parse(aData);
    } catch (e) {
      Logger.warn("EmbedLiteWebAuthnPrompt: bad prompt data", e);
      return;
    }
    const { tid, prompt } = data;
    const browsingContext = BrowsingContext.get(data.browsingContextId);
    Logger.debug("EmbedLiteWebAuthnPrompt:", prompt.type, "tid", tid);

    switch (prompt.type) {
      case "cancel":
        if (this._tid == tid) {
          this._tid = 0;
        }
        break;
      case "presence":
        // The authenticator asks for the user's touch itself.
        break;
      case "attestation-consent":
        // Without consent Gecko replaces the attestation with "none", which
        // is what Firefox does when the user declines: the site still gets
        // its credential, but learns nothing about the authenticator.
        lazy.webauthnService.setHasAttestationConsent(tid, false);
        break;
      case "select-sign-result":
        this._selectSignResult(browsingContext, data);
        break;
      case "pin-required":
      case "pin-invalid":
        this._pin(browsingContext, data);
        break;
      case "select-device":
        // Shown while Gecko waits for the user to touch one of several
        // authenticators; there is nothing to answer.
        break;
      case "already-registered":
      case "pin-auth-blocked":
      case "uv-blocked":
      case "device-blocked":
      case "pin-not-set":
        this._fail(browsingContext, data);
        break;
      default:
        Logger.debug("EmbedLiteWebAuthnPrompt: ignoring", prompt.type);
        break;
    }
  },

  async _selectSignResult(browsingContext, { tid, origin, prompt }) {
    const names = prompt.entities.map(
      entity => entity.name ?? "Unknown account"
    );
    this._tid = tid;
    let result;
    try {
      result = await Services.prompt.asyncSelect(
        browsingContext,
        MODAL_TYPE,
        "Sign in",
        `Choose a passkey for ${this._host(origin)}`,
        names
      );
    } catch (e) {
      Logger.warn("EmbedLiteWebAuthnPrompt: select failed", e);
    }
    if (this._tid != tid) {
      return;
    }
    this._tid = 0;
    const selected = result?.getProperty("selected") ?? -1;
    if (result?.getProperty("ok") && selected >= 0) {
      lazy.webauthnService.selectionCallback(tid, selected);
    } else {
      lazy.webauthnService.cancel(tid);
    }
  },

  async _pin(browsingContext, { tid, origin, prompt }) {
    let text = `Enter the PIN of your security key for ${this._host(origin)}`;
    if (prompt.type == "pin-invalid") {
      text = "Wrong PIN. " + text;
      if (prompt.retries != null) {
        text += ` (${prompt.retries} attempts left)`;
      }
    }
    this._tid = tid;
    let result;
    try {
      result = await Services.prompt.asyncPromptPassword(
        browsingContext,
        MODAL_TYPE,
        "Security key PIN",
        text,
        ""
      );
    } catch (e) {
      Logger.warn("EmbedLiteWebAuthnPrompt: PIN prompt failed", e);
    }
    if (this._tid != tid) {
      return;
    }
    this._tid = 0;
    if (result?.getProperty("ok")) {
      lazy.webauthnService.pinCallback(tid, result.getProperty("pass"));
    } else {
      lazy.webauthnService.cancel(tid);
    }
  },

  _fail(browsingContext, { tid, origin, prompt }) {
    const messages = {
      "already-registered":
        "This authenticator is already registered with this site.",
      "pin-auth-blocked":
        "Too many wrong PINs. Remove and reinsert the security key.",
      "uv-blocked": "User verification is blocked on this authenticator.",
      "device-blocked": "This security key is locked.",
      "pin-not-set": "This site needs a security key with a PIN set.",
    };
    lazy.webauthnService.cancel(tid);
    Services.prompt
      .asyncAlert(
        browsingContext,
        MODAL_TYPE,
        this._host(origin),
        messages[prompt.type]
      )
      .catch(e => Logger.warn("EmbedLiteWebAuthnPrompt: alert failed", e));
  },

  _host(origin) {
    try {
      return Services.io.newURI(origin).host;
    } catch (e) {
      return origin ?? "";
    }
  },

  QueryInterface: ChromeUtils.generateQI([Ci.nsIObserver]),
};
