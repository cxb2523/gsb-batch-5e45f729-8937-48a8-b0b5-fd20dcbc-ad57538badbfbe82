/*
 * Budget / lifecycle invariants for the particle system.
 * The particle module bakes a radial sprite onto a canvas at pool construction;
 * tests run under the node environment, so stub just enough of the 2D canvas API.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as THREE from 'three';

beforeAll(() => {
  const grad = { addColorStop() {} };
  const ctx = {
    createRadialGradient: () => grad,
    createLinearGradient: () => grad,
    fillRect() {},
    fillStyle: '',
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => ctx }),
  };
});

import { Particles, RETIRE_TIME } from '../src/render/particles';
import { createWeatherState, updateWeatherState, pickOutsidePoint } from '../src/render/weather';

const STEP = 1 / 30;

function makeParticles(budget: number) {
  return new Particles(new THREE.Scene(), budget);
}

/** Drive precipitation the same way View.updateWeather does (budget-scaled rate). */
function driveWeather(
  p: Particles,
  w: ReturnType<typeof createWeatherState>,
  secs: number,
  opts: { override: 'clear' | 'rain' | 'snow' | null; month?: number; qualityScale?: number; rng?: () => number },
) {
  const qs = opts.qualityScale ?? 1;
  let t = 0;
  while (t < secs) {
    updateWeatherState(w, STEP, { override: opts.override, scenario: null, month: opts.month ?? 6, rng: opts.rng ?? Math.random });
    const spawn = (kind: 'rain' | 'snow', rate: number, intensity: number) => {
      let n = rate * intensity * qs * STEP;
      while (n > 0) {
        if (n < 1 && Math.random() > n) break;
        n -= 1;
        const pt = pickOutsidePoint({ x: 22, z: 18 }, 64, 54, { x: 8, z: 6, w: 28, h: 22 }, 0.8);
        if (!pt) continue;
        const vel = kind === 'rain' ? new THREE.Vector3(0.6, -10, 0.2) : new THREE.Vector3(0, -0.6, 0);
        p.spawnWeather(kind, new THREE.Vector3(pt.x, kind === 'rain' ? 8 : 5, pt.z), vel);
      }
    };
    spawn('rain', 700, w.rain);
    spawn('snow', 260, w.snow);
    // scenery keep running exactly like the frame loop
    p.emit('stack:1', 'smoke', new THREE.Vector3(40, 12, 10), 5, STEP, 0.4);
    p.emit('fountain', 'water', new THREE.Vector3(13.5, 1.55, 30.5), 30, STEP);
    p.update(STEP);
    t += STEP;
  }
}

