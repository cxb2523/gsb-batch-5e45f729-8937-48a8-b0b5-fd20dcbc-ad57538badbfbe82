// Shared easing curves. Every visible tween uses one of these, so the film has one consistent feel.
import {Easing} from 'remotion';
export const EASE = {
  io: Easing.bezier(0.65, 0, 0.35, 1),      // in-out: glides and reframes
  dec: Easing.bezier(0.05, 0.7, 0.1, 1),    // decelerate: pop-ins, landings
  acc: Easing.bezier(0.3, 0, 0.8, 0.15),    // accelerate: exits, push-throughs
  expo: Easing.bezier(0.87, 0, 0.13, 1),    // whips
  back: Easing.bezier(0.34, 1.56, 0.64, 1), // small overshoot pops
  smooth: Easing.bezier(0.45, 0, 0.55, 1),  // slow drifts
};

// Progress 0..1 of time t inside a window [start, end] (frames), and plain linear interpolation.
export const prog = (t: number, w: [number, number]) => Math.min(1, Math.max(0, (t - w[0]) / (w[1] - w[0])));
export const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
