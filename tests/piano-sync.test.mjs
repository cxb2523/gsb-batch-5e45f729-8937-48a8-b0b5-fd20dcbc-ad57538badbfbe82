import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from './load-ts.mjs';

const { PianoState } = await loadTs('../lib/piano-state.ts');
const { PianoTransport } = await loadTs('../lib/piano-transport.ts');
const { GrandAudio, MAX_VOICES, damperReleaseSeconds } =
  await loadTs('../lib/piano-audio.ts');

/* ---------------------------------------------------------------------------
 * A1 — one pitch, several sources: a single controlled strike, reference
 * counting for release, and the canonical `demo:` score-source boundary.
 * ------------------------------------------------------------------------- */
test('A1: multiple sources own one pitch with a single attack and refcounted release', () => {
  const events = [];
  const state = new PianoState({
    attack: (...a) => events.push(['on', ...a]),
    release: (m) => events.push(['off', m]),
    silence: () => events.push(['silence']),
  });
  state.noteOn(60, 'manual:key', 0.8);
  // A second source joins the same already-sounding pitch without an explicit
  // retrigger request (the normal simultaneous-source case).
  state.noteOn(60, 'auto:score', 0.8);
  assert.equal(events.filter((e) => e[0] === 'on').length, 1, 'one attack only');

  state.noteOff(60, 'manual:key');
  assert.equal(events.filter((e) => e[0] === 'off').length, 0,
    'releasing one source must not damp while the other holds');
  assert.ok(state.held.has(60));
  assert.ok(state.sounding.has(60));

  state.noteOff(60, 'auto:score');
  assert.deepEqual(events.filter((e) => e[0] === 'off'), [['off', 60]]);
  assert.equal(state.held.size, 0);
  assert.equal(state.sounding.size, 0);
});

test('A1: canonical demo sources track ownership without a second live attack', () => {
  const events = [];
  const state = new PianoState({
    attack: (...a) => events.push(['on', ...a]),
    release: (m) => events.push(['off', m]),
    silence: () => {},
  });
  // Score onset (the transport replays events with retrigger=true).
  state.noteOn(60, 'demo:0', 0.8, true);
  assert.equal(events.some((e) => e[0] === 'on'), false,
    'demo audio is scheduled by the transport, not the live adapter');
  assert.ok(state.sounding.has(60));

  // A live player joins the same pitch while the score still owns it.
  state.noteOn(60, 'key:KeyA', 0.78);
  assert.equal(events.filter((e) => e[0] === 'on').length, 0,
    'joining an already-held pitch never stacks an attack');

  state.noteOff(60, 'key:KeyA');
  assert.equal(events.some((e) => e[0] === 'off'), false,
    'one source releasing keeps the note alive');

  // The last source (the score event) releases -> authoritative damper close.
  state.noteOff(60, 'demo:0');
  assert.deepEqual(events.filter((e) => e[0] === 'off'), [['off', 60]]);
  assert.equal(state.sounding.size, 0);
});

/* ---------------------------------------------------------------------------
 * A2 — sustain pedal keeps released notes; lifting it damps every one within
 * the finite damper decay window.
 * ------------------------------------------------------------------------- */
test('A2: sustain pedal release stops every released note with a bounded decay', () => {
  const released = [];
  const state = new PianoState({
    attack() {}, release: (m) => released.push(m), silence() {},
  });
  state.pedal(2, true, 'key:Space');
  for (const midi of [48, 60, 64, 67]) {
    state.noteOn(midi, `key:${midi}`);
    state.noteOff(midi, `key:${midi}`);
  }
  assert.equal(released.length, 0, 'no damping while sustain is down');
  assert.deepEqual([...state.sounding].sort((a, b) => a - b), [48, 60, 64, 67]);

  state.pedal(2, false, 'key:Space');
  assert.deepEqual([...released].sort((a, b) => a - b), [48, 60, 64, 67]);
  assert.equal(state.sounding.size, 0);
  assert.equal(state.pedals[2], false);

  // The decay envelope used by the audio layer is finite and musical.
  for (const midi of [21, 48, 60, 72, 88, 89, 108]) {
    const tail = damperReleaseSeconds(midi);
    assert.ok(Number.isFinite(tail) && tail > 0 && tail <= 1.21,
      `damper window for ${midi} is bounded`);
  }
});

test('A2: same-frame pedal flutter ends in a clean, consistent state', () => {
  const released = [];
  const state = new PianoState({
    attack() {}, release: (m) => released.push(m), silence() {},
  });
  state.pedal(2, true, 'space');
  state.noteOn(60, 'k');
  state.noteOff(60, 'k');
  // Rapid synchronous toggle burst (multiple pedal edges in one frame).
  state.pedal(2, false, 'space');
  state.pedal(2, true, 'space');
  state.pedal(2, false, 'space');
  assert.equal(state.pedals[2], false);
  assert.equal(state.sounding.size, 0);
  assert.ok(released.includes(60));
  // Subsequent playing is unaffected.
  state.noteOn(64, 'k2');
  state.noteOff(64, 'k2');
  assert.ok(released.includes(64));
  assert.equal(state.sounding.size, 0);
});

