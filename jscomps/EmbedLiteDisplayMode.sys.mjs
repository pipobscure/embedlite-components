/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Lets an embedding run its pages in a Web App Manifest display mode.
//
// A web app started from the home screen has no browser chrome, and sites
// check `matchMedia("(display-mode: standalone)")` to tell that they run as
// an installed app (to hide install prompts, or to keep a login longer). In
// Gecko the media feature reads BrowsingContext.displayMode of the top-level
// context, which only the embedder sets. The embedding sets the pref
// embedlite.display_mode (browser, minimal-ui, standalone or fullscreen) and
// this applies it to every top-level content browsing context as it is
// attached, before its first document loads. Replaced contexts (process
// switches) inherit the field from the context they replace.

const loggerScope = {};
Services.scriptloader.loadSubScript(
  "chrome://embedlite/content/Logger.js",
  loggerScope
);
const { Logger } = loggerScope;

const PREF = "embedlite.display_mode";
const MODES = ["browser", "minimal-ui", "standalone", "fullscreen"];

export const EmbedLiteDisplayMode = {
  // Live top-level content contexts, so that a later change of the pref
  // reaches pages that are already open.
  _contexts: new Set(),

  init() {
    Services.obs.addObserver(this, "browsing-context-attached");
    Services.obs.addObserver(this, "browsing-context-discarded");
    Services.prefs.addObserver(PREF, this);
  },

  get _mode() {
    const mode = Services.prefs.getStringPref(PREF, "");
    return MODES.includes(mode) ? mode : "";
  },

  _apply(aContext, aMode) {
    if (aContext.isDiscarded || aContext.displayMode == aMode) {
      return;
    }
    try {
      aContext.displayMode = aMode;
    } catch (e) {
      Logger.warn("EmbedLiteDisplayMode: setting", aMode, "failed", e);
    }
  },

  observe(aSubject, aTopic) {
    switch (aTopic) {
      case "browsing-context-attached": {
        const context = aSubject;
        // displayMode belongs to the top-level context; frames follow it.
        if (context.parent || !context.isContent) {
          return;
        }
        this._contexts.add(context);
        const mode = this._mode;
        if (mode) {
          this._apply(context, mode);
        }
        break;
      }
      case "browsing-context-discarded":
        this._contexts.delete(aSubject);
        break;
      case "nsPref:changed": {
        const mode = this._mode || "browser";
        for (const context of this._contexts) {
          this._apply(context, mode);
        }
        break;
      }
    }
  },

  QueryInterface: ChromeUtils.generateQI([Ci.nsIObserver]),
};
