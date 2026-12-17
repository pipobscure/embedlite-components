/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Shows web notifications (new Notification(), showNotification() of a
// service worker) through the embedding application.
//
// Gecko hands every notification to the alerts service. Its toolkit version
// passes them to a platform backend ("@mozilla.org/system-alerts-service;1"),
// which only GTK, Windows, macOS and Android have, and otherwise fails. Replace
// the alerts service, as Gecko's own tests do, and forward each alert to the
// application as an "embed:notification" observer notification:
//
//   { msg: "show", name, title, body, icon, origin, host, lang, dir, silent,
//     requireInteraction, privateBrowsing, actions: [{ action, title }] }
//   { msg: "close", name }
//
// The application answers with "embedui:notification":
//
//   { msg: "clicked", name, action }   (action is "" for the notification)
//   { msg: "closed", name }            (dismissed, or gone from the screen)

const loggerScope = {};
Services.scriptloader.loadSubScript(
  "chrome://embedlite/content/Logger.js",
  loggerScope
);
const { Logger } = loggerScope;

const CONTRACT_ID = "@mozilla.org/alerts-service;1";
const CLASS_ID = Components.ID("{3c3d81a4-0b1f-4f43-9a37-0d7c5e2f8a61}");
const ICON_DIR = "notification-icons";
// Larger pictures only cost memory in the notification list.
const ICON_SIZE = 256;
// Icons of notifications left over from earlier runs.
const ICON_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

let gIconDir = null;

function iconDir() {
  if (!gIconDir) {
    gIconDir = PathUtils.join(PathUtils.localProfileDir, ICON_DIR);
  }
  return gIconDir;
}

// The page's icon, decoded by Gecko, as a PNG file the home screen can show.
async function writeIcon(alert, name) {
  let image = null;
  try {
    image = alert.image;
  } catch (e) {}
  if (!image) {
    return "";
  }
  try {
    const tools = Cc["@mozilla.org/image/tools;1"].getService(Ci.imgITools);
    let stream;
    if (Math.max(image.width, image.height) > ICON_SIZE) {
      const scale = ICON_SIZE / Math.max(image.width, image.height);
      stream = tools.encodeScaledImage(
        image,
        "image/png",
        Math.max(1, Math.round(image.width * scale)),
        Math.max(1, Math.round(image.height * scale))
      );
    } else {
      stream = tools.encodeImage(image, "image/png");
    }
    const { NetUtil } = ChromeUtils.importESModule(
      "resource://gre/modules/NetUtil.sys.mjs"
    );
    const data = new Uint8Array(NetUtil.readInputStream(stream, stream.available()));
    stream.close();
    await IOUtils.makeDirectory(iconDir(), { ignoreExisting: true });
    // Names of web notifications are a hash; others come from chrome code.
    const path = PathUtils.join(
      iconDir(),
      name.replace(/[^A-Za-z0-9_-]/g, "_") + ".png"
    );
    await IOUtils.write(path, data);
    return path;
  } catch (e) {
    Logger.warn("EmbedLiteAlertsService: could not save icon", e);
    return "";
  }
}

async function removeOldIcons() {
  try {
    const now = Date.now();
    for (const path of await IOUtils.getChildren(iconDir(), { ignoreAbsent: true })) {
      const info = await IOUtils.stat(path);
      if (now - info.lastModified > ICON_MAX_AGE_MS) {
        await IOUtils.remove(path, { ignoreAbsent: true });
      }
    }
  } catch (e) {
    Logger.warn("EmbedLiteAlertsService: could not clean up icons", e);
  }
}

function send(data) {
  Services.obs.notifyObservers(null, "embed:notification", JSON.stringify(data));
}

function EmbedLiteAlertsService() {
  // name -> { alert, listener, cookie, icon }
  this._alerts = new Map();
  Services.obs.addObserver(this, "embedui:notification");
}

EmbedLiteAlertsService.prototype = {
  classID: CLASS_ID,
  QueryInterface: ChromeUtils.generateQI([Ci.nsIAlertsService, Ci.nsIObserver]),

  showAlert(alert, listener) {
    const name = alert.name;
    const cookie = alert.cookie;

    // A notification with the same tag replaces the shown one, which counts
    // as closed for its page.
    const previous = this._alerts.get(name);
    if (previous) {
      this._alerts.delete(name);
      this._finish(previous);
    }

    const entry = { alert, listener, cookie, icon: "" };
    this._alerts.set(name, entry);

    let actions = [];
    try {
      actions = alert.actions.map(a => ({ action: a.action, title: a.title }));
    } catch (e) {}

    let origin = "";
    let host = "";
    try {
      // Without the origin attributes (^privateBrowsingId=1, ...): the
      // application looks for a tab showing the origin.
      origin = (alert.origin || "").split("^")[0];
      host = alert.source || "";
    } catch (e) {}

    writeIcon(alert, name).then(icon => {
      if (this._alerts.get(name) !== entry) {
        // Closed or replaced while the icon was written.
        if (icon) {
          IOUtils.remove(icon, { ignoreAbsent: true }).catch(() => {});
        }
        return;
      }
      entry.icon = icon;
      send({
        msg: "show",
        name,
        title: alert.title,
        body: alert.text,
        icon,
        origin,
        host,
        lang: alert.lang,
        dir: alert.dir,
        silent: alert.silent,
        requireInteraction: alert.requireInteraction,
        privateBrowsing: alert.inPrivateBrowsing,
        actions,
      });
      this._notify(entry, null, "alertshow");
    });
  },

  closeAlert(name, contextClosed) {
    const entry = this._alerts.get(name || "");
    if (!entry) {
      return;
    }
    this._alerts.delete(name || "");
    send({ msg: "close", name: name || "" });
    this._finish(entry);
  },

  getHistory() {
    return Array.from(this._alerts.keys());
  },

  teardown() {
    // Notifications stay in the home screen's list after the application
    // quits, like those of other applications; tapping one starts it again.
    this._alerts.clear();
  },

  pbmTeardown() {
    for (const [name, entry] of this._alerts) {
      if (entry.alert.inPrivateBrowsing) {
        this.closeAlert(name, true);
      }
    }
  },

  isFullscreen() {
    return false;
  },

  observe(subject, topic, data) {
    if (topic != "embedui:notification") {
      return;
    }
    let message;
    try {
      message = JSON.parse(data);
    } catch (e) {
      Logger.warn("EmbedLiteAlertsService: bad message", data);
      return;
    }
    const entry = this._alerts.get(message.name);
    if (!entry) {
      return;
    }
    switch (message.msg) {
      case "clicked": {
        let action = null;
        if (message.action) {
          try {
            action = entry.alert.getAction(message.action);
          } catch (e) {}
        }
        this._notify(entry, action, "alertclickcallback");
        break;
      }
      case "closed":
        this._alerts.delete(message.name);
        this._finish(entry);
        break;
    }
  },

  _finish(entry) {
    if (entry.icon) {
      IOUtils.remove(entry.icon, { ignoreAbsent: true }).catch(() => {});
      entry.icon = "";
    }
    this._notify(entry, null, "alertfinished");
    entry.listener = null;
  },

  _notify(entry, subject, topic) {
    if (!entry.listener) {
      return;
    }
    try {
      entry.listener.observe(subject, topic, entry.cookie);
    } catch (e) {
      Logger.warn("EmbedLiteAlertsService: listener failed for " + topic, e);
    }
  },
};

export const EmbedLiteAlerts = {
  // Replaces Gecko's alerts service. Parent process only: that is where
  // Gecko shows notifications for all content processes.
  register() {
    if (Services.appinfo.processType != Services.appinfo.PROCESS_TYPE_DEFAULT) {
      return;
    }
    const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
    if (registrar.isCIDRegistered(CLASS_ID)) {
      return;
    }
    let service = null;
    const factory = {
      createInstance(iid) {
        if (!service) {
          service = new EmbedLiteAlertsService();
        }
        return service.QueryInterface(iid);
      },
      QueryInterface: ChromeUtils.generateQI([Ci.nsIFactory]),
    };
    registrar.registerFactory(CLASS_ID, "EmbedLite alerts service", CONTRACT_ID, factory);
  },

  // Needs the profile directory.
  removeOldIcons() {
    removeOldIcons();
  },
};
