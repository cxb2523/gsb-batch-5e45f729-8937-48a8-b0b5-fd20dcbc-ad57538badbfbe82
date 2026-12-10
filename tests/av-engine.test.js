import test from 'node:test';
import assert from 'node:assert/strict';
import { AVEngine } from '../av-engine.js';
import { idleState } from '../shared.js';

test('stopping A/V during acquisition releases a late stream without starting an encoder', async () => {
  const originalChannel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class {
    postMessage(message) { if (message.type === 'STOP') queueMicrotask(() => this.onmessage({ data: { type: 'RELEASED' } })); }
    close() {}
  };
  try {
    let resolveStream, stopped = 0;
    const engine = new AVEngine({
      mediaDevices: { getUserMedia: () => new Promise(resolve => { resolveStream = resolve; }) },
      openViewer: () => assert.fail('Stopped acquisition must not open a playback tab'),
    });
    const pending = engine.start({ streamId: 'fresh', tabId: 8, tabTitle: 'test', sessionId: 'one', delay: 30, region: 'tab' });
    await engine.stop();
    resolveStream({ getTracks: () => [{ stop() { stopped++; } }] });
    await pending;
    assert.equal(stopped, 1);
    assert.equal(engine.snapshot().active, false);
    assert.equal(engine.session, null);
  } finally { globalThis.BroadcastChannel = originalChannel; }
});

test('a failure opening the foreground viewer releases the acquired tracks', async t => {
  const original = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class {
    postMessage(message) { if (message.type === 'STOP') queueMicrotask(() => this.onmessage({ data: { type: 'RELEASED' } })); }
    close() {}
  };
  t.after(() => { globalThis.BroadcastChannel = original; });
  let resolveStream, opened = false, stopped = 0;
  const tracks = Array.from({ length: 2 }, () => ({ stop() { stopped++; } }));
  const engine = new AVEngine({
    mediaDevices: { getUserMedia: () => new Promise(resolve => { resolveStream = resolve; }) },
    openViewer: async sessionId => {
      assert.equal(sessionId, 'one');
      opened = true;
      throw new Error('[SW-025] 无法创建延迟播放标签页。');
    },
  });
  const pending = engine.start({ streamId: 'fresh', sessionId: 'one', delay: 30, region: 'tab' });
  assert.equal(opened, false);
  resolveStream({ getTracks: () => tracks, getAudioTracks: () => [tracks[0]], getVideoTracks: () => [tracks[1]] });
  const state = await pending;
  assert.ok(opened);
  assert.equal(stopped, 2);
  assert.equal(state.active, false);
  assert.match(state.error, /\[SW-025\]/);
});

test('Stop waits for cleanup already started by an error or viewer closure', async () => {
  const oldChannel = globalThis.BroadcastChannel;
  let channel;
  globalThis.BroadcastChannel = class { constructor() { channel = this; } postMessage() {} close() {} };
  try {
    const engine = new AVEngine({ mediaDevices: { getUserMedia: async () => { throw new DOMException('denied', 'NotAllowedError'); } } });
    const starting = engine.start({ streamId: 'fresh', sessionId: 'one', delay: 30, region: 'tab' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(engine.session, null);
    let finished = false;
    const stopping = engine.stop().then(() => { finished = true; });
    await Promise.resolve();
    assert.equal(finished, false);
    channel.onmessage({ data: { type: 'RELEASED' } });
    await starting; await stopping;
    assert.equal(finished, true);
    assert.equal(engine.snapshot().phase, 'idle');
  } finally { globalThis.BroadcastChannel = oldChannel; }
});

test('crop geometry updates only its session; losing the player releases capture instead of showing the page', async () => {
  let stopped = 0, closed = 0;
  const engine = new AVEngine({ mediaDevices: {} });
  const session = { listeners: [], stream: { getTracks: () => [{ stop() { stopped++; } }] },
    encoder: { async close() { closed++; } },
    channel: { postMessage() { queueMicrotask(() => session.released?.()); }, close() {} } };
  engine.session = session;
  engine.state = { ...idleState(), active: true, mode: 'av', sessionId: 'current' };
  const geometry = { rect: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }, sourceWidth: 1920, sourceHeight: 1080 };
  await engine.setRegion({ sessionId: 'old', geometry });
  assert.equal(session.encoder.geometry, undefined);
  await engine.setRegion({ sessionId: 'current', geometry });
  assert.equal(session.encoder.geometry, geometry); assert.equal(engine.state.sourceWidth, 1920);
  await engine.setRegion({ sessionId: 'current', error: '播放器未完整显示' });
  assert.equal(engine.state.phase, 'interrupted'); assert.equal(engine.state.active, false);
  assert.equal(stopped, 1); assert.equal(closed, 1);
});

test('handoffToAudio preserves the original capture while disabling video and closing the encoder', async () => {
  const events = [];
  const audioTrack = { readyState: 'live', enabled: true, stop() { assert.fail('Handoff ended audio'); } };
  const videoTrack = { readyState: 'live', enabled: true, stop() { assert.fail('Stopping video ends Chrome tab capture'); } };
  const shadowContext = { state: 'running', async close() { events.push('shadow:close'); } };
  const shadowGraph = { muted: true, disconnect() { events.push('shadow:disconnect'); } };
  const engine = new AVEngine({ mediaDevices: {} });
  const session = {
    listeners: [() => events.push('listeners:removed')],
    stream: { getTracks: () => [audioTrack, videoTrack], getAudioTracks: () => [audioTrack], getVideoTracks: () => [videoTrack] },
    encoder: { async close() { events.push('encoder:close'); } },
    channel: {
      postMessage(msg) {
        events.push(`channel:${msg.type}`);
        assert.deepEqual(msg, { type: 'STOP', handoff: true });
      },
      close() { events.push('channel:close'); },
    },
    shadowContext,
    shadowGraph,
  };
  engine.session = session;
  engine.state = { ...idleState(18.5), active: true, mode: 'av', alignAudio: true, tabId: 8, tabTitle: 'Live', sessionId: 's1' };
  const pending = engine.handoffToAudio();
  assert.equal(videoTrack.enabled, false); // The viewer sent no RELEASED acknowledgement.
  const handoff = await pending;
  assert.equal(engine.session, null);
  assert.equal(handoff.delay, 18.5);
  assert.equal(handoff.context, shadowContext);
  assert.equal(handoff.graph, shadowGraph);
  assert.equal(handoff.stream, session.stream);
  assert.equal(audioTrack.enabled, true);
  assert.equal(videoTrack.enabled, false);
  assert.equal(videoTrack.readyState, 'live');
  assert.ok(events.includes('channel:STOP'));
  assert.ok(events.includes('encoder:close'));
  assert.equal(events.includes('shadow:close'), false);
  assert.equal(events.includes('shadow:disconnect'), false);
});
