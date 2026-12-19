/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Fills login forms from the credential provider once it is unlocked (see
// EmbedLiteCredentials.sys.mjs). Asks to unlock it when a login field gets
// focus, once per page, and when the person picks the keyboard's unlock
// suggestion (see FormAssistant.js).

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  LoginFormFactory: "resource://gre/modules/shared/LoginFormFactory.sys.mjs",
  LoginHelper: "resource://gre/modules/LoginHelper.sys.mjs",
  LoginManagerChild: "resource://gre/modules/LoginManagerChild.sys.mjs",
});

export class EmbedLiteCredentialsChild extends JSWindowActorChild {
  #asked = false;
  #focusedField = null;

  #isLoginField(field) {
    if (
      ChromeUtils.getClassName(field) !== "HTMLInputElement" ||
      field.readOnly ||
      field.disabled
    ) {
      return false;
    }
    if (lazy.LoginHelper.isPasswordFieldType(field)) {
      return true;
    }
    if (!lazy.LoginHelper.isUsernameFieldType(field)) {
      return false;
    }
    let tokens = (field.getAttribute("autocomplete") || "").split(/\s+/);
    if (tokens.includes("username") || tokens.includes("webauthn")) {
      return true;
    }
    let form = lazy.LoginFormFactory.createFromField(field);
    return Array.from(form.elements).some(element =>
      lazy.LoginHelper.isPasswordFieldType(element)
    );
  }

  handleEvent(event) {
    if (event.type !== "focusin" || this.#asked) {
      return;
    }
    // The parent decides whether to unlock: web content processes do not see
    // the application's string preferences, which Gecko sanitizes for them.
    let field = event.composedTarget || event.target;
    if (!this.#isLoginField(field)) {
      return;
    }
    // Once per page: going back from the provider without unlocking it
    // leaves the page alone.
    this.#asked = true;
    this.#focusedField = Cu.getWeakReference(field);
    this.sendAsyncMessage("Credentials:LoginFieldFocused");
  }

  // Resolves { enabled, unlocked, name }: whether there is a provider,
  // whether it answered last as unlocked, and its name.
  state() {
    return this.sendQuery("Credentials:State");
  }

  // The person asked to fill the form of field from the provider.
  fillField(field) {
    this.#focusedField = Cu.getWeakReference(field);
    this.sendAsyncMessage("Credentials:Fill");
  }

  receiveMessage(message) {
    if (message.name === "Credentials:Refill") {
      this.#refill();
    }
  }

  // Asks the login manager to fill the login form of the field the person
  // was in again, now that the provider can answer; without one, every
  // login form of the page.
  #refill() {
    let document = this.document;
    let loginManager = lazy.LoginManagerChild.forWindow(this.contentWindow);
    if (!document || !loginManager) {
      return;
    }

    let fields;
    let focused = this.#focusedField?.get();
    if (focused && focused.isConnected) {
      fields = [focused];
    } else {
      fields = Array.from(document.querySelectorAll("input")).filter(field =>
        lazy.LoginHelper.isPasswordFieldType(field)
      );
    }

    let roots = new Set();
    for (let field of fields) {
      let form = lazy.LoginFormFactory.createFromField(field);
      if (roots.has(form.rootElement)) {
        continue;
      }
      roots.add(form.rootElement);
      loginManager
        ._getLoginDataFromParent(form, { showPrimaryPassword: true })
        .then(result => loginManager.loginsFound(result))
        .catch(console.error);
    }
  }
}
