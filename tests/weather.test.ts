/*
 * Tests for the pure weather transition state machine and building exclusion.
 */
import { describe, it, expect } from 'vitest';
import {
  createWeatherState, dampFactor, updateWeatherState, isInsideRect, pickOutsidePoint,
  WEATHER_RISE_LAMBDA, WEATHER_FALL_LAMBDA,
} from '../src/render/weather';

const STEP = 1 / 30;

function run(w: ReturnType<typeof createWeatherState>, secs: number, opts: Parameters<typeof updateWeatherState>[2]) {
  let t = 0;
  while (t < secs) {
    updateWeatherState(w, STEP, opts);
    t += STEP;
  }
}

describe('weather blending', () => {
  it('ramps a forced rain storm up smoothly instead of snapping to 1', () => {
    const w = createWeatherState();
    const opts = { override: 'rain' as const, scenario: null, month: 6, rng: () => 0.5 };
    updateWeatherState(w, STEP, opts);
    expect(w.rain).toBeGreaterThan(0);
    expect(w.rain).toBeLessThan(0.2); // one frame cannot jump to full density
    run(w, 3, opts);
    expect(w.rain).toBeGreaterThan(0.95);
    expect(w.snow).toBe(0);
  });

  it('fades the old weather out completely within a 5 s sunny dwell', () => {
    const w = createWeatherState();
    const rain = { override: 'rain' as const, scenario: null, month: 6, rng: () => 0.5 };
    run(w, 4, rain);
    expect(w.rain).toBeGreaterThan(0.9);
    const clear = { override: 'clear' as const, scenario: null, month: 6, rng: () => 0.5 };
    run(w, 5, clear);
    expect(w.rain).toBe(0); // snapped to zero, no infinite trickle
    expect(w.snow).toBe(0);
  });

  it('cross-fades rain into snow: both factors stay bounded and the new storm fills', () => {
    const w = createWeatherState();
    run(w, 4, { override: 'rain', scenario: null, month: 6, rng: () => 0.5 });
    run(w, 5, { override: 'snow', scenario: null, month: 6, rng: () => 0.5 });
    expect(w.snow).toBeGreaterThan(0.9);
    expect(w.rain).toBe(0);
    expect(Math.max(w.rain, w.snow)).toBeLessThanOrEqual(1);
  });

  it('uses the town scenario weather when no player override is set', () => {
    const w = createWeatherState();
    run(w, 6, { override: null, scenario: 'snow', month: 6, rng: () => 0.1 });
    expect(w.snow).toBeGreaterThan(0.95);
    expect(w.rain).toBe(0);
  });

  it('dampFactor is frame-rate independent and snaps residuals', () => {
    expect(dampFactor(0, 1, WEATHER_RISE_LAMBDA, 1 / 60)).toBeGreaterThan(0.027);
    expect(dampFactor(0, 1, WEATHER_RISE_LAMBDA, 1 / 30)).toBeGreaterThan(dampFactor(0, 1, WEATHER_RISE_LAMBDA, 1 / 60));
    expect(dampFactor(0.999, 1, WEATHER_FALL_LAMBDA, 0.016)).toBe(1); // within snap eps
  });

  it('seasonal cycle picks winter snow or clear and advances its timer', () => {
    const w = createWeatherState();
    w.next = 0.01;
    // calendar().month is 0-indexed: 11 = December (winter rule month===11 || month<=1)
    let n = 0;
    const rng = () => (n++ === 0 ? 0.1 : 0.5); // winter + r<0.55 -> snow
    const target = updateWeatherState(w, STEP, { override: null, scenario: null, month: 11, rng });
    expect(target).toBe('snow');
    expect(w.target).toBe('snow');
    expect(w.next).toBeGreaterThan(40);
  });
});

describe('building exclusion', () => {
  const b = { x: 8, z: 6, w: 28, h: 22 };

  it('flags the footprint and the safety margin', () => {
    expect(isInsideRect(22, 17, b)).toBe(true);
    expect(isInsideRect(7.5, 17, b, 0.8)).toBe(true); // within margin
    expect(isInsideRect(6, 17, b, 0.8)).toBe(false);
    expect(isInsideRect(50, 50, b)).toBe(false);
  });

  it('pickOutsidePoint never returns a point inside the building', () => {
    for (let i = 0; i < 200; i++) {
      const p = pickOutsidePoint({ x: 22, z: 18 }, 64, 54, b, 0.8, 8, () => Math.random());
      expect(p).not.toBeNull();
      if (p) expect(isInsideRect(p.x, p.z, b, 0.8)).toBe(false);
    }
  });

  it('returns null when every random draw lands inside (deterministic rng)', () => {
    // rng always 0.5 -> center of the box is the camera target (22,18), inside.
    const p = pickOutsidePoint({ x: 22, z: 18 }, 0.1, 0.1, b, 0.8, 5, () => 0.5);
    expect(p).toBeNull();
  });
});
