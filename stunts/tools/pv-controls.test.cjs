// Regression tests for the track overview's canonical orbit state (stunts/pv-controls.js).
// Runs with plain Node:  node stunts/tools/pv-controls.test.cjs
//
// These mirror the task's acceptance checks A1..A5 at the state-machine level; the
// browser-level wiring (real DOM events + renderPreview camera) is exercised separately
// by the CDP verification harness in the attempt's temp directory.
'use strict';
const assert = require('assert');
const path = require('path');
const SP = require(path.join(__dirname, '..', 'pv-controls.js'));
const { PreviewOrbit, INIT_AZ, INIT_EL, INIT_ZOOM, EL_MIN, EL_MAX, ZOOM_MIN, ZOOM_MAX, AZ_GAIN } = SP;

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok -', name); }
  catch (e) { console.error('FAIL -', name); console.error(e && e.stack || e); process.exitCode = 1; }
}
const approx = (a, b, eps) => Math.abs(a - b) <= eps;
// deterministic PRNG so the stress run is reproducible
function lcg(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

// Drive the controller the same way main.js's pointer handler does: one begin, a stream
// of normalized positions, then an end for the same pointer id.
function drag(orbit, points, id = 1) {
  orbit.begin(points[0][0], points[0][1], id);
  for (let i = 1; i < points.length; i++) orbit.move(points[i][0], points[i][1]);
  orbit.end(id);
}

console.log('PreviewOrbit invariants');

test('initial state is the tuned framing and inside all legal ranges', () => {
  const o = new PreviewOrbit();
  assert.ok(approx(o.az, INIT_AZ, 1e-12));
  assert.ok(approx(o.el, INIT_EL, 1e-12));
  assert.ok(approx(o.zoom, INIT_ZOOM, 1e-12));
  assert.ok(o.azDeg >= 0 && o.azDeg < 360);
  assert.ok(o.el >= EL_MIN && o.el <= EL_MAX);
  assert.ok(o.zoom >= ZOOM_MIN && o.zoom <= ZOOM_MAX);
});

test('A1: 20 drag/release rounds freeze exactly after release (no drift source)', () => {
  const o = new PreviewOrbit();
  const rnd = lcg(78523);
  for (let round = 0; round < 20; round++) {
    const x0 = 0.2 + rnd() * 0.6, y0 = 0.2 + rnd() * 0.5;
    const pts = [[x0, y0]];
    const n = 8 + Math.floor(rnd() * 20);
    let x = x0, y = y0;
    for (let i = 0; i < n; i++) { x += (rnd() - 0.5) * 0.08; y += (rnd() - 0.5) * 0.05; pts.push([x, y]); }
    drag(o, pts);
    assert.strictEqual(o.dragging, false);
    const snap = o.view();
    // simulate 500ms of frames: nothing but input can mutate the state
    for (let f = 0; f < 60; f++) { const v = o.view(); assert.ok(approx(v.az, snap.az, 1e-15) && approx(v.el, snap.el, 1e-15) && approx(v.zoom, snap.zoom, 1e-15)); }
    assert.ok(o.azDeg >= 0 && o.azDeg < 360);
  }
});

test('drag maps pointer deltas 1:1 with the legacy gains and wraps azimuth', () => {
  const o = new PreviewOrbit();
  const az0 = o.az, el0 = o.el;
  drag(o, [[0.5, 0.5], [0.5 + 0.1, 0.5], [0.5 + 0.1, 0.5 + 0.1]]);
  // dx=+0.1 -> az -= 0.1*PI*1.5 ; dy=+0.1 -> el += 0.1*0.6
  assert.ok(approx(o.az, (az0 - 0.1 * AZ_GAIN + Math.PI * 2) % (Math.PI * 2), 1e-12));
  assert.ok(approx(o.el, Math.min(EL_MAX, el0 + 0.06), 1e-12));
  // a huge drag wraps to a legal angle instead of growing unbounded
  drag(o, [[0, 0], [100, 100]]);
  assert.ok(o.azDeg >= 0 && o.azDeg < 360);
  assert.ok(o.el <= EL_MAX && o.el >= EL_MIN);
});

test('elevation is clamped at both limits', () => {
  const o = new PreviewOrbit();
  // dragging down (y grows) raises elevation toward EL_MAX, as in the original mapping
  drag(o, [[0.5, 0.5], [0.5, 5]]);
  assert.ok(approx(o.el, EL_MAX, 1e-12));
  o.reset();
  // dragging up (y shrinks) lowers it toward EL_MIN
  drag(o, [[0.5, 0.5], [0.5, -5]]);
  assert.ok(approx(o.el, EL_MIN, 1e-12));
});

test('A2: wheel changes distance only; angle and per-pixel sensitivity are invariant', () => {
  const o = new PreviewOrbit();
  // drag to a known angle
  drag(o, [[0.5, 0.5], [0.62, 0.5]]);
  const azAfterDrag = o.az, elAfterDrag = o.el;
  // measure per-pixel sensitivity on a fresh small gesture
  const sens = () => { const a = o.az; drag(o, [[0.5, 0.5], [0.52, 0.5]]); const d = (a - o.az + Math.PI * 2) % (Math.PI * 2); return d / 0.02; };
  const sBefore = sens();
  const azBeforeWheels = o.az;
  // 10 wheel notches (zoom in, wheel-up convention d=-100 as the page maps deltaY)
  for (let i = 0; i < 10; i++) o.wheel(-100);
  assert.ok(o.zoom < 1 && o.zoom >= ZOOM_MIN);
  assert.ok(approx(o.az, azBeforeWheels, 1e-12), 'wheel must not move the azimuth');
  assert.ok(approx(o.el, elAfterDrag, 1e-12), 'wheel must not move the elevation');
  const sAfter = sens();
  assert.ok(Math.abs(sAfter - sBefore) / sBefore <= 0.10, `sensitivity changed ${sBefore} -> ${sAfter}`);
  // wheel during a drag neither breaks ownership nor jumps the anchor
  o.begin(0.5, 0.5, 7); o.move(0.55, 0.5); const azMid = o.az;
  o.wheel(120); o.wheel(-60);
  assert.strictEqual(o.dragging, true);
  o.move(0.6, 0.5); o.end(7);
  assert.ok(o.az !== azMid);
  assert.strictEqual(o.dragging, false);
});

test('wheel zoom is clamped and stays finite over thousands of notches', () => {
  const o = new PreviewOrbit();
  for (let i = 0; i < 2000; i++) o.wheel(100);
  assert.ok(approx(o.zoom, ZOOM_MAX, 1e-12));
  o.reset();
  for (let i = 0; i < 2000; i++) o.wheel(-100);
  assert.ok(approx(o.zoom, ZOOM_MIN, 1e-12));
  o.wheel(NaN); o.wheel(Infinity); o.wheel(-Infinity);
  assert.ok(Number.isFinite(o.zoom) && o.zoom >= ZOOM_MIN && o.zoom <= ZOOM_MAX);
});

test('A3: session start, track switch and dialog close all restore the initial framing', () => {
  for (let round = 0; round < 5; round++) {
    const o = new PreviewOrbit();
    o.startSession();
    drag(o, [[0.3, 0.4], [0.9, 0.7], [0.1, 0.2]]);
    for (let i = 0; i < 8; i++) o.wheel(100);
    assert.ok(Math.abs(o.az - INIT_AZ) > 0.01 || o.zoom !== INIT_ZOOM);   // the state really moved
    // leaving and returning (the renderer's pvT0 null -> startSession)
    o.startSession();
    assert.ok(approx(o.az, INIT_AZ, 1e-12) && approx(o.el, INIT_EL, 1e-12) && approx(o.zoom, INIT_ZOOM, 1e-12));
    // switch track via the game name
    o.setTrackKey('TRK01');
    drag(o, [[0.5, 0.5], [0.8, 0.3]]); o.wheel(-200);
    assert.strictEqual(o.setTrackKey('TRK02'), true);
    assert.ok(approx(o.az, INIT_AZ, 1e-12) && approx(o.el, INIT_EL, 1e-12) && approx(o.zoom, INIT_ZOOM, 1e-12));
    assert.strictEqual(o.setTrackKey('TRK02'), false);   // same key is not a switch
    // open then close a covering dialog
    drag(o, [[0.5, 0.5], [0.2, 0.8]]); o.wheel(150);
    o.begin(0.5, 0.5, 1); o.move(0.6, 0.5);
    assert.strictEqual(o.setModal(true), true);
    assert.strictEqual(o.dragging, false, 'opening a dialog cleans the gesture');
    assert.strictEqual(o.setModal(true), false);
    assert.strictEqual(o.setModal(false), true);
    assert.ok(approx(o.az, INIT_AZ, 1e-12) && approx(o.el, INIT_EL, 1e-12) && approx(o.zoom, INIT_ZOOM, 1e-12));
    // world counter signal resets too
    o.setWorldVersion(1); drag(o, [[0.5, 0.5], [0.9, 0.9]]);
    assert.strictEqual(o.setWorldVersion(2), true);
    assert.ok(approx(o.zoom, INIT_ZOOM, 1e-12));
  }
});

test('A4: 500 rapid mixed rounds stay legal and arithmetic does not drift', () => {
  const o = new PreviewOrbit();
  const rnd = lcg(424242);
  for (let round = 0; round < 500; round++) {
    o.begin(0.5, 0.5, 1);
    for (let i = 0; i < 12; i++) {
      o.move(0.5 + (rnd() - 0.5) * 1.6, 0.5 + (rnd() - 0.5) * 1.2);
      o.wheel((rnd() - 0.5) * 600);
      const v = o.view();
      assert.ok(Number.isFinite(v.az) && v.az >= 0 && v.az < Math.PI * 2, `az out of range round ${round}`);
      assert.ok(v.el >= EL_MIN && v.el <= EL_MAX);
      assert.ok(v.zoom >= ZOOM_MIN && v.zoom <= ZOOM_MAX);
    }
    o.end(1);
  }
  // 10k tiny deltas: the normalized angle matches the exact accumulated value within float noise
  const o2 = new PreviewOrbit();
  let sum = 0;
  for (let i = 0; i < 10000; i++) { const dx = 1e-6; sum += dx * AZ_GAIN; o2.applyDelta(dx, 0); }
  const expected = ((INIT_AZ - sum) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
  assert.ok(approx(o2.az, expected, 1e-9), `accumulation drift ${Math.abs(o2.az - expected)}`);
});

test('A5: leave/blur/cancel cleanup releases the gesture and freezes the state', () => {
  for (let round = 0; round < 10; round++) {
    const o = new PreviewOrbit();
    o.begin(0.5, 0.5, 1); o.move(0.6, 0.55); o.move(0.65, 0.6);
    const snap = o.view();
    o.cancelDrag();   // what main.js's blur / visibility / pointerout / leave-picture path calls
    assert.strictEqual(o.dragging, false);
    assert.strictEqual(o.dragId, null);
    for (let i = 0; i < 10; i++) assert.deepStrictEqual(o.view(), snap);
    // a new press works immediately: no stuck pressed state
    o.begin(0.4, 0.4, 1); assert.strictEqual(o.dragging, true); o.end(1);
    // releases from another pointer id do not end this gesture
    o.begin(0.5, 0.5, 3);
    assert.strictEqual(o.end(99), false);
    assert.strictEqual(o.dragging, true);
    assert.strictEqual(o.end(3), true);
    assert.strictEqual(o.dragging, false);
  }
});

test('singleton is shared and reusable', () => {
  assert.ok(SP.orbit instanceof PreviewOrbit);
  const a = SP.orbit, b = require(path.join(__dirname, '..', 'pv-controls.js')).orbit;
  assert.strictEqual(a, b);
});

if (process.exitCode) { console.error('\nSome tests failed.'); process.exit(process.exitCode); }
else console.log(`\n${passed} controller test groups passed.`);
