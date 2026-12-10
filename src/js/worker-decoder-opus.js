import { OpusStreamDecoder } from 'opus-stream-decoder';
import { DecodedAudioPlaybackBuffer } from './modules/decoded-audio-playback-buffer.mjs';

const decoder = new OpusStreamDecoder({ onDecode });
const playbackBuffer = new DecodedAudioPlaybackBuffer({ onFlush });
let sessionId, flushTimeoutId;

function evalSessionId(newSessionId) {
  // detect new session and reset decoder buffer / pending trailing flush
  if (sessionId && sessionId === newSessionId) {
    return;
  }

  sessionId = newSessionId;
  if (flushTimeoutId) {
    clearTimeout(flushTimeoutId);
    flushTimeoutId = null;
  }
  playbackBuffer.reset();
}

self.onmessage = async (evt) => {
  const { decode, sessionId: incomingSessionId, done } = evt.data;
  evalSessionId(incomingSessionId);
  await decoder.ready;

  if (decode && decode.byteLength > 0) {
    decoder.decode(new Uint8Array(decode));
  }

  // End of stream: flush any samples still coalesced in the playback buffer
  // immediately instead of waiting for the 100ms trailing timer.
  if (done) {
    if (flushTimeoutId) {
      clearTimeout(flushTimeoutId);
      flushTimeoutId = null;
    }
    playbackBuffer.flush();
  }
};

function onDecode({ left, right, samplesDecoded, sampleRate }) {
  // Decoder recovers when it receives new files, and samplesDecoded is negative.
  // For cause, see https://github.com/AnthumChris/opus-stream-decoder/issues/7
  if (samplesDecoded < 0) {
    return;
  }

  playbackBuffer.add({ left, right});
  scheduleLastFlush();
}

function onFlush({ left, right }) {
  if (!left || !right || left.length === 0) {
    return;
  }

  const decoded = {
    channelData: [left, right],
    length: left.length,
    numberOfChannels: 2,
    sampleRate: 48000
  };

  self.postMessage(
    { decoded, sessionId },
    [
      decoded.channelData[0].buffer,
      decoded.channelData[1].buffer
    ]
  );
}

// No End of file is signaled from decoder. This ensures last bytes always flush
function scheduleLastFlush() {
  clearTimeout(flushTimeoutId);
  flushTimeoutId = setTimeout(_ => {
    flushTimeoutId = null;
    playbackBuffer.flush();
  }, 100);
}
