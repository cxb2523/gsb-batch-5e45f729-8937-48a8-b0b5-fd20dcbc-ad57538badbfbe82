/*
 * The contents of this file are subject to the Common Public Attribution License
 * Version 1.0 (the "License"); you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 * https://github.com/WebWalker3D/Quackwell-General/blob/main/LICENSE. The License is
 * based on the Mozilla Public License Version 1.1 but Sections 14 and 15 have been
 * added to cover use of software over a computer network and provide for limited
 * attribution for the Original Developer. In addition, Exhibit A has been modified
 * to be consistent with Exhibit B.
 *
 * Software distributed under the License is distributed on an "AS IS" basis,
 * WITHOUT WARRANTY OF ANY KIND, either express or implied. See the License for the
 * specific language governing rights and limitations under the License.
 *
 * The Original Code is Quackwell General.
 * The Initial Developer of the Original Code is Blaine Bouvier. All portions of the
 * code written by Blaine Bouvier are Copyright (c) 2026. All Rights Reserved.
 */

/**
 * Pure weather transition state. Kept free of Three.js / DOM so the switching
 * semantics (smooth cross-fades, finite convergence, auto seasonal cycle and
 * the building exclusion rule) can be unit tested headlessly.
 */

export type WeatherKind = 'clear' | 'rain' | 'snow';

export interface WeatherState {
  /** 0..1 current rain intensity (drives emission and sky overcast). */
  rain: number;
  /** 0..1 current snow intensity. */
  snow: number;
  /** Seasonal target picked by the auto cycle (ignored while an override/scenario forces weather). */
  target: WeatherKind;
  /** Seconds until the seasonal cycle picks a new target. */
  next: number;
}

export function createWeatherState(): WeatherState {
  return { rain: 0, snow: 0, target: 'clear', next: 40 };
}

/**
 * Frame-rate independent exponential approach to `goal`.
 * `lambda` is the damping rate (1/s): larger = faster convergence.
 * Residuals within this distance are snapped to the goal so an old weather
 * system reaches an exact zero (and stops emitting) within a few seconds
 * instead of trailing a sub-threshold trickle for tens of seconds.
 */
const SNAP_EPS = 0.015;
export function dampFactor(current: number, goal: number, lambda: number, dt: number): number {
  const next = current + (goal - current) * (1 - Math.exp(-lambda * Math.max(0, dt)));
  if (Math.abs(next - goal) < SNAP_EPS) return goal;
  return next;
}

/** How quickly incoming weather ramps up (a fresh storm fills within ~2 s). */
export const WEATHER_RISE_LAMBDA = 1.8;
/** How quickly outgoing weather fades out (exact zero well inside a 3-5 s dwell). */
export const WEATHER_FALL_LAMBDA = 1.7;
/** Spawn exclusion margin beyond the building rect, covering streak drift. */
export const PRECIP_SPAWN_MARGIN = 1.2;

export interface WeatherUpdateOptions {
  /** Player/URL forced weather, or null for the seasonal cycle. */
  override: WeatherKind | null;
  /** Town forcing (e.g. Frostmere is endless snow); takes precedence over the cycle. */
  scenario: WeatherKind | null;
  /** Current in-game month (1..12) used by the seasonal cycle. */
  month: number;
  /** Random source injectable for deterministic tests. */
  rng?: () => number;
}

/**
 * Advance the weather blend. Returns the effective target for this frame.
 *
 * Every switch is a smooth exponential blend for BOTH directions (there is
 * no instant snap of the incoming intensity), so switching never pops the
 * spawn density or the sky/overcast look. The outgoing system keeps emitting
 * only while its blend factor is meaningful; its already-spawned particles
 * age out on their own short lifetimes.
 */
export function updateWeatherState(w: WeatherState, dt: number, opts: WeatherUpdateOptions): WeatherKind {
  const rng = opts.rng ?? Math.random;
  w.next -= dt;
  if (w.next <= 0) {
    const winter = opts.month === 11 || opts.month <= 1;
    const r = rng();
    w.target = winter ? (r < 0.55 ? 'snow' : 'clear') : r < 0.3 ? 'rain' : 'clear';
    w.next = 50 + rng() * 70;
  }
  const target: WeatherKind = opts.override ?? opts.scenario ?? w.target;
  w.rain = dampFactor(w.rain, target === 'rain' ? 1 : 0, target === 'rain' ? WEATHER_RISE_LAMBDA : WEATHER_FALL_LAMBDA, dt);
  w.snow = dampFactor(w.snow, target === 'snow' ? 1 : 0, target === 'snow' ? WEATHER_RISE_LAMBDA : WEATHER_FALL_LAMBDA, dt);
  return target;
}

export interface RectLike { x: number; z: number; w: number; h: number }

/**
 * True when a world point lies inside (or within `margin` of) a rect.
 * Precipitation spawns are rejected here so rain and snow only fall outdoors;
 * the margin also covers the small horizontal drift of streaks/flakes.
 */
export function isInsideRect(x: number, z: number, r: RectLike, margin = 0): boolean {
  return x > r.x - margin && x < r.x + r.w + margin && z > r.z - margin && z < r.z + r.h + margin;
}

/** Re-roll a precipitation spawn point until it is outside the building footprint. */
export function pickOutsidePoint(
  center: { x: number; z: number },
  spreadX: number,
  spreadZ: number,
  building: RectLike,
  margin = 0.8,
  tries = 8,
  rng: () => number = Math.random,
): { x: number; z: number } | null {
  for (let i = 0; i < tries; i++) {
    const x = center.x + (rng() - 0.5) * spreadX;
    const z = center.z + (rng() - 0.5) * spreadZ;
    if (!isInsideRect(x, z, building, margin)) return { x, z };
  }
  return null;
}