/* ---------------------------------------------------------------------------
 * A3 — PianoTransport stop / seek in the middle of notes leaves no dangling
 * demo ownership or audio, and replay works; manual sources on the shared
 * state are preserved.
 * ------------------------------------------------------------------------- */
function installRafHarness() {
  const documentTarget = new EventTarget();
  documentTarget.hidden = false;
  const previousDocument = globalThis.document;
  globalThis.document = documentTarget;
  let draw = null;
  const previousRaf = globalThis.requestAnimationFrame;
  const previousCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { draw = fn; return 1; };
  globalThis.cancelAnimationFrame = () => {};
  return {
    documentTarget,
    draw: () => draw?.(),
    restore() {
      globalThis.document = previousDocument;
      globalThis.requestAnimationFrame = previousRaf;
      globalThis.cancelAnimationFrame = previousCaf;
    },
  };
}

const LONG_SCORE = {
  duration: 30,
  voices: [
    { midi: 60, time: 0, release: 20, velocity: 0.8, soft: false },
    { midi: 64, time: 1, release: 2, velocity: 0.8, soft: false },
  ],
  events: [
    { type: 'on', midi: 60, time: 0, velocity: 0.8, id: 'demo:0' },
    { type: 'pedal', index: 2, down: true, time: 0, id: 'demo:p' },
    { type: 'on', midi: 64, time: 0, velocity: 0.8, id: 'demo:1' },
    { type: 'off', midi: 64, time: 1, id: 'demo:1' },
    { type: 'off', midi: 60, time: 20, id: 'demo:0' },
    { type: 'pedal', index: 2, down: false, time: 20, id: 'demo:p' },
  ],
};

test('A3: stopping mid-note clears demo state/audio but keeps a manual performer', () => {
  const harness = installRafHarness();
  const adapter = {
    attacks: 0, released: [],
    attack() { this.attacks++; },
    release(m) { this.released.push(m); },
    silence() {},
  };
  const state = new PianoState(adapter);
  const counters = { canceled: 0 };
  const scheduled = [];
  const audio = {
    context: { currentTime: 10 },
    cancelScore() { counters.canceled++; },
    scheduleNote(note, origin, offset) { scheduled.push({ midi: note.midi, origin, offset }); },
  };
  const transport = new PianoTransport(audio, state);
  try {
    transport.play(LONG_SCORE, () => {}, () => {}, 0);
    harness.draw(); // process the time-0 onsets and pedal down
    assert.ok(state.held.has(60));
    assert.ok(state.pedals[2]);
    assert.ok(state.sounding.has(60));
    assert.equal(scheduled.length, 2);

    // A live player shares the same authoritative state on another pitch.
    state.noteOn(72, 'key:KeyO', 0.8);
    assert.equal(adapter.attacks, 1);

    // Count only the explicit stop below (play() itself stops a prior run).
    counters.canceled = 0;
    transport.stop();
    assert.equal(counters.canceled, 1, 'score audio must be cancelled');
    assert.equal(state.held.has(72), true, 'manual source survives transport stop');
    assert.equal(state.held.has(60), false, 'demo note ownership cleared');
    assert.equal(state.pedals[2], false, 'demo pedal ownership cleared');
    assert.equal(state.sounding.has(60), false, 'no dangling demo sounding note');
    assert.ok(!adapter.released.includes(72), 'the still-held manual note is not damped');
    assert.deepEqual([...adapter.released].sort((a, b) => a - b), [60, 64],
      'demo notes close through the released demo pedal');

    state.noteOff(72, 'key:KeyO');
    assert.deepEqual([...adapter.released].sort((a, b) => a - b), [60, 64, 72]);
    assert.equal(state.sounding.size, 0);

    // Replay from the top works and rebuilds the demo state.
    transport.play(LONG_SCORE, () => {}, () => {}, 0);
    harness.draw();
    assert.ok(state.held.has(60));
    assert.ok(state.pedals[2]);
    transport.stop();
    assert.equal(state.held.has(60), false);
    assert.equal(state.pedals[2], false);
  } finally {
    transport.stop();
    harness.restore();
  }
});

