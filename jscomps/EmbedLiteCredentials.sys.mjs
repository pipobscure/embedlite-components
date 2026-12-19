/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// The client side of a credential provider: a password manager web app that
// stores the logins instead of the engine's own logins.json.
//
// The application chooses the provider. It sets, for the parent process
// only (Gecko blanks such string preferences in web content processes)
//   embedlite.credentials.provider  the provider's URL, empty for none
//   embedlite.credentials.name      the provider's name, for the keyboard's
//                                   unlock suggestion
//   embedlite.credentials.unlock    "focus": unlock the provider when a login
//                                   field gets focus; "keyboard": only when
//                                   the person picks the keyboard's unlock
//                                   suggestion, which is offered either way
// and carries requests to the provider:
//
//   embed:credentials    { id, request }  engine -> application
//   embedui:credentials  { id, result } or { id, error: { code, message } }
//                                         application -> engine
//
// Requests are { type: "search" | "save" | "update" | "unlock", ... } as the
// provider protocol defines them. "unlock" shows the provider, which answers
// once the person has unlocked it or gone back. The application answers
// every request, with error "unavailable" when no provider can answer.

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const PROVIDER_PREF = "embedlite.credentials.provider";
const UNLOCK_PREF = "embedlite.credentials.unlock";
const NAME_PREF = "embedlite.credentials.name";

// How long the provider may take to answer, except for unlocking, which
// waits for the person.
const REQUEST_TIMEOUT_MS = 15000;
const UNLOCK_TIMEOUT_MS = 5 * 60 * 1000;

function credentialsError(code, message) {
  let error = new Error(message || code);
  error.code = code;
  return error;
}

class Credentials {
  #nextId = 1;
  #pending = new Map();
  // Whether the provider answered last as unlocked.
  #unlocked = false;
  #unlocking = null;
  #observing = false;

  get enabled() {
    return !!Services.prefs.getStringPref(PROVIDER_PREF, "");
  }

  get name() {
    return Services.prefs.getStringPref(NAME_PREF, "");
  }

  get unlockOnFocus() {
    return Services.prefs.getStringPref(UNLOCK_PREF, "focus") === "focus";
  }

  // Whether the provider was running and unlocked when it last answered.
  get unlocked() {
    return this.#unlocked;
  }

  #observe() {
    if (!this.#observing) {
      this.#observing = true;
      Services.obs.addObserver(this, "embedui:credentials");
    }
  }

  init() {
    this.#observe();
  }

  observe(_subject, topic, data) {
    if (topic !== "embedui:credentials") {
      return;
    }
    let message;
    try {
      message = JSON.parse(data);
    } catch (e) {
      console.error("EmbedLiteCredentials: bad message", e);
      return;
    }

    let pending = this.#pending.get(message.id);
    if (!pending) {
      return;
    }
    this.#pending.delete(message.id);
    lazy.clearTimeout(pending.timer);
    if (message.error) {
      let error = credentialsError(message.error.code, message.error.message);
      if (error.code === "locked" || error.code === "unavailable") {
        this.#unlocked = false;
      }
      pending.reject(error);
    } else {
      this.#unlocked = true;
      pending.resolve(message.result || {});
    }
  }

  // Sends a request to the provider. Resolves with its result, rejects with
  // an error whose code is the provider's or "unavailable" or "timeout".
  request(request) {
    this.#observe();
    if (!this.enabled) {
      return Promise.reject(credentialsError("unavailable"));
    }

    let id = String(this.#nextId++);
    let timeout =
      request.type === "unlock" ? UNLOCK_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      let timer = lazy.setTimeout(() => {
        if (this.#pending.delete(id)) {
          reject(credentialsError("timeout"));
        }
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer });
      Services.obs.notifyObservers(
        null,
        "embed:credentials",
        JSON.stringify({ id, request })
      );
    });
  }

  // Shows the provider so that the person can unlock it. Resolves true once
  // it is unlocked, false when the person went back without unlocking.
  unlock() {
    if (this.unlocked) {
      return Promise.resolve(true);
    }
    if (!this.#unlocking) {
      this.#unlocking = this.request({ type: "unlock" })
        .then(
          () => true,
          error => {
            if (error.code !== "cancelled") {
              console.warn("EmbedLiteCredentials: unlock failed:", error.code);
            }
            return false;
          }
        )
        .finally(() => {
          this.#unlocking = null;
        });
    }
    return this.#unlocking;
  }

  // Runs a request that needs the provider unlocked, unlocking it first when
  // it is locked or not running: unlocking starts it.
  async requestUnlocked(request) {
    try {
      return await this.request(request);
    } catch (error) {
      if (
        !this.enabled ||
        !["locked", "unavailable"].includes(error.code) ||
        !(await this.unlock())
      ) {
        throw error;
      }
      return this.request(request);
    }
  }
}

export const EmbedLiteCredentials = new Credentials();
