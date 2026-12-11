import { describe, expect, it } from 'vitest';
import {
  SEEK_SECONDS,
  SEEK_SPEED,
  TEAR_SECONDS,
  createTape,
} from '../src/looks/lib/vhs-tape.js';

const STEP = 1 / 60;

// Steps a tape for `seconds` of frame time, advancing the page clock alongside it.
function run(tape, seconds, opts = {}) {
  let clock = opts.clock ?? 100;
  const steps = Math.round(seconds / STEP);
  for (let i = 0; i < steps; i++) {
    clock += STEP;
    tape.step({ dt: STEP, seconds: clock, ...opts });
  }
  return clock;
}

describe('a fresh tape', () => {
  it('starts with no tear, seek or noise, and seeds the counter from the page clock', () => {
    const tape = createTape();
    expect(tape.tear).toBe(0);
    expect(tape.seek).toBe(0);
    expect(tape.seekClock).toBe(0);
    expect(tape.seeking).toBe(false);
    expect(tape.speed).toBe(1);
    tape.step({ dt: STEP, seconds: 42.5 });
    expect(tape.tape).toBeCloseTo(42.5 + STEP, 12);
  });

  it('each createTape is independent, so a rebuilt look inherits nothing', () => {
    const first = createTape();
    first.beat(0.4);
    first.drop();
    run(first, 0.3);
    const second = createTape();
    expect(second.tear).toBe(0);
    expect(second.seek).toBe(0);
    expect(second.seekClock).toBe(0);
    expect(second.seeking).toBe(false);
    expect(second.way).toBe(1);
    second.step({ dt: STEP, seconds: 7 });
    expect(second.tape).toBeCloseTo(7 + STEP, 12);
  });
});

describe('the beat tear', () => {
  it('is strongest on the beat and is exactly zero after TEAR_SECONDS', () => {
    const tape = createTape();
    tape.step({ dt: STEP, seconds: 0 });
    tape.beat(0.5);
    expect(tape.tear).toBe(1);
    expect(tape.bandAt).toBe(0.5);
    // Halfway there it is visibly faded, rather than still near full strength.
    run(tape, TEAR_SECONDS / 2);
    expect(tape.tear).toBeLessThan(0.55);
    expect(tape.tear).toBeGreaterThan(0);
    run(tape, TEAR_SECONDS / 2);
    expect(tape.tear).toBe(0);
    // It stays gone until another beat.
    run(tape, 1);
    expect(tape.tear).toBe(0);
  });

  it('replaces the envelope on a close second beat instead of stacking', () => {
    const tape = createTape();
    tape.step({ dt: STEP, seconds: 0 });
    for (let i = 0; i < 40; i++) {
      // Beats a tenth of a second apart, far closer than the tear's life.
      tape.beat(0.2 + (i % 3) * 0.1);
      run(tape, 0.1);
    }
    // However dense the beats, strength never passes one beat's full strength ...
    expect(tape.tear).toBeLessThanOrEqual(1);
    // ... and after the last beat it still dies completely within TEAR_SECONDS.
    run(tape, TEAR_SECONDS);
    expect(tape.tear).toBe(0);
  });

  it('reaches zero in about 0.2s under every frame rate', () => {
    for (const dt of [1 / 240, 1 / 60, 1 / 30, 0.1]) {
      const tape = createTape();
      tape.beat(0.3);
      let t = 0;
      while (tape.tear > 0 && t < 1) {
        t += dt;
        tape.step({ dt, seconds: t });
      }
      expect(t).toBeLessThanOrEqual(TEAR_SECONDS + 1e-9);
      expect(tape.tear).toBe(0);
    }
  });
});

