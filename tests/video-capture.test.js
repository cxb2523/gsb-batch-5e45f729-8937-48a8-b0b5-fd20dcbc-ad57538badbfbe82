import test from 'node:test';
import assert from 'node:assert/strict';
import { VIDEO_PRESETS, videoOptions, captureSize, cropPixels, outputSize, queueBudget } from '../video-options.js';
import { locatePlayer } from '../player-locator.js';

test('crop coordinates map to native pixels; quality stays bounded and never initially upscales', () => {
  const geometry = { viewport: { width: 1600, height: 1000 }, rect: { x: 0.05, y: 0.1, width: 0.8, height: 0.72 } };
  assert.deepEqual(captureSize(VIDEO_PRESETS['1080p60'], geometry), { width: 2400, height: 1500 });
  assert.deepEqual(cropPixels({ visibleRect: { x: 0, y: 0, width: 2400, height: 1500 } }, geometry), { x: 120, y: 150, width: 1920, height: 1080 });
  assert.deepEqual(cropPixels({ codedWidth: 1000, codedHeight: 1000 },
    { rect: { x: 0.1015, y: 0.1205, width: 0.6, height: 0.4 } }), { x: 102, y: 122, width: 598, height: 398 });
  assert.deepEqual(captureSize(VIDEO_PRESETS['1080p60'], { ...geometry, viewport: { ...geometry.viewport, devicePixelRatio: 2 } }), { width: 3200, height: 2000 });
  assert.deepEqual(outputSize({ width: 640, height: 360 }, VIDEO_PRESETS['1080p60']), { width: 640, height: 360 });
  assert.deepEqual(outputSize({ width: 1988, height: 1118 }, VIDEO_PRESETS['1080p60'], 16 / 9), { width: 1920, height: 1080 });
  assert.equal(VIDEO_PRESETS['1080p60'].level, '2a');
  assert.deepEqual(videoOptions({ quality: 'bad', region: 'bad' }), { quality: '720p30', region: 'player' });
  assert.ok(queueBudget(4_000_000).pending >= 8_000_000 * 12 / 8);
  assert.ok(queueBudget(VIDEO_PRESETS['1080p60'].bitrate).pending >= 20_000_000 * 12 / 8);
  assert.ok(queueBudget(20_000_000).playback <= 32 * 1024 * 1024);
});

test('locator reads video bounds without mutations; clipped or stale manual regions fail clearly', () => {
  const names = ['document', 'innerWidth', 'innerHeight', 'scrollX', 'scrollY', 'devicePixelRatio', 'getComputedStyle'];
  const originals = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  let top = 100;
  const video = Object.freeze({ videoWidth: 1920, videoHeight: 1080,
    getBoundingClientRect: () => ({ left: 80, top, width: 1280, height: 720, right: 1360, bottom: top + 720 }) });
  const root = { querySelectorAll: () => [video] };
  Object.assign(globalThis, { document: { location: { hostname: 'live.bilibili.com' }, querySelector: () => root }, innerWidth: 1600, innerHeight: 1000,
    scrollX: 0, scrollY: 0, devicePixelRatio: 2, getComputedStyle: () => ({ visibility: 'visible' }) });
  try {
    const region = locatePlayer(null);
    assert.deepEqual(region.rect, { x: 0.05, y: 0.1, width: 0.8, height: 0.72 });
    assert.equal(region.sourceWidth, 1920);
    top = -10;
    assert.match(locatePlayer(null).error, /未完整显示/);
    assert.match(locatePlayer(null, 'manual', { viewport: { width: 1600, height: 900 } }).error, /重新框选/);
  } finally {
    for (const name of names) { if (originals[name]) Object.defineProperty(globalThis, name, originals[name]); else delete globalThis[name]; }
  }
});

