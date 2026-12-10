import { describe, expect, it } from 'vitest';
import { MusicEngine } from '../../src/core/MusicEngine';
import type { MusicalEvent, StylePlugin } from '../../src/core/types';
import { MockAudioContext } from '../helpers/MockAudioContext';

/**
 * Wall-clock integration of the headline stability requirement: twenty rounds
 * of rapid style/seed bursts interleaved with pause/resume, driven exactly like
 * the field tests in Regressions.test.ts (real 25 ms scheduler interval + real
 * setTimeout boundaries, mock audio clock advanced in steps). The pending
 * queue length and per-round dispatched-note counts must stay stationary rather
 * than growing with the round index, and the last selection must win.
 *
 * The fast deterministic twin lives in PlaybackConsistency.test.ts
 * (fake timers + lockstep clock).
 */

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function blinkStyle(id: string, period = 0.5): StylePlugin {
  return {
    id, name: id, version: '1.0.0', description: 'rt', timeMode: 'beat', tags: ['t'],
    color: '#fff', parameters: [], presets: [],
    create: () => {
      let counter = 0; let origin: number | null = null; let cursor = 0;
      return {
        start() {}, stop() {}, setParameter() {},
        generateEvents({ from, to }: { from: number; to: number }): MusicalEvent[] {
          if (origin === null) origin = from;
          const out: MusicalEvent[] = [];
          while (origin + cursor < to && counter < 100000) {
            const t = origin + cursor;
            if (t >= from - 1e-6) out.push({ id: `${id}:${counter++}`, type: 'note', startTime: t, duration: 0.1, instrument: 'pluck', metadata: { sourcePlugin: id } });
            cursor += period;
          }
          return out;
        },
        nextBoundary(p: number) {
          if (origin === null) return p + period;
          const local = Math.max(0, p - origin);
          return origin + (Math.floor(local / period + 1e-9) + 1) * period;
        },
      };
    },
  };
}

function play(engine: MusicEngine, mock: MockAudioContext, seconds: number, step = 0.1): void {
  for (let t = 0; t < seconds; t += step) {
    mock.advance(step);
    (engine as any).scheduler.tick();
  }
}

describe('20-round switch / pause / resume stability (real timers)', () => {
  it('queue length and event counts stay stable and the last choice wins', async () => {
    const mock = new MockAudioContext();
    const engine = new MusicEngine({
      audioContextFactory: () => mock as unknown as AudioContext,
      style: 'a', seed: 's0', lookAhead: 1.5, scheduleInterval: 25,
      generationHorizon: 6, generationChunk: 2,
    });
    engine.registerInstrument({ id: 'pluck', name: 'pluck', create: () => ({ trigger() {}, stopAll() {}, setParameter() {} }) });
    for (const id of ['a', 'b', 'c']) engine.registerStyle(blinkStyle(id));

    let notes = 0;
    engine.eventBus.on('note', () => { notes++; });

    await engine.start();
    play(engine, mock, 0.2);
    const styles = ['a', 'b', 'c'];
    const queues: number[] = [];
    const notesPerRound: number[] = [];

    for (let round = 0; round < 20; round++) {
      const target = styles[round % 3];
      const n0 = notes;
      play(engine, mock, 0.15);
      engine.useStyle(styles[(round + 1) % 3]);
      engine.setSeed(`b-${round}-1`);
      engine.useStyle(target);
      engine.setSeed(`final-${round}`);

      if (round % 2 === 0) {
        await sleep(800); // transition (~575 ms wait) commits via real timer
        play(engine, mock, 0.3);
        engine.pause();
        await sleep(180);
        await engine.resume();
        play(engine, mock, 0.6);
      } else {
        engine.pause(); // interrupt
        await sleep(180);
        await engine.resume();
        play(engine, mock, 0.9);
      }
      queues.push((engine as any).scheduler.queue.size as number);
      notesPerRound.push(notes - n0);
      expect(engine.getState().status).toBe('playing');
    }

    console.log('RT final', engine.getState().styleId, engine.getState().seed);
    console.log('RT queues', JSON.stringify(queues));
    console.log('RT notes/round', JSON.stringify(notesPerRound));
    expect(engine.getState().styleId).toBe('b');
    expect(engine.getState().seed).toBe('final-19');
    expect(Math.max(...queues)).toBeLessThan(120);
    const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
    expect(mean(queues.slice(-4))).toBeLessThan(mean(queues.slice(0, 4)) + 25);
    expect(Math.min(...notesPerRound.slice(-5))).toBeGreaterThan(0);
    await engine.dispose();
  }, 90000);
});
