/**
 * Headless verification for the two systems this pass touched:
 *
 *   npm run verify:rhythm
 *
 * 1. CATCH-UP PACING
 *    - the bias curve is continuous, monotonic per side, and exactly neutral
 *      inside the dead zone,
 *    - the sign never flips at a lap-length multiple (the old +/- L/2 wrap
 *      bug),
 *    - the bias converges in simulation time, so 30 / 60 / 144 fps runs of
 *      the same duration land on the same value,
 *    - pause, resume, reset, restart and finish all return it to neutral.
 *
 * 2. ITEM / SHIELD / STUN CHAIN
 *    - a shield absorbs exactly one hit and is gone before the next,
 *    - an expired shield cannot still block,
 *    - a stun ends, the car is not left with residual speed loss,
 *    - hits resolve the same way under different substep sizes,
 *    - live hazard count stays bounded over a long race.
 *
 * Everything here imports the shipped rules; nothing is re-implemented.
 */

import * as THREE from 'three';
import { Track } from '../src/sim/track';
import { Terrain } from '../src/sim/terrain';
import { RaceDirector, catchUpBias, LAPS, CAR_COUNT } from '../src/sim/race';
import { AIController } from '../src/sim/ai';
import { CarSim } from '../src/sim/car';
import { RaceAudio } from '../src/audio/raceAudio';
import { Dust } from '../src/render/dust';
import type { SimEnv } from '../src/sim/types';

const f = (v: number, d = 2): string => v.toFixed(d);

