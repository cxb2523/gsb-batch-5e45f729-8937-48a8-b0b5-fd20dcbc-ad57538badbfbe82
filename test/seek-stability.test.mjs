import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { clampSeekTime, playCompatibleMedia } from '../web/src/lib/compatible-playback.ts';

function box(type, payload = Buffer.alloc(0)) {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 'ascii');
  payload.copy(out, 8);
  return out;
}

// Minimal fragmented-MP4 init whose first video track carries an empty edit
// (media_time=-1) of `offsetSeconds`, exactly like FFmpeg's seek output.
function initSegment(offsetSeconds) {
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(0, 0); // version 0 + flags
  mvhdPayload.writeUInt32BE(1000, 12); // movie timescale
  mvhdPayload.writeUInt32BE(Math.round(offsetSeconds * 1000), 16);
  const elstPayload = Buffer.alloc(20);
  elstPayload.writeUInt32BE(0, 0); // version 0 + flags
  elstPayload.writeUInt32BE(1, 4); // entry count
  elstPayload.writeUInt32BE(Math.round(offsetSeconds * 1000), 8); // segment duration / mvhd timescale
  elstPayload.writeInt32BE(-1, 12); // media_time = -1 -> empty edit
  const mvhd = box('mvhd', mvhdPayload);
  const elst = box('elst', elstPayload);
  const edts = box('edts', elst);
  const trak = box('trak', edts);
  const moov = box('moov', Buffer.concat([mvhd, trak]));
  return Buffer.concat([box('ftyp', Buffer.from('isom')), moov]);
}

class FakeBuffered {
  constructor() {
    this.ranges = [];
  }
  get length() {
    return this.ranges.length;
  }
  start(i) {
    return this.ranges[i].start;
  }
  end(i) {
    return this.ranges[i].end;
  }
  clear() {
    this.ranges = [];
  }
  add(start, end) {
    this.ranges.push({ start, end });
  }
}

function makeBuffer() {
  const buffer = new EventTarget();
  buffer.buffered = new FakeBuffered();
  buffer.updating = false;
  buffer.timestampOffset = 0;
  buffer.abort = () => {};
  buffer.remove = () => {
    buffer.buffered.clear();
    queueMicrotask(() => buffer.dispatchEvent(new Event('updateend')));
  };
  buffer.appendBuffer = data => {
    const looksLikeInit = Buffer.from(data).includes('moov');
    queueMicrotask(() => {
      if (!looksLikeInit) {
        const base = buffer.timestampOffset || 0;
        const lastEnd = buffer.buffered.length ? buffer.buffered.end(buffer.buffered.length - 1) : base;
        buffer.buffered.add(base, Math.max(lastEnd, base) + 0.5);
      }
      buffer.dispatchEvent(new Event('updateend'));
    });
  };
  return buffer;
}

function installEnvironment(t, buffer) {
  let source;
  class Source extends EventTarget {
    static isTypeSupported() {
      return true;
    }
    constructor() {
      super();
      source = this;
      this.readyState = 'open';
      this.duration = 0;
    }
    addSourceBuffer() {
      return buffer;
    }
    endOfStream() {
      this.readyState = 'closed';
    }
  }
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { MediaSource: Source } });
  t.after(() => (oldWindow ? Object.defineProperty(globalThis, 'window', oldWindow) : delete globalThis.window));
  t.mock.method(URL, 'createObjectURL', () => 'blob:fixture');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  return () => queueMicrotask(() => source.dispatchEvent(new Event('sourceopen')));
}

function mockMediaFetch(t, starts) {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const start = Number(new URL(url, 'http://fixture').searchParams.get('start'));
    starts.push(start);
    const signal = options?.signal;
    const chunks = [initSegment(start), Buffer.alloc(64 * 1024, 7), Buffer.alloc(64 * 1024, 8)];
    let index = 0;
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            async read() {
              if (signal?.aborted) throw signal.reason;
              if (index >= chunks.length) return { done: true, value: undefined };
              return { done: false, value: chunks[index++] };
            },
            async cancel() {},
          };
        },
      },
    };
  });
}

