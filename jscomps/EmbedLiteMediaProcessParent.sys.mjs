/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Announces a content process's media playback in the parent process, where
// the application listens for it (see EmbedLiteMediaProcessChild).
export class EmbedLiteMediaProcessParent extends JSProcessActorParent {
  constructor() {
    super();
    this.playing = new Set();
  }

  didDestroy() {
    // A content process that goes away stops playing.
    for (let owner of this.playing) {
      this.announce({ owner, state: "pause" });
    }
    this.playing.clear();
  }

  announce(info) {
    Services.obs.notifyObservers(
      null,
      "media-decoder-info",
      JSON.stringify(info)
    );
  }

  receiveMessage(message) {
    if (message.name !== "MediaDecoderInfo") {
      return undefined;
    }
    let info;
    try {
      info = JSON.parse(message.data);
    } catch (error) {
      console.error(error);
      return undefined;
    }
    // Decoder addresses are only unique within their process.
    info.owner = `${this.manager.childID}:${info.owner}`;
    if (info.state === "play") {
      this.playing.add(info.owner);
    } else if (info.state === "pause") {
      this.playing.delete(info.owner);
    }
    this.announce(info);
    return undefined;
  }
}