test('A3: seek restores held notes/pedals from audio clock without historical strikes', () => {
  const harness = installRafHarness();
  let strikes = 0;
  const state = new PianoState({ attack() {}, release() {}, silence() {} });
  state.onStrike = () => { strikes++; };
  const scheduled = [];
  const audio = {
    context: { currentTime: 100 },
    cancelScore() {},
    scheduleNote(note, origin, offset) { scheduled.push({ midi: note.midi, origin, offset }); },
  };
  const transport = new PianoTransport(audio, state);
  const score = {
    duration: 30,
    voices: [{ midi: 60, time: 1, release: 20, velocity: 0.8, soft: false }],
    events: [
      { type: 'on', midi: 60, time: 1, velocity: 0.8, id: 'demo:0' },
      { type: 'pedal', index: 2, down: true, time: 2, id: 'demo:p' },
      { type: 'off', midi: 60, time: 4, id: 'demo:0' },
    ],
  };
  try {
    transport.play(score, () => {}, () => {}, 0.15, 10);
    assert.ok(state.pedals[2], 'pedal state restored at seek position');
    assert.ok(state.sounding.has(60), 'sustained note restored as sounding');
    assert.equal(state.held.size, 0, 'note-off before seek leaves no held key');
    assert.equal(strikes, 0, 'historical attacks must not replay hammer strikes');
    assert.equal(scheduled[0].offset, 10);
    assert.equal(scheduled[0].origin, 90.15);

    transport.stop();
    assert.equal(state.sounding.size, 0);
    assert.equal(state.pedals[2], false);
  } finally {
    transport.stop();
    harness.restore();
  }
});

/* ---------------------------------------------------------------------------
 * A4/A5 — GrandAudio voice registry is bounded for both live and score
 * voices and stays stable across repeated bursts.
 * ------------------------------------------------------------------------- */
function mockAudioGraph() {
  const sources = [];
  const param = (value = 1) => ({
    value,
    setValueAtTime() {}, exponentialRampToValueAtTime() {},
    linearRampToValueAtTime() {}, cancelScheduledValues() {}, setTargetAtTime() {},
  });
  const node = () => ({
    connect() { return node; }, disconnect() {},
    gain: param(), frequency: param(1000), Q: param(0), pan: param(0),
    threshold: param(-6), knee: param(3), ratio: param(20),
    attack: param(0), release: param(0.18),
    buffer: null, playbackRate: param(1),
    start() {}, stop() {}, onended: null,
  });
  const ctx = {
    state: 'running', sampleRate: 44100, currentTime: 0, baseLatency: 0.01,
    destination: {},
    createGain: node, createBiquadFilter: node, createStereoPanner: node,
    createDynamicsCompressor: node,
    createAnalyser: () => ({ connect() {}, disconnect() {}, getByteFrequencyData() {} }),
    createConvolver: () => ({ buffer: null, connect() {} }),
    createBufferSource: () => { const s = node(); sources.push(s); return s; },
    resume: async () => {}, close: async () => {},
  };
  const sound = new GrandAudio();
  sound.context = ctx;
  sound.status = 'ready';
  sound.input = node(); sound.master = node(); sound.dry = node();
  sound.wet = node(); sound.convolver = node();
  sound.analyser = { connect() {}, disconnect() {} };
  for (let m = 21; m <= 108; m++) sound.buffers.set(m, { duration: 10 });
  const flushEnded = () => {
    for (const s of sources) {
      if (s.onended) { const cb = s.onended; s.onended = null; cb(); }
    }
  };
  return { sound, sources, flushEnded };
}

test('A4: rapid live attacks keep active voice count under the cap', () => {
  const { sound } = mockAudioGraph();
  for (let i = 0; i < 1000; i++) sound.attack(21 + (i % 88), 0.8, false);
  assert.ok(sound.voiceCount <= MAX_VOICES, `records ${sound.voiceCount} > ${MAX_VOICES}`);
  assert.ok(sound.metrics().voices <= MAX_VOICES);
  // A second, larger burst must not grow the registry linearly.
  const before = sound.voiceCount;
  for (let i = 0; i < 2000; i++) sound.attack(21 + (i % 88), 0.8, false);
  assert.ok(sound.voiceCount <= MAX_VOICES);
  assert.ok(sound.voiceCount <= before + 2, 'registry must stay at steady state');
});

test('A4: dense score scheduling is bounded too and cancelScore clears active voices', () => {
  const { sound } = mockAudioGraph();
  for (let i = 0; i < 2000; i++) {
    sound.scheduleNote(
      { id: `n${i}`, midi: 21 + (i % 88), time: i * 0.002, release: i * 0.002 + 0.3, velocity: 0.8, soft: false },
      100, 0,
    );
  }
  assert.ok(sound.voiceCount <= MAX_VOICES, `score records ${sound.voiceCount}`);
  sound.cancelScore();
  assert.equal(sound.metrics().voices, 0, 'cancelled score voices are no longer active');
});

