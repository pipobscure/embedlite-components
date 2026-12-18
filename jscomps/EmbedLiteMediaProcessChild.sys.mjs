/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// Media decoders announce playback ("media-decoder-info") in the process
// that plays the page. The application listens in the parent process, so
// hand each announcement over to it.
export class EmbedLiteMediaProcessChild extends JSProcessActorChild {
  observe(subject, topic, data) {
    if (topic !== "media-decoder-info") {
      return;
    }
    // The parent announces forwarded messages under the same topic.
    if (
      Services.appinfo.processType === Services.appinfo.PROCESS_TYPE_DEFAULT
    ) {
      return;
    }
    this.sendAsyncMessage("MediaDecoderInfo", data);
  }
}
