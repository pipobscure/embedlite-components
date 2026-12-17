/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Keeps session cookies across restarts of the embedding application.
//
// Most sites keep a login in a session cookie, one without an expiry date.
// Gecko drops those when the cookie service starts, and Firefox only brings
// them back through session restore (SessionCookies.sys.mjs), which EmbedLite
// does not use. On a phone, where applications are closed and restarted all
// the time, that logs the user out on every start. Save the session cookies
// in the profile whenever they change and add them back on startup.

const loggerScope = {};
Services.scriptloader.loadSubScript(
  "chrome://embedlite/content/Logger.js",
  loggerScope
);
const { Logger } = loggerScope;

const FILE_NAME = "session-cookies.json";
const SAVE_DELAY_MS = 1000;
// nsICookie expiry of a session cookie, in milliseconds.
const MAX_EXPIRY = Number.MAX_SAFE_INTEGER;

export const EmbedLiteSessionCookies = {
  _path: null,
  _timer: null,
  _restoring: false,
  _snapshot: [],
  _pending: false,

  async init() {
    this._path = PathUtils.join(PathUtils.profileDir, FILE_NAME);
    await this._restore();
    Services.obs.addObserver(this, "session-cookie-changed");
    Services.obs.addObserver(this, "profile-before-change");
  },

  observe(aSubject, aTopic) {
    if (aTopic == "profile-before-change") {
      // By now the cookie service has already dropped its session cookies:
      // write what was seen last instead of asking it again.
      if (this._pending) {
        this._write();
      }
      return;
    }
    if (this._restoring) {
      return;
    }
    this._snapshot = this._collect();
    this._pending = true;
    // Coalesce bursts of changes, e.g. during a login.
    if (!this._timer) {
      this._timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
    }
    this._timer.initWithCallback(
      () => this._write(),
      SAVE_DELAY_MS,
      Ci.nsITimer.TYPE_ONE_SHOT
    );
  },

  _write() {
    this._timer?.cancel();
    this._pending = false;
    IOUtils.writeJSON(this._path, this._snapshot, {
      tmpPath: this._path + ".tmp",
    }).catch(e => Logger.warn("EmbedLiteSessionCookies: saving failed", e));
  },

  _collect() {
    const cookies = [];
    for (const cookie of Services.cookies.sessionCookies) {
      // Private browsing must not leave anything behind.
      if (cookie.originAttributes?.privateBrowsingId) {
        continue;
      }
      cookies.push({
        host: cookie.host,
        path: cookie.path,
        name: cookie.name,
        value: cookie.value,
        secure: cookie.isSecure,
        httponly: cookie.isHttpOnly,
        // Session cookies report the largest int64 as expiry, which a JS
        // number cannot hold: passing it back to add() overflows. Like
        // Firefox's session store, only keep real expiry dates.
        expiry: cookie.expiry < MAX_EXPIRY ? cookie.expiry : undefined,
        originAttributes: cookie.originAttributes,
        sameSite: cookie.sameSite,
        schemeMap: cookie.schemeMap,
        isPartitioned: cookie.isPartitioned,
      });
    }
    return cookies;
  },

  async _restore() {
    let cookies;
    try {
      cookies = await IOUtils.readJSON(this._path);
    } catch (e) {
      return; // Nothing saved yet.
    }
    if (!Array.isArray(cookies)) {
      return;
    }

    this._restoring = true;
    let restored = 0;
    for (const cookie of cookies) {
      try {
        const originAttributes = cookie.originAttributes || {};
        if (
          Services.cookies.cookieExists(
            cookie.host,
            cookie.path || "",
            cookie.name || "",
            originAttributes
          )
        ) {
          continue;
        }
        const result = Services.cookies.add(
          cookie.host,
          cookie.path || "",
          cookie.name || "",
          cookie.value,
          !!cookie.secure,
          !!cookie.httponly,
          /* isSession = */ true,
          cookie.expiry && cookie.expiry < MAX_EXPIRY ? cookie.expiry : MAX_EXPIRY,
          originAttributes,
          cookie.sameSite ?? Ci.nsICookie.SAMESITE_NONE,
          cookie.schemeMap || Ci.nsICookie.SCHEME_HTTPS,
          !!cookie.isPartitioned
        );
        if (result.result == Ci.nsICookieValidation.eOK) {
          restored++;
        } else {
          console.error(`EmbedLiteSessionCookies: ${cookie.host} ${cookie.name} rejected: ${result.result}`);
        }
      } catch (e) {
        console.error("EmbedLiteSessionCookies: restoring a cookie failed", e);
      }
    }
    this._restoring = false;
    Logger.debug("EmbedLiteSessionCookies: restored", restored, "cookies");
  },

  QueryInterface: ChromeUtils.generateQI([Ci.nsIObserver]),
};
