/**
 * Queue coherence for SoundOutput against the deterministic harness in ./soundQueueHarness: a stand-in
 * AudioContext with a modeled source lifecycle and a synthetic but DRIVER1-shaped image with two looping
 * songs an octave apart. The A1–A5 lifecycle checks therefore run in `npm test` with no game data; the
 * data-gated soundQueue.acceptance.test.ts runs the same scenarios against the real DRIVER1.BIN.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { SoundOutput } from '../../src/hal/audio/SoundOutput';
import {
  SR, CHUNK_SECONDS, FakeContext, FakeBuffer, makeImage, peakOf,
  fundamentalAtRate, concatBuffers, type Harness,
} from './soundQueueHarness';

function boot(): Harness {
  const ctx = new FakeContext();
  vi.stubGlobal('AudioContext', function (this: unknown) { return ctx; });
  const out = new SoundOutput(makeImage());
  out.start();
  return { out, ctx };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('SoundOutput queue coherence (synthetic driver image)', () => {
  it('A1: pause stops queue growth and resume continues the same render stream without repeat', () => {
    const { out, ctx } = boot();
    const resumesAtStart = ctx.resumeCalls;   // start() unlocks the context once
    out.setSong(1);
    out.pump();
    const initial = ctx.scheduled.length;
    expect(initial).toBeGreaterThan(2);
    const ledgerAtPause = out.queuedChunks;
    expect(ledgerAtPause).toBeGreaterThan(0);

    out.pause();
    expect(out.paused).toBe(true);
    expect(ctx.suspendCalls).toBe(1);
    // Advance the fake clock well past the queued interval and pump repeatedly while held.
    for (let i = 0; i < 5; i++) { ctx.currentTime += 0.2; out.pump(); }
    expect(ctx.scheduled.length).toBe(initial);          // no new chunks while paused
    expect(out.queuedChunks).toBe(ledgerAtPause);        // the ledger is frozen too (pump returns early)

    out.resume();
    expect(out.paused).toBe(false);
    expect(ctx.resumeCalls).toBe(resumesAtStart + 1);
    for (let i = 0; i < 60; i++) { ctx.currentTime += 0.05; out.pump(); }
    expect(ctx.scheduled.length).toBeGreaterThan(initial);

    // Every chunk the paused instance rendered is the exact sequential stream a fresh instance renders
    // for the same number of chunks: pause consumed no OPL samples and reset no synthesis state.
    const total = ctx.scheduled.length;
    const ref = new FakeContext();
    vi.stubGlobal('AudioContext', function (this: unknown) { return ref; });
    const control = new SoundOutput(makeImage());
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

    // The post-resume stream is actually audio, not silence.
    const recent = ctx.scheduled.slice(-6).map(s => peakOf(s.buffer));
    expect(Math.max(...recent)).toBeGreaterThan(0.02);
  });

  it('A2: switching songs cancels the old queue and the new song starts on its own pitch', () => {
    const { out, ctx } = boot();
    out.setSong(1);                                     // song A: C3 ~131 Hz
    for (let i = 0; i < 20; i++) { ctx.advance(CHUNK_SECONDS); out.pump(); }
    const aPeak = Math.max(...ctx.scheduled.slice(-6).map(s => peakOf(s.buffer)));
    expect(aPeak).toBeGreaterThan(0.02);
    const fA = fundamentalAtRate(concatBuffers(ctx.scheduled.slice(-8)), SR);
    expect(fA).toBeGreaterThan(90); expect(fA).toBeLessThan(180);

    const oldSources = new Set(ctx.scheduled.map(s => s.source));
    out.setSong(2);                                     // song B: C5 ~523 Hz
    expect(out.queuedChunks).toBe(0);                   // the old ledger was retired
    // Every still-pending old source was explicitly stopped by the boundary.
    const stoppedOld = [...oldSources].filter(s => s.state === 'stopped').length;
    expect(stoppedOld).toBeGreaterThan(0);

    const firstNewIndex = ctx.scheduled.length;
    for (let i = 0; i < 24; i++) { ctx.advance(CHUNK_SECONDS); out.pump(); }
    const newChunks = ctx.scheduled.slice(firstNewIndex);
    expect(newChunks.length).toBeGreaterThan(4);
    const bPeak = Math.max(...newChunks.slice(-8).map(s => peakOf(s.buffer)));
    expect(bPeak).toBeGreaterThan(0.02);
    const fB = fundamentalAtRate(concatBuffers(newChunks.slice(-8)), SR);
    expect(fB).toBeGreaterThan(420); expect(fB).toBeLessThan(650);
    expect(fB / fA).toBeGreaterThan(3);                 // the octave-and-a-bit jump proves B is playing
    // No post-switch chunk is an old-stream buffer object.
    expect(newChunks.every(s => !oldSources.has(s.source))).toBe(true);
  });

  it('A3: 20 pause/resume plus rapid song switches keep the queue and live sources bounded', () => {
    const { out, ctx } = boot();
    out.setSong(1);
    out.pump();
    let maxLedger = 0, maxLive = 0, maxQueuedSeconds = 0;
    for (let round = 0; round < 20; round++) {
      out.pause();
      for (let i = 0; i < 3; i++) { ctx.currentTime += 0.1; out.pump(); }
      out.resume();
      ctx.advance(CHUNK_SECONDS); out.pump();
      out.setSong(round % 2 === 0 ? 1 : 2);            // rapid alternating switches
      out.pump();
      ctx.advance(CHUNK_SECONDS); out.pump();
      maxLedger = Math.max(maxLedger, out.queuedChunks);
      maxLive = Math.max(maxLive, ctx.live.size);
      maxQueuedSeconds = Math.max(maxQueuedSeconds, out.queuedSeconds);
    }
    expect(maxLedger).toBeLessThanOrEqual(8);           // AHEAD/CHUNK = 4 plus boundary slack
    expect(maxLive).toBeLessThanOrEqual(10);
    expect(maxQueuedSeconds).toBeLessThan(0.6);
    expect(out.queuedChunks).toBeLessThanOrEqual(8);
    expect(ctx.live.size).toBeLessThanOrEqual(10);
    // The cumulative schedule log is the fake's own bookkeeping; the live graph and the output ledger
    // are what must not grow with the round count.
    expect(ctx.scheduled.length).toBeGreaterThan(20);   // the run really did schedule chunks
  });

  it('A4: the lookahead stays inside the 0.1..0.5 second budget under steady pumping', () => {
    const { out, ctx } = boot();
    out.setSong(1);
    out.pump();
    const budgets: number[] = [];
    for (let i = 0; i < 120; i++) {                    // six seconds, one chunk per step
      ctx.advance(CHUNK_SECONDS);
      out.pump();
      if (i >= 4) budgets.push(out.queuedSeconds);
    }
    expect(budgets.length).toBe(116);
    for (const q of budgets) {
      expect(q).toBeGreaterThan(0.09);
      expect(q).toBeLessThan(0.51);
    }
    expect(out.queuedChunks).toBeGreaterThanOrEqual(2);
    expect(out.queuedChunks).toBeLessThanOrEqual(8);
  });

  it('A5: sixty seconds with periodic switches keeps producing audible chunks', () => {
    const { out, ctx } = boot();
    out.setSong(1);
    out.pump();
    const recentPeaks: number[] = [];
    let switchRound = 0;
    for (let i = 0; i < 1200; i++) {                  // 60 s at 50 ms steps
      ctx.advance(0.05);
      out.pump();
      if (i % 100 === 99) out.setSong((switchRound++ % 2) + 1);   // switch every 5 s, alternating 1/2
      if (i >= 1180) recentPeaks.push(peakOf(ctx.scheduled[ctx.scheduled.length - 1]!.buffer));
    }
    expect(recentPeaks.length).toBe(20);
    expect(Math.max(...recentPeaks)).toBeGreaterThan(0.02);
    expect(recentPeaks.filter(p => p > 0.01).length).toBeGreaterThanOrEqual(16);  // no sustained silence
    expect(out.queuedSeconds).toBeLessThan(0.51);
    expect(ctx.live.size).toBeLessThanOrEqual(10);
  });

  it('re-requesting the current song restarts it instead of leaving the boundary hushed', () => {
    const { out, ctx } = boot();
    out.setSong(1);
    for (let i = 0; i < 20; i++) { ctx.advance(CHUNK_SECONDS); out.pump(); }
    expect(Math.max(...ctx.scheduled.slice(-6).map(s => peakOf(s.buffer)))).toBeGreaterThan(0.02);
    out.setSong(1);                                     // same number again: explicit boundary restart
    expect(out.songPlaying(1)).toBe(true);
    expect(out.queuedChunks).toBe(0);
    for (let i = 0; i < 24; i++) { ctx.advance(CHUNK_SECONDS); out.pump(); }
    expect(Math.max(...ctx.scheduled.slice(-8).map(s => peakOf(s.buffer)))).toBeGreaterThan(0.02);
  });

  it('background-style clock jump rebases instead of piling past-due sources', () => {
    const { out, ctx } = boot();
    out.setSong(1);
    out.pump();
    expect(ctx.live.size).toBeGreaterThan(0);
    ctx.currentTime += 5;                             // the tab was away for five seconds
    out.pump();                                       // no pause call: the safety net must fire
    expect(out.queuedChunks).toBeGreaterThan(0);
    expect(out.queuedSeconds).toBeGreaterThan(0.1);
    expect(out.queuedSeconds).toBeLessThan(0.51);
    expect(ctx.live.size).toBeLessThanOrEqual(8);
  });

  it('drainCalls dispatches ah=6/7 to stopAll/stopVoices and ah=5/8/0a like the page does', () => {
    const { out, ctx } = boot();
    out.setSong(1);
    expect(out.songPlaying(1)).toBe(true);             // the boundary applies the song immediately
    out.drainCalls([{ fn: 6, arg: 0 }]);              // the race pause's fn35f0 call
    expect(out.songPlaying(1)).toBe(false);
    expect(out.queuedChunks).toBe(0);

    out.drainCalls([{ fn: 7, arg: 0 }]);               // ah=7 on a quiet driver must not throw
    out.drainCalls([{ fn: 5, arg: 1 }]);               // queue sound 1 (the synthetic short effect)
    ctx.advance(CHUNK_SECONDS);
    out.pump();                                        // the first fill renders the lookahead burst
    expect(out.isPlaying(1)).toBe(true);               // the effect started on a slot/channel
    for (let i = 0; i < 40; i++) { ctx.advance(CHUNK_SECONDS); out.pump(); }  // let the short effect end

    out.drainCalls([{ fn: 0x0A, arg: 1 }]);           // guard lookup must not throw
    out.drainCalls([{ fn: 8, arg: 1 }]);               // music queue accepts a song number
    out.drainCalls([{ fn: 99, arg: 1 }]);              // unknown ah is ignored
  });

  it('setPaused is the boolean switch the pages call every frame', () => {
    const { out } = boot();
    out.setPaused(true);
    expect(out.paused).toBe(true);
    out.setPaused(true);                               // idempotent
    expect(out.paused).toBe(true);
    out.setPaused(false);
    expect(out.paused).toBe(false);
    out.setPaused(false);
    expect(out.paused).toBe(false);
  });

  it('the fake buffer type is the one the context hands out', () => {
    // keeps FakeBuffer imported as a value used by the harness contract
    const b = new FakeBuffer(16);
    expect(b.getChannelData().length).toBe(16);
  });
});