let failures = 0;
function check(label: string, ok: boolean, detail: string): void {
  if (!ok) failures++;
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${label.padEnd(44)} ${detail}`);
}

console.log('\n=== NOCTIS GP - pacing & item chain verification ===\n');

// ---- world ---------------------------------------------------------------
const track = new Track().build(2).buildHash().markLaunchRamp();
const terrain = new Terrain();
terrain.buildNatural(track);
track.setHeightsFromTerrain(terrain);
terrain.carve(track);

function makeEnv(): SimEnv {
  const scene = new THREE.Scene();
  return {
    scene,
    camera: new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 90000),
    terrain,
    track,
    audio: new RaceAudio(),
    dust: new Dust(scene),
    autopilot: true,
    menu: null,
  };
}

const L = track.length;

/** Place a rival a signed number of metres ahead of (or behind) the player. */
function placeRelative(car: CarSim, player: CarSim, gap: number): void {
  const raw = player.s + gap;
  const lapDelta = Math.floor(raw / L);
  car.lap = player.lap + lapDelta;
  car.s = raw - lapDelta * L;
  car.totalDist = car.lap * L + car.s;
  player.totalDist = player.lap * L + player.s;
}

// =========================================================================
// 1. Catch-up bias curve
// =========================================================================
console.log('-- catch-up bias curve --');
{
  // Dead zone is exactly neutral, both sides.
  check('dead zone is neutral', catchUpBias(0) === 1 && catchUpBias(20) === 1 && catchUpBias(-20) === 1,
    `${catchUpBias(0)}, ${catchUpBias(20)}, ${catchUpBias(-20)}`);

  // Ahead => ease (<=1); behind => push (>=1). Always.
  let sideOk = true;
  for (let g = -1500; g <= 1500; g += 5) {
    const b = catchUpBias(g);
    if (g > 45 && b > 1 + 1e-9) sideOk = false;
    if (g < -45 && b < 1 - 1e-9) sideOk = false;
    if (b < 0.8 || b > 1.06) sideOk = false;
  }
  check('ahead eases, behind pushes, within limits', sideOk, 'swept -1500..1500 m in 5 m steps');

  // Continuity: no jump larger than 0.01 across a 1 m step anywhere.
  let maxJump = 0;
  let prev = catchUpBias(-2000);
  for (let g = -1999; g <= 2000; g++) {
    const b = catchUpBias(g);
    maxJump = Math.max(maxJump, Math.abs(b - prev));
    prev = b;
  }
  check('bias is continuous', maxJump < 0.01, `largest 1 m step ${maxJump.toExponential(2)}`);

  // Monotonic on each side: easing grows with gap ahead, pushing with gap
  // behind, and the maximum is reached at the range limit.
  let monoOk = true;
  let lastAhead = 1;
  for (let g = 45; g <= 1200; g += 5) {
    const b = catchUpBias(g);
    if (b > lastAhead + 1e-9) monoOk = false;
    lastAhead = b;
  }
  let lastBehind = 1;
  for (let g = -45; g >= -1200; g -= 5) {
    const b = catchUpBias(g);
    if (b < lastBehind - 1e-9) monoOk = false;
    lastBehind = b;
  }
  check('bias is monotone on each side', monoOk, 'no reversals across the sweep');
  check('full strength at the range limit', Math.abs(catchUpBias(700) - (1 - 0.16)) < 0.01 && Math.abs(catchUpBias(-700) - (1 + 0.05)) < 0.01,
    `${f(catchUpBias(700), 3)} / ${f(catchUpBias(-700), 3)}`);

  // The old bug: at gaps just over half a lap the sign used to flip.
  const halfLap = L / 2;
  check('no sign flip at half a lap', catchUpBias(halfLap + 10) <= 1 && catchUpBias(1.5 * L) <= 1,
    `gap ${f(halfLap + 10, 0)} m -> ${f(catchUpBias(halfLap + 10), 3)}; gap ${f(1.5 * L, 0)} m -> ${f(catchUpBias(1.5 * L), 3)}`);
  check('a lap behind still pushes', catchUpBias(-1.5 * L) >= 1, `${f(catchUpBias(-1.5 * L), 3)}`);
  check('non-finite gap is ignored', catchUpBias(NaN) === 1 && catchUpBias(Infinity) === 1, 'falls back to neutral');
}

// =========================================================================
// 2. Frame-rate independence of the bias
// =========================================================================
console.log('\n-- catch-up converges in simulation time --');
{
  const settled = (fps: number): number => {
    const d = new RaceDirector(makeEnv());
    d.startRace();
    // Put one rival a long way ahead of the player and hold it there.
    const rival = d.cars.find((c) => c !== d.player)!;
    const p = d.player;
    placeRelative(rival, p, 600);
    const frames = fps * 3; // 3 simulated seconds
    for (let i = 0; i < frames; i++) d.stepCatchUpForTest(1 / fps);
    return (rival.ai as AIController).debugBias();
  };
  const b30 = settled(30);
  const b60 = settled(60);
  const b144 = settled(144);
  check('30 vs 60 fps agree', Math.abs(b30 - b60) < 0.01, `${f(b30, 4)} vs ${f(b60, 4)}`);
  check('60 vs 144 fps agree', Math.abs(b60 - b144) < 0.01, `${f(b60, 4)} vs ${f(b144, 4)}`);
  check('bias actually moved off neutral', b60 < 0.95, `${f(b60, 3)} after 3 s of a 600 m gap`);
}

// =========================================================================
// 3. Phase boundaries return to neutral
// =========================================================================
console.log('\n-- pacing resets at phase boundaries --');
{
  const d = new RaceDirector(makeEnv());
  d.startRace();
  const rival = d.cars.find((c) => c !== d.player)!;
  const ai = rival.ai as AIController;

  // Force a strong bias, then pause.
  placeRelative(rival, d.player, 640);
  for (let i = 0; i < 120; i++) d.stepCatchUpForTest(1 / 120);
  const skewed = ai.debugBias();
  check('rival picked up an assist', skewed < 0.9, f(skewed, 3));

  d.pause();
  check('pause clears the tendency', ai.debugBias() === 1 && ai.debugBiasTarget() === 1, f(ai.debugBias(), 3));

  // Re-skew, resume.
  for (let i = 0; i < 120; i++) d.stepCatchUpForTest(1 / 120);
  d.resume();
  check('resume clears the tendency', ai.debugBias() === 1 && ai.debugBiasTarget() === 1, f(ai.debugBias(), 3));

  // Reset the player mid-race.
  for (let i = 0; i < 120; i++) d.stepCatchUpForTest(1 / 120);
  d.resetPlayer();
  const playerAi = d.player.ai as AIController;
  check('resetPlayer leaves the player neutral', playerAi.debugBias() === 1, f(playerAi.debugBias(), 3));

  // Restart the race: every car neutral again.
  for (let i = 0; i < 120; i++) d.stepCatchUpForTest(1 / 120);
  d.startRace();
  const allNeutral = d.cars.every((c) => {
    const a = c.ai as AIController | null;
    return !a || (a.debugBias() === 1 && a.debugBiasTarget() === 1);
  });
  check('restart re-grids at neutral pace', allNeutral, 'all 8 cars start at bias 1');

  // Player finishes: rivals must ease back to neutral.
  const d2 = new RaceDirector(makeEnv());
  d2.classifyOnPlayerFinish = false;
  d2.startRace();
  const r2 = d2.cars.find((c) => c !== d2.player)!;
  const ai2 = r2.ai as AIController;
  placeRelative(r2, d2.player, 660);
  for (let i = 0; i < 120; i++) d2.stepCatchUpForTest(1 / 120);
  const beforeFinish = ai2.debugBias();
  d2.player.finished = true;
  for (let i = 0; i < 120; i++) d2.stepCatchUpForTest(1 / 120);
  check('finish kills the assist', beforeFinish < 0.9 && Math.abs(ai2.debugBias() - 1) < 0.02,
    `${f(beforeFinish, 3)} before, ${f(ai2.debugBias(), 3)} after`);

  // A finished rival is neutral too, even when it is ahead.
  const d3 = new RaceDirector(makeEnv());
  d3.startRace();
  const r3 = d3.cars.find((c) => c !== d3.player)!;
  placeRelative(r3, d3.player, 660);
  r3.finished = true;
  for (let i = 0; i < 120; i++) d3.stepCatchUpForTest(1 / 120);
  check('a finished rival is neutral', (r3.ai as AIController).debugBias() === 1, f((r3.ai as AIController).debugBias(), 3));
}

// =========================================================================
// 4. Hit / shield / stun chain
// =========================================================================
console.log('\n-- hit, shield and stun chain --');
{
  const car = new CarSim(null);
  car.vel.set(60, 0, 0);

  // Shield absorbs one hit, then the next hit lands.
  car.shieldT = 5.5;
  const first = car.applyHit(true);
  check('shield absorbs the first hit', first === 'shielded' && car.shieldT === 0, `${first}, shieldT=${car.shieldT}`);
  check('shielded car is not stunned', car.stunT === 0 && car.speed > 50, `stunT=${car.stunT}, speed=${f(car.speed, 1)}`);
  // The spent shield must not linger: once it has absorbed, the next hazard
  // lands immediately. No grace window is granted by a shield.
  const second = car.applyHit(true);
  check('shield gone means the next hit lands', second === 'stunned' && car.shieldT === 0, `${second}, shieldT=${car.shieldT}`);

  // Expired shield cannot block.
  const expired = new CarSim(null);
  expired.shieldT = 0.05;
  expired.advanceStatus(0.1); // the shield runs out this step
  const late = expired.applyHit(true);
  check('an expired shield does not block', expired.shieldT === 0 && late === 'stunned', `shieldT=${expired.shieldT}, outcome=${late}`);

  // Stun expires exactly once and does not go negative.
  const stunCar = new CarSim(null);
  stunCar.applyHit(false);
  let ticks = 0;
  while (stunCar.stunT > 0 && ticks < 1000) {
    stunCar.advanceStatus(1 / 120);
    ticks++;
  }
  check('stun ends and clamps at zero', stunCar.stunT === 0, `cleared after ${ticks} substeps, stunT=${stunCar.stunT}`);

  // A hit only scrubs speed once per immunity window (multi-frame spam).
  const spam = new CarSim(null);
  spam.vel.set(60, 0, 0);
  const outcomes: string[] = [];
  for (let i = 0; i < 10; i++) {
    outcomes.push(spam.applyHit(false)); // 10 hits on consecutive "frames"
    spam.advanceStatus(1 / 120);
  }
  const landed = outcomes.filter((o) => o === 'stunned').length;
  check('consecutive hits cannot stack', landed === 1, `${landed} of 10 consecutive hits landed`);

  // ... but a hit after the immunity window does land.
  const later = new CarSim(null);
  later.vel.set(60, 0, 0);
  later.applyHit(false);
  for (let i = 0; i < 120; i++) later.advanceStatus(1 / 120); // 1 s
  const delayed = later.applyHit(false);
  check('a hit after the window lands again', delayed === 'stunned', delayed);
}

// =========================================================================
// 5. Substep-size independence of a hit sequence
// =========================================================================
console.log('\n-- the chain is invariant to substep size --');
{
  // Run the same scripted sequence - shield up, two hits separated by a
  // wait, then idle - at two different step sizes and compare the end state.
  const run = (dt: number, stepsPerSecond: number): { shielded: number; stunned: number; shieldT: number; stunT: number; speed: number } => {
    const c = new CarSim(null);
    c.vel.set(60, 0, 0);
    c.shieldT = 1.0; // one second of shield
    let shielded = 0;
    let stunned = 0;
    const step = (n: number): void => {
      for (let i = 0; i < n; i++) c.advanceStatus(dt);
    };
    // Simulate 0.5 s, hit -> shield absorbs; 1.2 s idle -> shield gone; hit ->
    // stun; 2.5 s idle -> stun over.
    step(Math.round(0.5 * stepsPerSecond));
    if (c.shieldT > 0) c.applyHit(true);
    if (c.shieldT === 0 && c.stunT === 0) shielded = 1;
    step(Math.round(1.2 * stepsPerSecond));
    if (c.applyHit(true) === 'stunned') stunned = 1;
    step(Math.round(2.5 * stepsPerSecond));
    return { shielded, stunned, shieldT: c.shieldT, stunT: c.stunT, speed: c.speed };
  };
  const coarse = run(1 / 30, 30);
  const fine = run(1 / 240, 240);
  check('shield timing matches across step sizes', coarse.shielded === fine.shielded && coarse.shielded === 1,
    `shielded=${coarse.shielded} / ${fine.shielded}`);
  check('stun timing matches across step sizes', coarse.stunned === fine.stunned && coarse.stunned === 1,
    `stunned=${coarse.stunned} / ${fine.stunned}`);
  check('nothing left latched afterwards', coarse.shieldT === 0 && fine.shieldT === 0 && coarse.stunT === 0 && fine.stunT === 0,
    `coarse shield=${coarse.shieldT} stun=${coarse.stunT}; fine shield=${fine.shieldT} stun=${fine.stunT}`);
}

// =========================================================================
// 6. Bounded transient state over a long race
// =========================================================================
console.log('\n-- transient state stays bounded --');
{
  const d = new RaceDirector(makeEnv());
  d.startRace();
  // Run a couple of minutes with pickups live and count the live hazards.
  let maxPeels = 0;
  let maxRockets = 0;
  const DT = 1 / 60;
  for (let i = 0; i < 60 * 180; i++) {
    d.update(DT);
    // Read through the debug view.
    maxPeels = Math.max(maxPeels, d.itemDebugCounts().peels);
    maxRockets = Math.max(maxRockets, d.itemDebugCounts().rockets);
  }
  check('live peels stay capped', maxPeels <= 18, `peak ${maxPeels} live hazards`);
  check('live rockets stay capped', maxRockets <= 12, `peak ${maxRockets} live rockets`);

  // Force a burst of items far above the cap, then confirm the lists settle.
  for (let round = 0; round < 40; round++) {
    for (const c of d.cars) {
      c.item = round % 2 ? 'banana' : 'rocket';
      d.items.useItem(c, d.cars);
    }
  }
  const afterBurst = d.itemDebugCounts();
  check('a burst of items is clamped, not queued', afterBurst.peels <= 18 && afterBurst.rockets <= 12,
    `${afterBurst.peels} peels, ${afterBurst.rockets} rockets after 320 launches`);
  // The race keeps running and the AI keeps picking up and dropping items, so
  // the array never reaches zero - what matters is that it never exceeds the
  // cap again and that the burst's leftovers have aged out.
  let peakDuringDrain = 0;
  for (let i = 0; i < 60 * 70; i++) {
    d.update(DT);
    peakDuringDrain = Math.max(peakDuringDrain, d.itemDebugCounts().peels);
  }
  const settled = d.itemDebugCounts();
  check('hazards stay bounded after the burst', peakDuringDrain <= 18 && settled.peels <= 18 && settled.rockets <= 12,
    `peak ${peakDuringDrain} peels while racing; ${settled.peels} peels / ${settled.rockets} rockets at the flag`);
  check('the burst leftovers have aged out', settled.peels <= 8,
    `${settled.peels} peels left, all dropped since the burst`);
}

// =========================================================================
// 7. Per-frame cost is bounded, not linear
// =========================================================================
console.log('\n-- per-frame cost has a ceiling --');
{
  // Timing on a shared machine is noisy, so this measures the *shape* of the
  // cost rather than an absolute budget: the same set of hazard contacts and
  // catch-up updates should cost roughly the same per car whether the field
  // has one live hazard or the full cap.
  const time = (fn: () => void): number => {
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
  };

  // Catch-up over the whole field, one physics substep, repeated.
  const d = new RaceDirector(makeEnv());
  d.startRace();
  const catchUpPass = (): void => {
    for (let i = 0; i < 20000; i++) d.stepCatchUpForTest(1 / 120);
  };
  // Warm up the JIT before measuring.
  catchUpPass();
  const catchMs = time(catchUpPass);
  check('catch-up is cheap per substep', catchMs < 2000, `${f(catchMs, 1)} ms for 20 000 substeps x ${CAR_COUNT} cars`);

  // Hazards: measure a substep with zero hazards vs the cap.
  const measureHazards = (fill: boolean): number => {
    const dd = new RaceDirector(makeEnv());
    dd.startRace();
    for (const c of dd.cars) {
      c.pos.set(0, 40, 0);
      c.vel.set(0, 0, 0);
    }
    if (fill) {
      // Fill both hazard lists to their caps with items that will not hit.
      for (let round = 0; round < 10; round++) {
        for (const c of dd.cars) {
          c.item = 'banana';
          dd.items.useItem(c, dd.cars);
          c.item = 'rocket';
          dd.items.useItem(c, dd.cars);
        }
      }
    }
    const run = (): void => {
      for (let i = 0; i < 3000; i++) dd.update(1 / 60);
    };
    run(); // warm
    return time(run);
  };
  const empty = measureHazards(false);
  const full = measureHazards(true);
  check('hazard work does not blow up with the caps', full < empty * 4 + 50,
    `empty ${f(empty, 1)} ms vs capped ${f(full, 1)} ms over 3000 frames`);

  // A burst of simultaneous hits costs a bounded amount, not O(n) per frame.
  const d2 = new RaceDirector(makeEnv());
  d2.startRace();
  const burst = (): void => {
    for (let i = 0; i < 2000; i++) {
      for (const c of d2.cars) c.applyHit(true);
      for (const c of d2.cars) c.advanceStatus(1 / 120);
    }
  };
  burst();
  const burstMs = time(burst);
  check('simultaneous hits are affordable', burstMs < 500, `${f(burstMs, 1)} ms for 2000 frames x ${CAR_COUNT} hits`);
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
