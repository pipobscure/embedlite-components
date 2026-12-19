/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Unlocks the credential provider for a page and has the page fill its
// login forms afterwards (see EmbedLiteCredentialsChild.sys.mjs).

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  EmbedLiteCredentials:
    "resource://embedlite-components/EmbedLiteCredentials.sys.mjs",
});

export class EmbedLiteCredentialsParent extends JSWindowActorParent {
  receiveMessage(message) {
    let credentials = lazy.EmbedLiteCredentials;
    if (message.name === "Credentials:State") {
      return {
        enabled: credentials.enabled,
        unlocked: credentials.enabled && credentials.unlocked,
        name: credentials.name,
      };
    }
    if (!credentials.enabled) {
      return undefined;
    }
    switch (message.name) {
      case "Credentials:LoginFieldFocused":
        // An unlocked provider has filled the page already.
        if (credentials.unlockOnFocus && !credentials.unlocked) {
          this.#unlockAndRefill();
        }
        break;
      case "Credentials:Fill":
        this.#unlockAndRefill();
        break;
    }
    return undefined;
  }

  async #unlockAndRefill() {
    if (!(await lazy.EmbedLiteCredentials.unlock())) {
      return;
    }
    try {
      this.sendAsyncMessage("Credentials:Refill");
    } catch (e) {
      // The page has gone.
    }
  }
}