test('A1 audio layer: manual and scheduled voices for one pitch never stack', () => {
  const { sound, flushEnded } = mockAudioGraph();
  sound.attack(60, 0.8, false);
  assert.equal(sound.voiceCount, 1);
  // A scheduled score note for the same sounding pitch joins the live voice.
  sound.scheduleNote(
    { id: 's1', midi: 60, time: 0, release: 5, velocity: 0.8, soft: false }, 10, 0,
  );
  assert.equal(sound.voiceCount, 1, 'duplicate pitch voice suppressed');

  // Key release (all state sources gone) damps the controlled voice.
  sound.release(60);
  assert.equal(sound.metrics().voices, 0);
  flushEnded();
  assert.equal(sound.voiceCount, 0);

  // A score voice followed by a manual strike is superseded, not layered.
  sound.scheduleNote(
    { id: 's2', midi: 62, time: 0, release: 5, velocity: 0.8, soft: false }, 10, 0,
  );
  sound.attack(62, 0.8, false);
  const active62 = [...sound.voices.values()].filter((v) => v.midi === 62 && !v.released);
  assert.equal(active62.length, 1, 'only the newest controlled voice stays active');
  flushEnded();
});

test('A5: repeated burst rounds leave no accumulating voice records', () => {
  const { sound, flushEnded } = mockAudioGraph();
  let peak = 0;
  for (let round = 0; round < 12; round++) {
    for (let i = 0; i < 300; i++) sound.attack(21 + (i % 88), 0.8, false);
    peak = Math.max(peak, sound.voiceCount);
    assert.ok(sound.voiceCount <= MAX_VOICES);
    // Simulate the audio clock delivering source.onended after stop times.
    flushEnded();
    assert.equal(sound.voiceCount, 0, `round ${round} records leaked`);
    assert.equal(sound.metrics().voices, 0);
  }
  assert.ok(peak <= MAX_VOICES);
});

/* ---------------------------------------------------------------------------
 * Visual invariant — the real PianoModel must return every key/hammer/damper
 * to rest after ultra-short clicks, rapid retrigger bursts and abrupt stop.
 * ------------------------------------------------------------------------- */
test('Mechanics: rapid clicks and abrupt transport stop settle to rest', async () => {
  const previousDocument = globalThis.document;
  globalThis.document = {
    // oxlint-disable-next-line typescript/no-deprecated
    createElement: () => ({
      getContext: () => new Proxy({}, {
        get: (t, k) => t[k] ?? (() => {}),
        set: (t, k, v) => { t[k] = v; return true; },
      }),
    }),
  };
  try {
    const { PianoModel } = await loadTs('../lib/piano-model.ts');
    const model = new PianoModel();
    const empty = new Set();
    const c4 = model.keys[39];

    // Ultra-short click: strike, release before the next frame is held.
    model.strike(60);
    for (let f = 0; f < 120; f++) model.animate(1 / 60, f / 60, empty, empty, [false, false, false], empty);
    assert.ok(c4.depression < 0.02, `key settled depression ${c4.depression}`);
    assert.ok(Math.abs(c4.hammer.rotation.x) < 0.02, `hammer settled ${c4.hammer.rotation.x}`);
    assert.ok(c4.lift < 0.002, `damper settled lift ${c4.lift}`);

    // 40 micro-clicks at ~8 ms spacing with immediate release.
    for (let i = 0; i < 40; i++) {
      model.strike(60);
      model.animate(1 / 120, i / 120, empty, empty, [false, false, false], empty);
    }
    for (let f = 0; f < 240; f++) model.animate(1 / 120, (40 + f) / 120, empty, empty, [false, false, false], empty);
    assert.ok(c4.depression < 0.02);
    assert.ok(Math.abs(c4.hammer.rotation.x) < 0.02);
    assert.ok(c4.lift < 0.002);

    // Abrupt stop mid-strike while a chord and pedal are engaged.
    const held = new Set([48, 60, 72]);
    for (let f = 0; f < 30; f++) {
      if (f % 6 === 0) for (const m of held) model.strike(m);
      model.animate(1 / 120, f / 120, held, held, [true, false, true], held);
    }
    // Transport stop / allOff: authoritative sets become empty.
    for (let f = 0; f < 300; f++) model.animate(1 / 120, (30 + f) / 120, empty, empty, [false, false, false], empty);
    for (const m of [48, 60, 72]) {
      const k = model.keys[m - 21];
      assert.ok(k.depression < 0.02, `MIDI ${m} key rest`);
      assert.ok(Math.abs(k.hammer.rotation.x) < 0.02, `MIDI ${m} hammer rest`);
      assert.ok(k.lift < 0.002, `MIDI ${m} damper rest`);
      assert.ok(Number.isFinite(k.hammer.rotation.x) && Number.isFinite(k.damper.position.y));
    }
  } finally {
    globalThis.document = previousDocument;
  }
});