describe('particle budget ledger', () => {
  it('bounds a long rain storm at the current budget and role caps', () => {
    const p = makeParticles(600);
    const w = createWeatherState();
    driveWeather(p, w, 12, { override: 'rain' });
    const s = p.stats();
    expect(s.active).toBeLessThanOrEqual(600);
    expect(s.live).toBeLessThanOrEqual(4000);
    expect(s.weather).toBeLessThanOrEqual(s.weatherCap);
    expect(s.scenery).toBeLessThanOrEqual(s.sceneryCap);
    // the storm is visibly running, not starved by the cap
    expect(s.weather).toBeGreaterThan(80);
    // fountain + chimney scenery keep emitting alongside the storm
    expect(s.scenery).toBeGreaterThan(5);
  });

  it('reconciles a downgrade immediately onto the new budget, fading without popping', () => {
    const p = makeParticles(4000);
    // Flood the weather role well past the low budget (faster than the real
    // emission rates, but the ledger is rate-independent).
    for (let tick = 0; tick < 120; tick++) {
      let n = 200; // saturate the weather share quickly
      while (n-- > 0) p.spawnWeather('rain', new THREE.Vector3(22 + (Math.random() - 0.5) * 20, 8, 18 + (Math.random() - 0.5) * 16), new THREE.Vector3(0.6, -9, 0.2));
      p.update(STEP);
    }
    const storm = p.stats();
    expect(storm.active).toBeGreaterThan(1500);

    p.setBudget(600);
    const immediately = p.stats();
    // budget-counted population fits the new preset in the same call
    expect(immediately.active).toBeLessThanOrEqual(600);
    expect(immediately.withinBudget).toBe(true);
    // excess sprites are not deleted at full size: they are retiring/fading
    expect(immediately.retiring).toBeGreaterThan(0);
    expect(immediately.live).toBeGreaterThan(immediately.active);

    // one frame later the fade is still visible (no abrupt removal)
    p.update(STEP);
    expect(p.stats().retiring).toBeGreaterThan(0);

    // after the fade window + continued low-quality emission, slots converge
    const w = createWeatherState();
    driveWeather(p, w, 1.5, { override: 'rain' });
    expect(p.live).toBeLessThanOrEqual(620);
    expect(p.stats().active).toBeLessThanOrEqual(600);
  });

  it('refills into a larger budget after an upgrade', () => {
    const p = makeParticles(600);
    const w = createWeatherState();
    driveWeather(p, w, 5, { override: 'rain' });
    const low = p.stats().weather;
    expect(low).toBeGreaterThan(80);

    p.setBudget(4000);
    driveWeather(p, w, 8, { override: 'rain', qualityScale: 1.6 });
    const high = p.stats();
    expect(high.weather).toBeGreaterThan(low * 1.5);
    expect(high.active).toBeLessThanOrEqual(4000);
    expect(high.weather).toBeLessThanOrEqual(high.weatherCap);
  });

  it('never exceeds the max pool cap under 40 rapid quality/weather switches', () => {
    const p = makeParticles(2500);
    const w = createWeatherState();
    const budgets = [600, 4000, 1500, 600, 2500, 4000, 1500];
    const weathers = ['rain', 'snow', 'clear', 'rain'] as const;
    for (let i = 0; i < 40; i++) {
      const b = budgets[i % budgets.length];
      const mode = weathers[i % weathers.length];
      p.setBudget(b);
      updateWeatherState(w, STEP * 8, { override: mode === 'clear' ? 'clear' : mode, scenario: null, month: 6 });
      // burst of mixed emission every switch
      p.spawnWeather('rain', new THREE.Vector3(22, 8, 18), new THREE.Vector3(0.6, -9, 0.2));
      p.spawnWeather('snow', new THREE.Vector3(22, 5, 18), new THREE.Vector3(0, -0.6, 0));
      p.emit('stack:9', 'smoke', new THREE.Vector3(40, 12, 10), 12, STEP, 0.4);
      p.sparkleBurst(new THREE.Vector3(22, 1, 18), 12);
      p.update(STEP);
      const s = p.stats();
      expect(s.active).toBeLessThanOrEqual(b);
      expect(s.live).toBeLessThanOrEqual(4000);
    }
    driveWeather(p, w, 3, { override: 'rain' });
    const end = p.stats();
    expect(end.active).toBeLessThanOrEqual(end.budget);
    expect(end.live).toBeLessThanOrEqual(4000);
  });

  it('protects celebration sprites and coins from budget reconciliation', () => {
    const p = makeParticles(2500);
    const w = createWeatherState();
    driveWeather(p, w, 4, { override: 'rain' });
    expect(p.ambient).toBeGreaterThan(50);

    p.celebrate(new THREE.Vector3(22, 0, 17), 7);
    const bursts0 = p.bursts;
    const solids0 = p.solids;
    expect(bursts0).toBeGreaterThan(30); // 30 sparkles + 6 hearts
    expect(solids0).toBeGreaterThan(90); // 90 confetti + 7 coins

    // a harsh downgrade + weather switch must not clear the celebration
    p.setBudget(600);
    expect(p.bursts).toBe(bursts0);
    expect(p.solids).toBe(solids0);
    p.update(STEP);
    expect(p.bursts).toBe(bursts0);
    expect(p.solids).toBe(solids0);

    // let everything age out naturally (weather is stopped)
    for (let i = 0; i < 420; i++) p.update(STEP);
    expect(p.ambient).toBe(0);
    expect(p.bursts).toBe(0);
    expect(p.solids).toBe(0);
  });

  it('still spawns one-off bursts when the ambient system saturates a low budget', () => {
    const p = makeParticles(600);
    const w = createWeatherState();
    driveWeather(p, w, 5, { override: 'rain' });
    expect(p.stats().weather).toBeGreaterThan(p.stats().weatherCap * 0.8);
    const before = p.bursts;
    p.sparkleBurst(new THREE.Vector3(1, 1, 1), 40, new THREE.Color('#ffd447'));
    expect(p.bursts).toBe(before + 40);
    p.coinPop(new THREE.Vector3(0, 0, 0), 6);
    expect(p.solids).toBeGreaterThanOrEqual(6);
  });

  it('reserves scenery slots so a full storm cannot starve the fountain/chimneys', () => {
    const p = makeParticles(600);
    // fill the weather share directly
    for (let i = 0; i < 1000; i++) {
      p.spawnWeather('rain', new THREE.Vector3(22, 8, 18), new THREE.Vector3(0, -9, 0));
    }
    expect(p.stats().weather).toBe(p.weatherBudget);
    // scenery keeps its own dedicated headroom
    let spawned = 0;
    for (let i = 0; i < 400; i++) if (p.spawnScenery('smoke', new THREE.Vector3(40, 12, 10), new THREE.Vector3(0, 0.5, 0))) spawned++;
    expect(spawned).toBe(p.stats().sceneryCap);
    expect(p.stats().scenery).toBe(p.stats().sceneryCap);
    expect(p.stats().active).toBeLessThanOrEqual(600);
  });

  it('bounds the emission accumulator map and supports reset', () => {
    const p = makeParticles(1500);
    for (let i = 0; i < 3000; i++) p.emit(`c:bubble:${i % 80},${(i * 7) % 80}`, 'soap', new THREE.Vector3(i % 40, 1, (i * 3) % 40), 0, STEP);
    expect((p as unknown as { acc: Map<string, number> }).acc.size).toBeLessThanOrEqual(1024);
    p.resetEmitters();
    expect((p as unknown as { acc: Map<string, number> }).acc.size).toBe(0);
  });

  it('mirrors acceptance A1: ten rain/clear cycles with 5 s dwells stay inside budget and converge', () => {
    const p = makeParticles(2500);
    const w = createWeatherState();
    for (let cycle = 0; cycle < 10; cycle++) {
      driveWeather(p, w, 5, { override: cycle % 2 === 0 ? 'rain' : 'clear' });
      const s = p.stats();
      expect(s.active).toBeLessThanOrEqual(2500);
      // within the 5 s dwell the weather blend has fully settled
      if (cycle % 2 === 1) {
        expect(w.rain).toBe(0);
        expect(s.weather).toBeLessThan(30); // only the slow scenery remains
      } else {
        expect(w.rain).toBeGreaterThan(0.95);
      }
    }
  });
});

describe('retirement fade timing', () => {
  it('uses the documented short fade window', () => {
    expect(RETIRE_TIME).toBeGreaterThan(0.15);
    expect(RETIRE_TIME).toBeLessThan(0.6);
  });
});