test('clampSeekTime keeps every target inside the valid timeline', () => {
  assert.equal(clampSeekTime(120, 300), 120);
  assert.equal(clampSeekTime(300, 300), 299.999);
  assert.equal(clampSeekTime(9999, 300), 299.999);
  assert.equal(clampSeekTime(-12, 300), 0);
  assert.equal(clampSeekTime(Number.NaN, 300), 0);
  assert.equal(clampSeekTime(12, Number.NaN), 12);
});

test('ten synchronous drag commits collapse to the final target and land exactly there', async t => {
  const buffer = makeBuffer();
  const openSource = installEnvironment(t, buffer);
  const starts = [];
  mockMediaFetch(t, starts);

  const video = new EventTarget();
  Object.assign(video, { currentTime: 0, seeking: false, readyState: 4 });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const failures = [];

  const ready = playCompatibleMedia(
    video,
    { compatible: { codec: 'avc1.640028', audio: false, subtitles: [], duration: 300 }, url: '/media/fixture' },
    controller.signal,
    openSource,
    error => failures.push(error),
  );
  await ready;
  await delay(60);
  assert.deepEqual(starts, [0]);

  const targets = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  for (const target of targets) {
    video.currentTime = target;
    video.dispatchEvent(new Event('seeking'));
  }
  // Simulate the element staying at the old frame after the UI commit; the
  // coordinator's coverage landing must correct it to the final choice.
  video.currentTime = 42;
  await delay(260);

  assert.deepEqual(starts, [0, 100], 'only the last of ten rapid seeks requests a new stream');
  assert.equal(video.currentTime, 100, 'final landing matches the last selected position');
  assert.deepEqual(failures, []);
  controller.abort();
  await delay(20);
});

test('staggered drags inside the coalesce window still only request the last target', async t => {
  const buffer = makeBuffer();
  const openSource = installEnvironment(t, buffer);
  const starts = [];
  mockMediaFetch(t, starts);

  const video = new EventTarget();
  Object.assign(video, { currentTime: 0, seeking: false, readyState: 4 });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const failures = [];

  const ready = playCompatibleMedia(
    video,
    { compatible: { codec: 'avc1.640028', audio: true, subtitles: [], duration: 300 }, url: '/media/fixture' },
    controller.signal,
    openSource,
    error => failures.push(error),
  );
  await ready;
  await delay(60);
  assert.deepEqual(starts, [0]);

  for (const target of [200, 210, 220, 230, 240]) {
    video.currentTime = target;
    video.dispatchEvent(new Event('seeking'));
    await delay(40);
  }
  await delay(420);

  assert.deepEqual(starts, [0, 240]);
  assert.equal(video.currentTime, 240);
  assert.deepEqual(failures, []);
  controller.abort();
  await delay(20);
});

test('a seek past the duration is clamped before requesting and lands in range', async t => {
  const buffer = makeBuffer();
  const openSource = installEnvironment(t, buffer);
  const starts = [];
  mockMediaFetch(t, starts);

  const video = new EventTarget();
  Object.assign(video, { currentTime: 0, seeking: false, readyState: 4 });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const failures = [];

  const ready = playCompatibleMedia(
    video,
    { compatible: { codec: 'avc1.640028', audio: false, subtitles: [], duration: 60 }, url: '/media/fixture' },
    controller.signal,
    openSource,
    error => failures.push(error),
  );
  await ready;
  await delay(60);

  // Mid-film restart leaves a short buffer around 30s.
  video.currentTime = 30;
  video.dispatchEvent(new Event('seeking'));
  await delay(220);
  assert.equal(starts.at(-1), 30);

  // An out-of-range commit (slider/probe beyond the end) is clamped to the
  // valid window and triggers exactly one restart at the clamped position.
  video.currentTime = 9999;
  video.dispatchEvent(new Event('seeking'));
  await delay(260);
  assert.equal(starts.at(-1), 59.999, 'out-of-range target is clamped to duration - 0.001');
  assert.equal(video.currentTime, 59.999, 'the element is landed on the clamped position');
  assert.deepEqual(failures, []);
  controller.abort();
  await delay(20);
});