test('live sites crop the fitted room video as its layout, alignment and source dimensions change', async t => {
  let box = { left: 65, top: 77.5, width: 1510, height: 735 };
  const video = { videoWidth: 1920, videoHeight: 1080,
    getBoundingClientRect: () => box };
  const preview = { videoWidth: 1280, videoHeight: 720,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1920, height: 825 }) };
  const roots = new Map();
  const document = { location: { hostname: '' }, querySelector: selector => roots.get(selector),
    querySelectorAll: () => [preview, video], addEventListener() {}, removeEventListener() {} };
  const css = { visibility: 'visible', objectFit: 'contain', objectPosition: '50% 50%' };
  const messages = [];
  let onResize;
  const observed = new Set();
  const globals = { document, innerWidth: 1920, innerHeight: 825, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    addEventListener() {}, removeEventListener() {},
    ResizeObserver: class {
      constructor(callback) { onResize = callback; }
      observe(node) { observed.add(node); }
      unobserve(node) { observed.delete(node); }
      disconnect() { observed.clear(); }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: { runtime: { sendMessage: async message => { messages.push(message); } } },
    getComputedStyle: element => {
      const { width, height } = element.getBoundingClientRect();
      return { width: width + 'px', height: height + 'px', ...css };
    } };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else delete globalThis[name]; });
  }
  for (const [host, selector] of [['www.yangshipin.cn', '.live-main-l-player'], ['www.qie.tv', '#live-room-player']]) {
    document.location.hostname = host;
    roots.clear();
    roots.set(selector, { querySelectorAll: tag => tag === 'video' ? [video] : [] });
    const region = locatePlayer(null);
    assert.equal(region.sourceWidth, 1920);
    const width = 735 * (1920 / 1080);
    assert.ok(Math.abs(region.rect.width * 1920 - width) < 1e-8);
    assert.ok(Math.abs(region.rect.x * 1920 - (65 + (1510 - width) / 2)) < 1e-8);
    assert.equal(region.rect.y, 77.5 / 825);
    assert.equal(region.rect.height, 735 / 825);
  }
  locatePlayer('responsive-room');
  assert.ok(observed.has(video));
  // The same room switches from side bars to top/bottom bars without changing source.
  box = { left: 30, top: 20, width: 960, height: 720 };
  onResize();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.deepEqual(messages[0].geometry.rect, { x: 30 / 1920, y: 110 / 825, width: 960 / 1920, height: 540 / 825 });
  globalThis.__liveAudioSyncLocator.close();
  assert.equal(observed.size, 0);
  css.objectPosition = '50% 100%';
  assert.equal(locatePlayer(null).rect.y, 200 / 825);
  css.objectFit = 'cover';
  assert.equal(locatePlayer(null).rect.height, 720 / 825);
  Object.assign(css, { objectFit: 'contain', objectPosition: '50% 50%', boxSizing: 'border-box',
    width: '480px', height: '360px', paddingLeft: '16px', borderLeftWidth: '4px' });
  assert.equal(locatePlayer(null).rect.x, 70 / 1920);
  video.videoWidth = 0;
  assert.match(locatePlayer(null).error, /尚未就绪/);
  roots.clear();
  assert.equal(locatePlayer(null).sourceWidth, 1280);
});

test('Tencent Sports maps the fitted video inside the match iframe into tab coordinates', t => {
  const video = { videoWidth: 960, videoHeight: 540,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 400, height: 300 }) };
  const frame = {
    contentDocument: { querySelectorAll: () => [video] },
    offsetWidth: 504, offsetHeight: 404, clientWidth: 500, clientHeight: 400, clientLeft: 2, clientTop: 2,
    getBoundingClientRect: () => ({ left: 40, top: 80, width: 756, height: 606 }),
  };
  const globals = { innerWidth: 1200, innerHeight: 900, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    document: { location: { hostname: 'sports.qq.com' }, querySelector: selector => {
      assert.equal(selector, '#live-box #liveIframe');
      return frame;
    } },
    getComputedStyle: () => ({ visibility: 'visible', width: '400px', height: '300px',
      objectFit: 'contain', objectPosition: '50% 50%' }) };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else delete globalThis[name]; });
  }
  const region = locatePlayer(null);
  assert.equal(region.sourceWidth, 960);
  assert.deepEqual(region.rect, { x: 58 / 1200, y: 169.25 / 900, width: 600 / 1200, height: 337.5 / 900 });
  frame.clientWidth = 350;
  assert.match(locatePlayer(null).error, /未完整显示/);
  frame.contentDocument = null;
  assert.match(locatePlayer(null).error, /手动框选/);
});

test('selected component is remeasured on Start and during capture; losing it interrupts the session', t => {
  let tick, leaving, stopped = false, box = null;
  const messages = [];
  const globals = {
    document: { location: { hostname: 'example.test' }, removeEventListener() {} },
    innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    __liveAudioSyncElement: { bounds: () => box },
    addEventListener(type, cb) { if (type === 'pagehide') leaving = cb; }, removeEventListener() {},
    setInterval(cb) { tick = cb; return 1; }, clearInterval() { stopped = true; },
    chrome: { runtime: { sendMessage: async msg => { messages.push(msg); } } },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else delete globalThis[name]; });
  }
  assert.match(locatePlayer('first', 'element').error, /选择/);
  box = { left: 80, top: 60, width: 320, height: 180 };
  assert.deepEqual(locatePlayer('second', 'element').rect, { x: 0.1, y: 0.1, width: 0.4, height: 0.3 });
  box.left = 160;
  tick(); tick();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].geometry.rect.x, 0.2);
  box = null;
  tick();
  assert.match(messages[1].error, /选择/);
  leaving();
  assert.match(messages[2].error, /离开/);
  assert.equal(stopped, true);
  assert.equal(globalThis.__liveAudioSyncLocator, undefined);
});
