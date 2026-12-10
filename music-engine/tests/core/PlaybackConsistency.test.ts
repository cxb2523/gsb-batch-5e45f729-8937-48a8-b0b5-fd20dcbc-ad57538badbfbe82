import { afterEach, describe, expect, it, vi } from 'vitest';
import { MusicEngine } from '../../src/core/MusicEngine';
import type { MusicalEvent, StylePlugin } from '../../src/core/types';
import { MockAudioContext } from '../helpers/MockAudioContext';

/**
 * Regression suite for the playback-consistency contract:
 *  - pause/resume continues the same timeline (no repeat / no jump);
 *  - style/seed switches commit at a musical boundary and the new stream
 *    starts exactly at the switch point (no missing prefix, no residue);
 *  - a rapid burst of style/seed clicks — including one interrupted by
 *    pause/stop — leaves the LAST valid selection in effect;
 *  - 20 rounds of switch / pause / resume keep the pending queue, the per-round
 *    event counts and the timer count stationary (no linear accumulation).
 *
 * The harness drives the AudioContext clock and the (faked) wall-clock timers
 * in lockstep in 25 ms steps, and freezes the audio clock while the context is
 * suspended, matching real Web Audio semantics.
 */

interface NoteRecord {
  id: string;
  startTime: number;
  source?: string;
}

interface Harness {
  mock: MockAudioContext;
  engine: MusicEngine;
  notes: NoteRecord[];
  advance: (seconds: number, stepMs?: number) => Promise<void>;
  queueSize: () => number;
  generatedUntil: () => number;
  timerCount: () => number;
  wrapQueue: () => void;
  pushEventCounts: () => number[];
}

/** Tiny deterministic style: one note every `period` seconds on its own grid. */
function blinkStyle(id: string, period = 0.5): StylePlugin {
  return {
    id,
    name: id,
    version: '1.0.0',
    description: 'deterministic blink style for consistency tests',
    timeMode: 'beat',
    tags: ['test'],
    color: '#ffffff',
    parameters: [],
    presets: [],
    create: () => {
      let counter = 0;
      let origin: number | null = null;
      let cursor = 0;
      return {
        start() {},
        stop() {},
        setParameter() {},
        generateEvents({ from, to }: { from: number; to: number }): MusicalEvent[] {
          if (origin === null) origin = from;
          const out: MusicalEvent[] = [];
          let guard = 0;
          while (origin + cursor < to && guard++ < 100000) {
            const t = origin + cursor;
            if (t >= from - 1e-6) {
              out.push({
                id: `${id}:${counter++}`,
                type: 'note',
                startTime: t,
                duration: 0.1,
                instrument: 'pluck',
                pitch: 60 + (counter % 12),
                metadata: { sourcePlugin: id, section: `${Math.floor(cursor / period) + 1}` },
              });
            }
            cursor += period;
          }
          return out;
        },
        nextBoundary(currentPosition: number): number {
          if (origin === null) return currentPosition + period;
          const local = Math.max(0, currentPosition - origin);
          return origin + (Math.floor(local / period + 1e-9) + 1) * period;
        },
      };
    },
  };
}

