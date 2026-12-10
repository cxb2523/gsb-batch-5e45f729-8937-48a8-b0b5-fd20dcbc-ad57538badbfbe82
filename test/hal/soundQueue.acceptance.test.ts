/**
 * Acceptance scenarios A1–A5 from the task contract against the *real* DRIVER1.BIN (the copyrighted game
 * data is never in the repository; set MM_DATA_DIR or place MicroMac/ next to the repo). Without the file
 * this whole file skips, exactly like test/hal/soundOutput.test.ts and test/engine/sound.test.ts. The
 * always-running queue mechanics are covered by ./soundQueue.test.ts with a synthetic driver image.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SoundOutput } from '../../src/hal/audio/SoundOutput';
import { FakeContext, peakOf, concatBuffers, SR, CHUNK_SECONDS } from './soundQueueHarness';

const DATA = process.env['MM_DATA_DIR'] ?? join(process.cwd(), 'MicroMac');
const FILE = join(DATA, 'DRIVER1.BIN');
const have = existsSync(FILE);

function bootReal(): { out: SoundOutput; ctx: FakeContext; image: Uint8Array } {
  const ctx = new FakeContext();
  vi.stubGlobal('AudioContext', function (this: unknown) { return ctx; });
  const image = new Uint8Array(readFileSync(FILE));
  const out = new SoundOutput(image);
  out.start();
  return { out, ctx, image };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe.skipIf(!have)('SoundOutput acceptance against DRIVER1.BIN', () => {
  it('A1: pause freezes the queue and resume continues with audible, non-repeated output', () => {
    const { out, ctx } = bootReal();
    out.setSong(1);
    out.pump();
    const initial = ctx.scheduled.length;
    expect(initial).toBeGreaterThan(2);
    const queued = ctx.scheduled.reduce((n, s) => n + s.buffer.length, 0) / SR;
    expect(queued).toBeGreaterThan(0.1);
    expect(queued).toBeLessThan(0.5);

    const ledgerAtPause = out.queuedChunks;
    out.pause();
    for (let i = 0; i < 5; i++) { ctx.currentTime += 0.2; out.pump(); }
    expect(ctx.scheduled.length).toBe(initial);
    expect(out.queuedChunks).toBe(ledgerAtPause);

    out.resume();
    for (let i = 0; i < 60; i++) { ctx.currentTime += 0.05; out.pump(); }
    expect(ctx.scheduled.length).toBeGreaterThan(initial);
    expect(Math.max(...ctx.scheduled.slice(-6).map(s => peakOf(s.buffer)))).toBeGreaterThan(0.02);

    // Deterministic continuity: the paused instance's ordered chunks equal a fresh uninterrupted render of
    // the same number of chunks (pause consumes no samples and resets no synthesis state).
    const total = ctx.scheduled.length;
    const ref = new FakeContext();
    vi.stubGlobal('AudioContext', function (this: unknown) { return ref; });
    const control = new SoundOutput(new Uint8Array(readFileSync(FILE)));
    control.start();
    control.setSong(1);
    while (ref.scheduled.length < total) { ref.currentTime += 0.05; control.pump(); }
    expect(ref.scheduled.length).toBe(total);
    for (let k = 0; k < total; k++) {
      const a = ctx.scheduled[k]!.buffer.data;
      const b = ref.scheduled[k]!.buffer.data;
      expect(a.length).toBe(b.length);
      let diff = 0;
      for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
      expect(diff).toBe(0);
    }
  });

  it('A2: a song switch cancels the old queue and the new song starts audibly from its first track', () => {
    const { out, ctx } = bootReal();
    out.setSong(1);                                        // title song
    for (let i = 0; i < 24; i++) { ctx.advance(CHUNK_SECONDS); out.pump(); }
    expect(Math.max(...ctx.scheduled.slice(-8).map(s => peakOf(s.buffer)))).toBeGreaterThan(0.02);

    const oldSources = new Set(ctx.scheduled.map(s => s.source));
    out.setSong(2);                                        // character-select song
    expect(out.songPlaying(2)).toBe(true);                 // the boundary applies the switch at once
    expect(out.queuedChunks).toBe(0);
    expect([...oldSources].filter(s => s.state === 'stopped').length).toBeGreaterThan(0);

    const firstNew = ctx.scheduled.length;
    for (let i = 0; i < 30; i++) { ctx.advance(CHUNK_SECONDS); out.pump(); }
    const fresh = ctx.scheduled.slice(firstNew);
    expect(fresh.length).toBeGreaterThan(4);
    expect(Math.max(...fresh.slice(-8).map(s => peakOf(s.buffer)))).toBeGreaterThan(0.02);
    expect(fresh.every(s => !oldSources.has(s.source))).toBe(true);
    // The new song is real polyphonic music: its rendered window has broad energy, not a flat zero.
    const data = concatBuffers(fresh.slice(-8));
    let energy = 0; for (const v of data) energy += v * v;
    expect(energy / data.length).toBeGreaterThan(1e-5);
  });

  it('A3: 20 pause/resume and rapid switches keep chunk count and live sources bounded', () => {
    const { out, ctx } = bootReal();
    out.setSong(1);
    out.pump();
    let maxLedger = 0, maxLive = 0;
    for (let round = 0; round < 20; round++) {
      out.pause();
      for (let i = 0; i < 3; i++) { ctx.currentTime += 0.1; out.pump(); }
      out.resume();
      ctx.advance(CHUNK_SECONDS); out.pump();
      out.setSong([1, 2, 3, 5, 6, 8][round % 6]!);
      out.pump();
      ctx.advance(CHUNK_SECONDS); out.pump();
      maxLedger = Math.max(maxLedger, out.queuedChunks);
      maxLive = Math.max(maxLive, ctx.live.size);
    }
    expect(maxLedger).toBeLessThanOrEqual(8);
    expect(maxLive).toBeLessThanOrEqual(10);
    expect(out.queuedChunks).toBeLessThanOrEqual(8);
    expect(ctx.live.size).toBeLessThanOrEqual(10);
  });

  it('A4: queued but unplayed duration stays in the 0.1..0.5 s budget', () => {
    const { out, ctx } = bootReal();
    out.setSong(1);
    out.pump();
    for (let i = 0; i < 120; i++) {
      ctx.advance(CHUNK_SECONDS);
      out.pump();
      if (i >= 4) {
        expect(out.queuedSeconds).toBeGreaterThan(0.09);
        expect(out.queuedSeconds).toBeLessThan(0.51);
      }
    }
  });

  it('A5: sixty seconds with periodic switches never goes persistently silent', () => {
    const { out, ctx } = bootReal();
    const songs = [1, 2, 3, 5, 6, 8];
    out.setSong(1);
    out.pump();
    const peaks: number[] = [];
    let sw = 0;
    for (let i = 0; i < 1200; i++) {
      ctx.advance(0.05);
      out.pump();
      if (i % 100 === 99) out.setSong(songs[sw++ % songs.length]!);
      if (i >= 1180) peaks.push(peakOf(ctx.scheduled[ctx.scheduled.length - 1]!.buffer));
    }
    expect(Math.max(...peaks)).toBeGreaterThan(0.02);
    expect(peaks.filter(p => p > 0.01).length).toBeGreaterThanOrEqual(16);
    expect(out.queuedSeconds).toBeLessThan(0.51);
    expect(ctx.live.size).toBeLessThanOrEqual(10);
  });
});