describe('a seek', () => {
  it('first winds on, and each drop alternates direction', () => {
    const tape = createTape();
    tape.step({ dt: STEP, seconds: 0 });
    tape.drop();
    expect(tape.way).toBe(1);
    expect(tape.forward).toBe(true);
    expect(tape.seekClock).toBe(0);
    tape.drop();
    expect(tape.way).toBe(-1);
    expect(tape.forward).toBe(false);
    tape.drop();
    expect(tape.way).toBe(1);
  });

  it('starts from zero even when retriggered mid-seek, with direction alternating', () => {
    const tape = createTape();
    tape.step({ dt: STEP, seconds: 0 });
    tape.drop();
    run(tape, 0.5);
    const clockThen = tape.seekClock;
    const tapeThen = tape.tape;
    expect(clockThen).toBeGreaterThan(0.4);
    tape.drop();
    expect(tape.seekClock).toBe(0);
    expect(tape.way).toBe(-1);
    expect(tape.seek).toBe(0);
    // The counter carries on from where it was; the restart does not jump it.
    tape.step({ dt: STEP, seconds: 200 });
    expect(Math.abs(tape.tape - (tapeThen - STEP * SEEK_SPEED))).toBeLessThan(1e-9);
  });

  it('runs for the fixed seek time, then returns to play with the noise fully gone', () => {
    const tape = createTape();
    let clock = run(tape, 0.2);
    const start = tape.tape;
    tape.drop();
    // Noise rises once the seek is under way.
    run(tape, 0.2, { clock });
    expect(tape.seeking).toBe(true);
    expect(tape.seek).toBeGreaterThan(0.5);
    // Step the rest of the seek, including the frame on which it ends.
    run(tape, SEEK_SECONDS - 0.2, { clock: clock + 0.2 });
    expect(tape.seeking).toBe(false);
    expect(tape.seek).toBe(0);
    expect(tape.seekClock).toBe(0);
    expect(tape.speed).toBe(1);
    // The whole fixed seek length advanced the counter at seek speed.
    expect(tape.tape - start).toBeCloseTo(SEEK_SECONDS * SEEK_SPEED, 6);
  });

  it('ends exactly on its fixed time even if a frame overshoots', () => {
    const tape = createTape();
    tape.step({ dt: 0, seconds: 0 });
    tape.drop();
    // A single long frame straddling the end must not leave the seek running.
    tape.step({ dt: SEEK_SECONDS + 0.4, seconds: SEEK_SECONDS + 0.4 });
    expect(tape.seeking).toBe(false);
    expect(tape.seek).toBe(0);
    expect(tape.seekClock).toBe(0);
    // The counter began at zero, so only SEEK_SECONDS wound at seek speed; the remainder
    // of the frame played normally.
    expect(tape.tape).toBeCloseTo(SEEK_SECONDS * SEEK_SPEED + 0.4, 6);
  });

  it('rewinds the counter at speed without ever going negative or jumping', () => {
    // A short tape, so a full rewind reaches the clamp.
    const tape = createTape({ seekSeconds: 1 });
    let clock = 100;
    tape.step({ dt: 0, seconds: clock });
    tape.tape = 0.5;
    tape.drop();
    tape.drop(); // second drop: rewind
    expect(tape.way).toBe(-1);
    let previous = tape.tape;
    for (let i = 0; i < 50; i++) {
      clock += STEP;
      tape.step({ dt: STEP, seconds: clock });
      expect(tape.tape).toBeGreaterThanOrEqual(0);
      // While rewinding the counter moves only by the fixed per-frame step.
      if (tape.seeking) {
        expect(previous - tape.tape).toBeLessThanOrEqual(STEP * SEEK_SPEED + 1e-12);
      }
      previous = tape.tape;
    }
    expect(tape.tape).toBe(0);
    // Repeated rewinds from zero stay at zero rather than wrapping.
    tape.drop();
    tape.drop();
    run(tape, 1, { clock });
    expect(tape.tape).toBe(0);
  });

  it('counts only forward while playing and by the seek multiple while seeking', () => {
    const tape = createTape();
    let clock = 50;
    tape.step({ dt: 0, seconds: clock });
    const start = tape.tape;
    clock += 1;
    run(tape, 1, { clock });
    expect(tape.tape - start).toBeCloseTo(1, 9);

    tape.drop();
    const seekStart = tape.tape;
    run(tape, 0.1);
    expect(tape.speed).toBe(SEEK_SPEED);
    expect(tape.tape - seekStart).toBeCloseTo(0.1 * SEEK_SPEED, 9);
  });

  it('shows no noise bars while the picture is frozen, but keeps the seek and lettering', () => {
    const tape = createTape();
    tape.step({ dt: 0, seconds: 0 });
    tape.drop();
    run(tape, 0.5, { still: true });
    expect(tape.seeking).toBe(true);
    expect(tape.seek).toBe(0);
    expect(tape.seekClock).toBeCloseTo(0.5, 9);
    // Unfreezing lets the bars return without restarting the seek.
    tape.step({ dt: 0.1, seconds: 0.6 });
    expect(tape.seek).toBeGreaterThan(0);
    expect(tape.seekClock).toBeCloseTo(0.6, 9);
  });

  it('takes a drop while frozen and still winds the counter', () => {
    const tape = createTape();
    tape.step({ dt: 0, seconds: 3 });
    tape.drop();
    const start = tape.tape;
    tape.step({ dt: 0.25, seconds: 3.25, still: true });
    expect(tape.seek).toBe(0);
    expect(tape.tape - start).toBeCloseTo(0.25 * SEEK_SPEED, 9);
  });
});

describe('repeated use', () => {
  it('settles back to a clean resting state after dense beats and seeks', () => {
    const tape = createTape();
    let clock = 0;
    for (let round = 0; round < 8; round++) {
      for (let i = 0; i < 5; i++) {
        clock += STEP;
        tape.beat(0.3);
        tape.drop();
        tape.step({ dt: STEP, seconds: clock });
      }
      clock += 2;
      run(tape, 2, { clock });
    }
    expect(tape.tear).toBe(0);
    expect(tape.seek).toBe(0);
    expect(tape.seekClock).toBe(0);
    expect(tape.seeking).toBe(false);
  });

  it('holds a constant set of fields, so nothing accumulates over a long run', () => {
    const tape = createTape();
    tape.step({ dt: 0, seconds: 0 });
    const fields = Object.keys(tape).sort();
    let clock = 0;
    for (let i = 0; i < 6000; i++) {
      clock += STEP;
      if (i % 17 === 0) tape.beat(0.4);
      if (i % 23 === 0) tape.drop();
      tape.step({ dt: STEP, seconds: clock });
    }
    expect(Object.keys(tape).sort()).toEqual(fields);
    expect(tape.tape).toBeGreaterThan(0);
    expect(Number.isFinite(tape.tape)).toBe(true);
  });
});