function setupEngine(opts: { horizon?: number; chunk?: number } = {}): Harness {
  vi.useFakeTimers();
  const mock = new MockAudioContext();
  const engine = new MusicEngine({
    audioContextFactory: () => mock as unknown as AudioContext,
    style: 'a',
    seed: 's0',
    lookAhead: 1.5,
    scheduleInterval: 25,
    generationHorizon: opts.horizon ?? 6,
    generationChunk: opts.chunk ?? 2,
  });
  // Recording instrument (trigger logs through the note bus below).
  engine.registerInstrument({
    id: 'pluck',
    name: 'pluck',
    create: () => ({ trigger() {}, stopAll() {}, setParameter() {} }),
  });
  for (const id of ['a', 'b', 'c']) engine.registerStyle(blinkStyle(id));

  const notes: NoteRecord[] = [];
  engine.eventBus.on('note', ({ event }) => {
    const ev = event as unknown as MusicalEvent;
    notes.push({ id: ev.id, startTime: ev.startTime, source: ev.metadata?.sourcePlugin });
  });

  const advance = async (seconds: number, stepMs = 25): Promise<void> => {
    const totalMs = Math.round(seconds * 1000);
    let done = 0;
    while (done < totalMs) {
      const d = Math.min(stepMs, totalMs - done);
      // Real AudioContext.currentTime freezes while suspended.
      if (mock.state === 'running') mock.advance(d / 1000);
      await vi.advanceTimersByTimeAsync(d);
      done += d;
    }
  };

  // Count events handed to the queue per push() call batch. The scheduler is
  // created by start(), so the wrapper is installed explicitly afterwards.
  const pushBatchSizes: number[] = [];
  const wrapQueue = (): void => {
    const queue = (engine as unknown as { scheduler: { queue: { push: (e: MusicalEvent[]) => void } } })
      .scheduler.queue;
    const originalPush = queue.push.bind(queue);
    queue.push = (events: MusicalEvent[]) => {
      pushBatchSizes.push(Array.isArray(events) ? events.length : 0);
      originalPush(events);
    };
  };

  return {
    mock,
    engine,
    notes,
    advance,
    queueSize: () => (engine as unknown as { scheduler: { queue: { size: number } } }).scheduler.queue.size,
    generatedUntil: () => (engine as unknown as { generatedUntil: number }).generatedUntil,
    timerCount: () => vi.getTimerCount(),
    wrapQueue,
    pushEventCounts: () => pushBatchSizes,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Playback consistency: pause / resume', () => {
  it('resume continues the same timeline: events stay ordered, unique and advance', async () => {
    const h = setupEngine();
    try {
      await h.engine.start();
      await h.advance(1.0);
      const notesBeforePause = h.notes.length;
      expect(notesBeforePause).toBeGreaterThan(2);

      const posAtPause = h.engine.getState().position;
      h.engine.pause();
      expect(h.engine.getState().status).toBe('paused');
      // Flush the 140 ms delayed suspend (clock freezes after it).
      await h.advance(0.3);

      await h.engine.resume();
      expect(h.engine.getState().status).toBe('playing');
      await h.advance(1.0);

      // The same instance + queue survive a plain pause/resume: the note stream
      // is a single sorted sequence with no event dispatched twice.
      const times = h.notes.map((n) => n.startTime);
      for (let i = 1; i < times.length; i++) {
        expect(times[i]).toBeGreaterThanOrEqual(times[i - 1] - 1e-9);
      }
      expect(new Set(h.notes.map((n) => n.id)).size).toBe(h.notes.length);

      // New notes were produced after resume and the transport moved forward
      // from the pause point (not reset to 0, not jumped by many seconds).
      expect(h.notes.length).toBeGreaterThan(notesBeforePause);
      const posAfter = h.engine.getState().position;
      expect(posAfter - posAtPause).toBeGreaterThan(0.8);
      expect(posAfter - posAtPause).toBeLessThan(1.6);
      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Playback consistency: style / seed transitions', () => {
  it('commits at the boundary and the new style stream starts exactly there, contiguous', async () => {
    const h = setupEngine();
    try {
      await h.engine.start();
      await h.advance(0.3);

      const transport = (h.engine as unknown as {
        transport: { anchorAudio: number; basePos: number; positionAt: (n: number) => number };
      }).transport;
      const clockAtSwitch = h.mock.currentTime;
      const posAtSwitch = transport.positionAt(clockAtSwitch);
      // blink('a')'s next grid is 0.5; the engine clamps the boundary to at
      // least pos + 0.6, so the committed boundary is exactly pos + 0.6.
      const expectedBoundary = posAtSwitch + 0.6;

      const phases: string[] = [];
      h.engine.eventBus.on('transition', ({ phase }) => phases.push(phase));

      h.engine.useStyle('b');
      expect((h.engine as unknown as { transitioning: boolean }).transitioning).toBe(true);
      expect(phases).toContain('begin');

      await h.advance(1.6); // boundary wait is ~0.575 s
      expect(h.engine.getState().styleId).toBe('b');
      expect(h.engine.getState().status).toBe('playing');
      expect(phases).toContain('end');

      await h.advance(2.0);
      const bNotes = h.notes.filter((n) => n.source === 'b');
      expect(bNotes.length).toBeGreaterThan(4);
      // The first note of the new stream sits on the committed boundary and
      // the grid is complete (one note per 0.5 s) — no missing opening chunk.
      const firstB = bNotes[0].startTime;
      expect(Math.abs(firstB - expectedBoundary)).toBeLessThan(1e-6);
      for (let i = 1; i < bNotes.length; i++) {
        expect(Math.abs(bNotes[i].startTime - bNotes[i - 1].startTime - 0.5)).toBeLessThan(1e-6);
      }
      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a rapid burst of style/seed clicks lands the LAST selection at the boundary', async () => {
    const h = setupEngine();
    try {
      await h.engine.start();
      await h.advance(0.3);

      // All synchronous: the first starts a transition, the rest coalesce.
      h.engine.useStyle('b');
      h.engine.setSeed('r1');
      h.engine.useStyle('c');
      h.engine.setSeed('r2');
      h.engine.useStyle('b');
      h.engine.setSeed('r3'); // last valid selection

      expect((h.engine as unknown as { pendingTarget: unknown }).pendingTarget).toMatchObject({
        styleId: 'b',
        seed: 'r3',
      });
      await h.advance(1.6);

      expect(h.engine.getState().styleId).toBe('b');
      expect(h.engine.getState().seed).toBe('r3');
      expect(h.engine.getState().status).toBe('playing');
      await h.advance(1.0);
      expect(h.notes.filter((n) => n.source === 'b').length).toBeGreaterThan(0);
      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a paused direct style choice supersedes the stale queued transition target', async () => {
    const h = setupEngine();
    try {
      await h.engine.start();
      await h.advance(0.3);

      h.engine.useStyle('b'); // transition toward b in flight
      h.engine.pause(); // interrupted: { styleId: 'b' } survives as pending
      expect((h.engine as unknown as { pendingTarget: unknown }).pendingTarget).toMatchObject({
        styleId: 'b',
      });

      // User changes their mind while paused: pick c directly.
      h.engine.useStyle('c');
      expect(h.engine.getState().styleId).toBe('c');
      // The stale style target must have been removed from the pending intent.
      expect((h.engine as unknown as { pendingTarget: unknown }).pendingTarget).toBeNull();

      await h.engine.resume();
      expect(h.engine.getState().styleId).toBe('c'); // last explicit choice wins
      expect(h.engine.getState().status).toBe('playing');
      await h.advance(1.0);
      expect(h.notes.some((n) => n.source === 'c')).toBe(true);
      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a paused seed edit keeps a pending style switch and wins the seed field', async () => {
    const h = setupEngine();
    try {
      await h.engine.start();
      await h.advance(0.3);

      h.engine.useStyle('b');
      h.engine.pause();
      // Only the seed is edited while paused — the pending style b is still
      // the user's earlier intent and must land on resume.
      h.engine.setSeed('paused-seed');
      expect(h.engine.getState().seed).toBe('paused-seed');
      expect((h.engine as unknown as { pendingTarget: { styleId?: string; seed?: string } }).pendingTarget)
        .toMatchObject({ styleId: 'b' });

      await h.engine.resume();
      expect(h.engine.getState().styleId).toBe('b');
      expect(h.engine.getState().seed).toBe('paused-seed');
      await h.advance(1.0);
      const bNotes = h.notes.filter((n) => n.source === 'b');
      expect(bNotes.length).toBeGreaterThan(0);
      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a paused seed edit supersedes a queued seed from the interrupted burst', async () => {
    const h = setupEngine();
    try {
      await h.engine.start();
      await h.advance(0.3);

      h.engine.useStyle('b');
      h.engine.setSeed('queued-seed');
      h.engine.pause();
      expect((h.engine as unknown as { pendingTarget: { seed?: string } }).pendingTarget?.seed).toBe(
        'queued-seed',
      );

      h.engine.setSeed('final-paused-seed');
      const pending = (h.engine as unknown as { pendingTarget: { styleId?: string; seed?: string } })
        .pendingTarget;
      expect(pending?.seed).toBeUndefined(); // direct edit owns the seed now
      expect(pending?.styleId).toBe('b'); // style intent preserved

      await h.engine.resume();
      expect(h.engine.getState().styleId).toBe('b');
      expect(h.engine.getState().seed).toBe('final-paused-seed');
      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pause during a transition emits transition end so the UI re-enables controls', async () => {
    const h = setupEngine();
    try {
      await h.engine.start();
      await h.advance(0.3);
      const phases: string[] = [];
      h.engine.eventBus.on('transition', ({ phase }) => phases.push(phase));

      h.engine.useStyle('b');
      h.engine.pause();
      expect(phases).toEqual(['begin', 'end']);
      await h.advance(0.2);
      await h.engine.resume();
      expect(h.engine.getState().styleId).toBe('b'); // intent still lands
      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Playback consistency: stop / start', () => {
  it('play pressed inside the stop wind-down with a queued target restarts audibly from 0', async () => {
    const h = setupEngine();
    try {
      await h.engine.start();
      await h.advance(0.3);
      h.engine.useStyle('b'); // transition in flight → target b folded on stop

      h.engine.stop();
      expect((h.engine as unknown as { stopTimer: unknown }).stopTimer).not.toBeNull();
      expect(h.engine.getState().status).toBe('idle');

      // User hits play within the 200 ms wind-down.
      await h.engine.start();
      expect((h.engine as unknown as { stopTimer: unknown }).stopTimer).toBeNull();
      expect(h.engine.getState().status).toBe('playing');
      expect(h.engine.getState().styleId).toBe('b');
      // The cancelled wind-down's reset makes the restart a fresh t=0 timeline
      // anchored at the restart instant (not the old run's position).
      expect(h.engine.getState().position).toBeCloseTo(0, 6);
      await h.advance(0.1);
      expect(h.engine.getState().position).toBeLessThan(0.15);

      const notesBefore = h.notes.length;
      await h.advance(2.0);
      const added = h.notes.length - notesBefore;
      // Before the fix the stale generation high-water mark starved the new
      // style for seconds (zero dispatched notes).
      expect(added).toBeGreaterThanOrEqual(4);
      // High-water mark stays within the configured horizon + chunk of the clock.
      const pos = h.engine.getState().position;
      expect(h.generatedUntil()).toBeLessThanOrEqual(pos + 6 + 2 + 1);
      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Playback consistency: 20-round stress', () => {
  it('20 rounds of rapid switch + pause + resume keep queue, events and timers stable', async () => {
    const h = setupEngine({ horizon: 6, chunk: 2 });
    try {
      await h.engine.start();
      h.wrapQueue();
      await h.advance(0.2);
      const baselineTimers = h.timerCount();
      expect(baselineTimers).toBeGreaterThanOrEqual(2); // scheduler + watchdog intervals

      const styles = ['a', 'b', 'c'];
      const queueSamples: number[] = [];
      const notesPerRound: number[] = [];
      const pushedPerRound: number[] = [];
      const timerSamples: number[] = [];

      for (let round = 0; round < 20; round++) {
        const target = styles[round % 3];
        const notesBefore = h.notes.length;
        const pushCallsBefore = h.pushEventCounts().length;

        // Rapid mixed clicks — last selection of the burst is `target` / final seed.
        h.engine.useStyle(styles[(round + 1) % 3]);
        h.engine.setSeed(`burst-${round}-1`);
        h.engine.useStyle(target);
        h.engine.setSeed(`final-${round}`);

        if (round % 2 === 0) {
          // Let the coalesced transition commit at its boundary, then pause/resume.
          await h.advance(1.0);
          h.engine.pause();
          await h.advance(0.25);
          await h.engine.resume();
          await h.advance(0.4);
        } else {
          // Interrupt the in-flight transition with pause; the merged intent
          // is applied by resume.
          h.engine.pause();
          await h.advance(0.25);
          await h.engine.resume();
          await h.advance(1.0);
        }

        queueSamples.push(h.queueSize());
        notesPerRound.push(h.notes.length - notesBefore);
        const batches = h.pushEventCounts().slice(pushCallsBefore);
        pushedPerRound.push(batches.reduce((sum, n) => sum + n, 0));
        timerSamples.push(h.timerCount());

        expect(h.engine.getState().status).toBe('playing');
        // No per-round timer / transition handle may survive the round.
        expect((h.engine as unknown as { transitionTimer: unknown }).transitionTimer).toBeNull();
        expect((h.engine as unknown as { pauseSuspendTimer: unknown }).pauseSuspendTimer).toBeNull();
      }

      // Last click of round 19 (odd): style styles[19 % 3] = 'b', seed final-19.
      expect(h.engine.getState().styleId).toBe('b');
      expect(h.engine.getState().seed).toBe('final-19');

      // Queue backlog is bounded and stationary — no linear growth with rounds.
      expect(Math.max(...queueSamples)).toBeLessThan(120);
      const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
      expect(mean(queueSamples.slice(0, 4))).toBeGreaterThan(0);
      expect(mean(queueSamples.slice(-4))).toBeLessThan(mean(queueSamples.slice(0, 4)) + 25);

      // Every round keeps producing notes; late rounds are not starved and the
      // per-round generated event counts stay in the same band (no buildup).
      expect(Math.min(...notesPerRound)).toBeGreaterThan(0);
      expect(Math.min(...notesPerRound.slice(-5))).toBeGreaterThan(0);
      const earlyPushed = mean(pushedPerRound.slice(0, 4));
      const latePushed = mean(pushedPerRound.slice(-4));
      expect(latePushed).toBeGreaterThan(0);
      expect(latePushed).toBeLessThan(earlyPushed * 3 + 50);

      // The only recurring timers are the scheduler + watchdog; one-shot
      // timers from transitions / pause / resume do not accumulate.
      expect(new Set(timerSamples).size).toBe(1);
      expect(timerSamples[0]).toBe(baselineTimers);
      expect(h.timerCount()).toBe(baselineTimers);

      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  }, 60000);

  it('20 rounds of rapid switch + stop + immediate play keep queue/timers stable and last wins', async () => {
    const h = setupEngine({ horizon: 6, chunk: 2 });
    try {
      await h.engine.start();
      h.wrapQueue();
      await h.advance(0.2);
      const baselineTimers = h.timerCount();

      const styles = ['a', 'b', 'c'];
      const queueSamples: number[] = [];
      const notesPerRound: number[] = [];
      const timerSamples: number[] = [];

      for (let round = 0; round < 20; round++) {
        const target = styles[round % 3];
        const notesBefore = h.notes.length;
        await h.advance(0.15);

        // Burst whose last click is the round's target / seed.
        h.engine.useStyle(styles[(round + 1) % 3]);
        h.engine.setSeed(`stop-burst-${round}-1`);
        h.engine.useStyle(target);
        h.engine.setSeed(`stop-final-${round}`);

        // Stop while the burst transition is in flight, then press play inside
        // the 200 ms wind-down — the cancelled reset must be performed synchronously
        // by start() so no stale high-water mark survives.
        h.engine.stop();
        expect((h.engine as unknown as { stopTimer: unknown }).stopTimer).not.toBeNull();
        await h.engine.start();
        expect(h.engine.getState().status).toBe('playing');
        expect((h.engine as unknown as { stopTimer: unknown }).stopTimer).toBeNull();

        await h.advance(0.5);
        queueSamples.push(h.queueSize());
        notesPerRound.push(h.notes.length - notesBefore);
        timerSamples.push(h.timerCount());
        expect(h.engine.getState().styleId).toBe(target);
      }

      expect(h.engine.getState().styleId).toBe('b'); // styles[19 % 3]
      expect(h.engine.getState().seed).toBe('stop-final-19');
      expect(Math.max(...queueSamples)).toBeLessThan(120);
      const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
      expect(mean(queueSamples.slice(-4))).toBeLessThan(mean(queueSamples.slice(0, 4)) + 25);
      expect(Math.min(...notesPerRound.slice(-5))).toBeGreaterThan(0);
      // Scheduler + watchdog intervals are recreated exactly once per start and
      // the stop wind-down timer is always cancelled — no timer accumulation.
      expect(new Set(timerSamples).size).toBe(1);
      expect(timerSamples[0]).toBe(baselineTimers);

      await h.engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  }, 60000);
});
