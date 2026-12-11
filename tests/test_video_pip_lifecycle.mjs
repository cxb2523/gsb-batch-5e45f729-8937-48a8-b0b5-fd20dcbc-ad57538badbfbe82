/** PiP caption lifecycle: fresh on open/switch/seek/scrub/toggle, clean after close,
 *  and no growth in cues or listeners across repeated open/close cycles. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const root = fileURLToPath(new URL('../', import.meta.url));
const { outputFiles } = await build({ stdin: { contents: `
  export { setupVideoPip } from './web/js/video-pip.js';
  export { trackCfg } from './web/js/trackcfg.js';`, resolveDir: root },
  bundle: true, write: false, format: 'iife', globalName: 'PipTest' });
const html = await readFile(new URL('../web/player.html', import.meta.url), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

const TRACK = {
  S: 3,
  sStart: [0, 4, 8],
  sEnd: [4, 8, 12],
  sentences: [
    { text: 'One.', translation: '一。' },
    { text: 'Two.', translation: '二。' },
    { text: 'Three.', translation: '三。' },
  ],
};

function harness(t, { documentPip = true } = {}) {
  const dom = new JSDOM(html, { url: 'https://localhost/player.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, doc = w.document;
  t.after(() => { w.dispatchEvent(new w.Event('pagehide')); w.close(); });
  w.eval(outputFiles[0].text);
  const app = doc.getElementById('app'), video = doc.getElementById('video');
  app.classList.add('has-video');
  Object.defineProperties(video, {
    readyState: { configurable: true, value: 2 },
    videoWidth: { configurable: true, value: 1280 },
    videoHeight: { configurable: true, value: 720 },
  });
  // Count listener registrations on the page's shared targets.
  const listenerCounts = new Map();
  for (const [name, target] of [['window', w], ['video', video], ['document', doc]]) {
    const counts = {};
    const original = target.addEventListener.bind(target);
    target.addEventListener = (type, fn, options) => {
      counts[type] = (counts[type] || 0) + 1;
      return original(type, fn, options);
    };
    listenerCounts.set(name, counts);
  }
  // Spec-shaped text track: cues list is null while disabled.
  const tracks = [];
  video.addTextTrack = (kind, label, lang) => {
    const track = {
      kind, label, lang, mode: 'disabled', live: [],
      get cues() { return this.mode === 'disabled' ? null : this.live.slice(); },
      addCue(cue) { this.live.push(cue); },
      removeCue(cue) {
        const i = this.live.indexOf(cue);
        if (i < 0) throw new Error('NotFoundError');
        this.live.splice(i, 1);
      },
    };
    tracks.push(track);
    return track;
  };
  w.VTTCue = class { constructor(start, end, text) { Object.assign(this, { startTime: start, endTime: end, text }); } };
  // Classic webkit PiP.
  video.webkitPresentationMode = 'inline';
  video.webkitSetPresentationMode = (mode) => {
    video.webkitPresentationMode = mode;
    video.dispatchEvent(new w.Event('webkitpresentationmodechanged'));
  };
  // Document PiP: each request gets a fresh window.
  const pipWindows = [];
  if (documentPip) {
    w.documentPictureInPicture = {
      async requestWindow() {
        const pipDom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>',
          { url: 'https://localhost/pip.html', pretendToBeVisual: true });
        pipWindows.push(pipDom);
        t.after(() => pipDom.window.close());
        return pipDom.window;
      },
    };
  }
  const engine = { track: TRACK, scrubbing: false, scrubTime: 0 };
  const media = video;
  const pip = w.PipTest.setupVideoPip({ video, media, stage: doc.getElementById('videoStage'), app, engine,
    releaseLandscape: async () => {}, onLayout() {}, onStateChange() {}, ownsActivity: () => false });
  const caption = () => {
    const d = pipWindows[pipWindows.length - 1]?.window.document;
    return { text: d?.querySelector('.pip-text')?.textContent,
      tr: d?.querySelector('.pip-tr')?.textContent, trHidden: d?.querySelector('.pip-tr')?.hidden };
  };
  return { w, doc, app, video, engine, media, pip, tracks, pipWindows, caption, listenerCounts };
}

test('document PiP captions follow seeking immediately, without waiting for seeked', async (t) => {
  const h = harness(t);
  h.video.currentTime = 1;
  await h.pip.toggle(); await flush();
  assert.equal(h.caption().text, 'One.');
  h.video.currentTime = 5;
  h.video.dispatchEvent(new h.w.Event('timeupdate'));
  assert.equal(h.caption().text, 'Two.');
  // A paused seek fires seeking first; the caption must not wait for the decoder's seeked.
  h.video.currentTime = 9;
  h.video.dispatchEvent(new h.w.Event('seeking'));
  assert.equal(h.caption().text, 'Three.');
  h.video.dispatchEvent(new h.w.Event('seeked'));
  assert.equal(h.caption().text, 'Three.');
});

test('document PiP captions track the scrub preview position', async (t) => {
  const h = harness(t);
  h.video.currentTime = 9;
  await h.pip.toggle(); await flush();
  assert.equal(h.caption().text, 'Three.');
  // Gesture/seek-bar drags only move engine.scrubTime until the pointer is released.
  h.engine.scrubbing = true;
  h.engine.scrubTime = 1.5;
  h.pip.paint();   // main.js wires the engine's sentence-cursor hook to this
  assert.equal(h.caption().text, 'One.');
  h.engine.scrubTime = 5.5;
  h.pip.paint();
  assert.equal(h.caption().text, 'Two.');
  h.engine.scrubbing = false;
  h.pip.paint();
  assert.equal(h.caption().text, 'Three.');
});

test('document PiP reads the authoritative media clock, not the follower video element', async (t) => {
  const h = harness(t);
  const media = new h.w.EventTarget();
  media.currentTime = 0;
  const pip = h.w.PipTest.setupVideoPip({ video: h.video, media, stage: h.doc.getElementById('videoStage'),
    app: h.app, engine: h.engine, releaseLandscape: async () => {}, onLayout() {}, onStateChange() {},
    ownsActivity: () => false });
  h.video.currentTime = 0;
  media.currentTime = 9;
  await pip.toggle(); await flush();
  assert.equal(h.caption().text, 'Three.');
  media.currentTime = 1;
  media.dispatchEvent(new h.w.Event('seeking'));
  assert.equal(h.caption().text, 'One.');
});

test('document PiP translation toggle repaints immediately and close leaves no residue', async (t) => {
  const h = harness(t);
  h.doc.documentElement.dataset.tr = '1';
  h.video.currentTime = 1;
  await h.pip.toggle(); await flush();
  assert.deepEqual(h.caption(), { text: 'One.', tr: '一。', trHidden: false });
  h.doc.documentElement.dataset.tr = '0';
  await flush();   // MutationObserver delivers asynchronously
  assert.equal(h.caption().tr, '');
  assert.equal(h.caption().trHidden, true);
  h.doc.documentElement.dataset.tr = '1';
  await flush();
  assert.equal(h.caption().tr, '一。');
  await h.pip.toggle(); await flush();
  assert.equal(h.video.parentNode.id, 'videoStage');
  assert.equal(h.app.classList.contains('is-pip'), false);
  assert.equal(h.pip.isActive(), false);
});

test('classic PiP refills an emptied track: stale or duplicated cues never survive a reopen', async (t) => {
  const h = harness(t, { documentPip: false });
  h.doc.documentElement.dataset.tr = '1';
  await h.pip.toggle(); await flush();
  assert.equal(h.pip.isActive(), true);
  const track = h.tracks[0];
  assert.equal(track.live.length, 3);
  assert.equal(track.mode, 'showing');
  await h.pip.toggle(); await flush();
  assert.equal(track.mode, 'disabled');
  // Simulate a kernel that silently kept cues on the track across a refill.
  track.live.push(new h.w.VTTCue(0, 4, 'One.\n一。'), new h.w.VTTCue(0, 4, 'One.\n一。'));
  await h.pip.toggle(); await flush();
  assert.equal(track.live.length, 3, 'reopen must not stack another set of cues');
  assert.deepEqual(track.live.map((cue) => cue.text), ['One.\n一。', 'Two.\n二。', 'Three.\n三。']);
  await h.pip.toggle(); await flush();
});

test('repeated open/close cycles keep cue count and listener registrations flat', async (t) => {
  const h = harness(t, { documentPip: false });
  await h.pip.toggle(); await flush();
  await h.pip.toggle(); await flush();
  const track = h.tracks[0];
  const snapshot = JSON.parse(JSON.stringify(Object.fromEntries(
    [...h.listenerCounts.entries()].map(([name, counts]) => [name, counts]))));
  for (let i = 0; i < 6; i++) {
    await h.pip.toggle(); await flush();
    assert.equal(track.live.length, 3, `cycle ${i + 1}: cues must not accumulate`);
    await h.pip.toggle(); await flush();
  }
  assert.equal(h.tracks.length, 1, 'no extra text tracks');
  assert.deepEqual(JSON.parse(JSON.stringify(Object.fromEntries(
    [...h.listenerCounts.entries()].map(([name, counts]) => [name, counts])))), snapshot,
    'open/close cycles must not register more listeners');
});

test('document PiP open/close cycles leave the page clean and listeners flat', async (t) => {
  const h = harness(t);
  const snapshot = () => JSON.parse(JSON.stringify(Object.fromEntries(
    [...h.listenerCounts.entries()].map(([name, counts]) => [name, counts]))));
  await h.pip.toggle(); await flush();
  await h.pip.toggle(); await flush();
  const before = snapshot();
  for (let i = 0; i < 5; i++) {
    await h.pip.toggle(); await flush();
    assert.equal(h.pip.isActive(), true);
    await h.pip.toggle(); await flush();
    assert.equal(h.video.parentNode.id, 'videoStage');
    assert.equal(h.app.classList.contains('is-pip'), false);
  }
  assert.deepEqual(snapshot(), before, 'page listeners must not grow across cycles');
});
