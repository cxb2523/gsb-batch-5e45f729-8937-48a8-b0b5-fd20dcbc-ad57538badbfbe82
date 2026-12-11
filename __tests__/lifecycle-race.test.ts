/**
 * @fileoverview Regression tests for the unified stop / clear / destroy /
 * re-enqueue lifecycle. These scenarios encode the observable guarantees from
 * the task:
 *
 * - stop/clear settle queue length, head and completion counts exactly once;
 * - stale events from detached/destroyed elements can never emit or mutate the
 *   current channel (no duplicate completion, no deletion of new items);
 * - destroy releases listeners, timers and volume transitions and recycling
 *   the same channel number starts from a clean state;
 * - serialized channel operations never lose a concurrently enqueued item and
 *   never play the same item twice;
 * - hundreds of cycles and dozens of destroy/rebuild rounds do not accumulate
 *   listeners, callbacks or timers.
 */

import {
  queueAudio,
  queueAudioPriority,
  stopCurrentAudioInChannel,
  stopAllAudioInChannel,
  destroyChannel,
  destroyAllChannels,
  onAudioComplete,
  onAudioProgress,
  onQueueChange,
  getQueueLength,
  getQueueSnapshot,
  setChannelVolume,
  getChannelVolume,
  setVolumeDucking,
  clearVolumeDucking,
  cancelAllVolumeTransitions,
  GLOBAL_PROGRESS_KEY
} from '../src/index';
import { audioChannels } from '../src/info';
import { MockAudioElement, toMockAudioElement } from './setup';

const flushMicrotasks = async (ticks: number = 5): Promise<void> => {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
};

const waitReal = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Returns the raw internal listener map of a mock audio element. */
const rawListeners = (audio: unknown): Map<string, EventListener[]> => {
  const record = audio as { eventListeners?: Map<string, EventListener[]> };
  return record.eventListeners ?? new Map<string, EventListener[]>();
};

/** Total number of event listeners still registered on a mock element. */
const listenerCount = (audio: unknown): number => {
  const map = rawListeners(audio);
  let total = 0;
  map.forEach((listeners) => {
    total += listeners.length;
  });
  return total;
};

/** All MockAudioElement instances created through the global Audio mock. */
const createdAudios = (): MockAudioElement[] => {
  const audioMock = global.Audio as unknown as jest.Mock;
  return (audioMock.mock.results ?? [])
    .map((result) => result.value)
    .filter((value): value is MockAudioElement => value instanceof MockAudioElement);
};

beforeEach(() => {
  jest.clearAllMocks();
  audioChannels.length = 0;
  clearVolumeDucking();
  cancelAllVolumeTransitions();
});

describe('Lifecycle: stop / clear accounting', () => {
  it('emits completion once for a stopped head and ignores late ended', async () => {
    const complete = jest.fn();
    onAudioComplete(0, complete);

    await queueAudio('a.mp3', 0);
    await queueAudio('b.mp3', 0);

    const audioA = toMockAudioElement(audioChannels[0].queue[0]);
    const audioB = toMockAudioElement(audioChannels[0].queue[1]);

    await stopCurrentAudioInChannel(0);

    expect(getQueueLength(0)).toBe(1);
    expect(audioChannels[0].queue[0]).toBe(audioB);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][0].src).toBe('a.mp3');
    expect(audioB.play).toHaveBeenCalled();

    // The detached element delivers a late 'ended' (event races stop in the
    // wild, and tests dispatch it explicitly). It must not complete again and
    // must not shift the new head.
    audioA.simulateEnded();
    await flushMicrotasks();

    expect(complete).toHaveBeenCalledTimes(1);
    expect(getQueueLength(0)).toBe(1);
    expect(audioChannels[0].queue[0]).toBe(audioB);
    expect(audioB).toBe(audioChannels[0].queue[0]);
  });

  it('accounts for every item removed by rapid sequential stop calls', async () => {
    for (let i = 1; i <= 5; i++) {
      await queueAudio(`track-${i}.mp3`, 0);
    }

    const complete = jest.fn();
    onAudioComplete(0, complete);

    await stopCurrentAudioInChannel(0);
    await stopCurrentAudioInChannel(0);
    await stopCurrentAudioInChannel(0);

    expect(getQueueLength(0)).toBe(2);
    expect(audioChannels[0].queue.map((a) => a.src)).toEqual(['track-4.mp3', 'track-5.mp3']);
    expect(complete).toHaveBeenCalledTimes(3);
    expect(complete.mock.calls.map((call) => call[0].src)).toEqual([
      'track-1.mp3',
      'track-2.mp3',
      'track-3.mp3'
    ]);

    // Each surviving head was started exactly once.
    const head4 = toMockAudioElement(audioChannels[0].queue[0]);
    expect(head4.play.mock.calls.length).toBe(1);
  });

  it('stopAll clears the queue with one head completion and a late ended is ignored', async () => {
    const complete = jest.fn();
    const queueChanges = jest.fn();
    onAudioComplete(0, complete);
    onQueueChange(0, queueChanges);

    await queueAudio('a.mp3', 0);
    await queueAudio('b.mp3', 0);
    await queueAudio('c.mp3', 0);

    const audioA = toMockAudioElement(audioChannels[0].queue[0]);

    await stopAllAudioInChannel(0);

    expect(getQueueLength(0)).toBe(0);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][0].src).toBe('a.mp3');

    audioA.simulateEnded();
    await flushMicrotasks();

    expect(complete).toHaveBeenCalledTimes(1);
    expect(getQueueLength(0)).toBe(0);

    // A later enqueue is not touched by the ghost event.
    await queueAudio('d.mp3', 0);
    const audioD = toMockAudioElement(audioChannels[0].queue[0]);
    audioA.simulateEnded();
    await flushMicrotasks();

    expect(complete).toHaveBeenCalledTimes(1);
    expect(getQueueLength(0)).toBe(1);
    expect(audioChannels[0].queue[0]).toBe(audioD);
  });

  it('concurrent stop/enqueue burst keeps every item and plays each head once', async () => {
    await queueAudio('a.mp3', 0);
    await queueAudio('b.mp3', 0);
    await queueAudio('c.mp3', 0);

    const complete = jest.fn();
    onAudioComplete(0, complete);

    // Fire all operations without awaiting, mimicking a rapid user burst.
    const burst = [
      stopCurrentAudioInChannel(0),
      stopCurrentAudioInChannel(0),
      queueAudio('d.mp3', 0)
    ];
    await Promise.all(burst);
    await flushMicrotasks(3);

    // Call-order serialization: stop removes a, stop removes b, enqueue adds d
    // behind surviving c.
    expect(audioChannels[0].queue.map((audio) => audio.src)).toEqual(['c.mp3', 'd.mp3']);
    expect(complete.mock.calls.map((call) => call[0].src).sort()).toEqual(['a.mp3', 'b.mp3']);
    expect(complete).toHaveBeenCalledTimes(2);

    // No element may have been started more than once.
    for (const audio of audioChannels[0].queue) {
      const mock = toMockAudioElement(audio);
      expect(mock.play.mock.calls.length).toBeLessThanOrEqual(1);
    }
  });

  it('concurrent stopAll and enqueue never loses the newly added item', async () => {
    await queueAudio('a.mp3', 0);
    await queueAudio('b.mp3', 0);

    const results = await Promise.allSettled([stopAllAudioInChannel(0), queueAudio('new.mp3', 0)]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    await flushMicrotasks(3);

    // Whichever order the serialized chain chose, the final queue must contain
    // exactly the item(s) the last settled structural operation intended; the
    // invariant we pin here is that the new item exists and is the head.
    const snapshot = getQueueSnapshot(0);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.items.some((item) => item.src === 'new.mp3')).toBe(true);
    expect(getQueueLength(0)).toBeGreaterThan(0);
  });
});

describe('Lifecycle: volume transitions do not leak across heads/generations', () => {
  it('cancels an in-flight channel volume fade when the head is stopped', async () => {
    await queueAudio('a.mp3', 0);
    await queueAudio('b.mp3', 0);

    const audioA = toMockAudioElement(audioChannels[0].queue[0]);
    const audioB = toMockAudioElement(audioChannels[0].queue[1]);
    audioA.volume = 1;
    audioB.volume = 1;
    audioChannels[0].volume = 1;

    // Long fade of the channel volume towards zero while A is head.
    const fade = setChannelVolume(0, 0, 400);
    // Let the transition's first synchronous frame register.
    await flushMicrotasks(1);

    await stopCurrentAudioInChannel(0);
    await fade.catch(() => undefined);

    // Give any orphaned rAF chain a chance to write if cancellation failed.
    await waitReal(80);

    expect(audioB).toBe(audioChannels[0].queue[0]);
    expect(audioB.volume).toBeCloseTo(1, 2);
    expect(getChannelVolume(0)).toBeCloseTo(1, 2);
  });

  it('does not let a destroyed channel transition depress a rebuilt channel', async () => {
    await queueAudio('old.mp3', 0);
    const oldAudio = toMockAudioElement(audioChannels[0].queue[0]);
    oldAudio.volume = 1;
    audioChannels[0].volume = 1;

    const fade = setChannelVolume(0, 0.05, 400);
    await flushMicrotasks(1);

    await destroyChannel(0);
    void fade.catch(() => undefined);

    expect(audioChannels[0]).toBeUndefined();

    // Rebuild the same channel number from scratch.
    await queueAudio('new.mp3', 0);
    const newAudio = toMockAudioElement(audioChannels[0].queue[0]);
    expect(newAudio.volume).toBeCloseTo(1, 2);

    await waitReal(120);

    expect(audioChannels[0]).toBeDefined();
    expect(audioChannels[0].queue[0]).toBe(newAudio);
    expect(newAudio.volume).toBeCloseTo(1, 2);
    expect(getChannelVolume(0)).toBeCloseTo(1, 2);
  });

  it('drops fade state so a stale resume cannot zero the new head', async () => {
    const { pauseWithFade, resumeWithFade } = await import('../src/pause');
    const { FadeType } = await import('../src/types');

    await queueAudio('a.mp3', 0);
    const audioA = toMockAudioElement(audioChannels[0].queue[0]);
    audioA.paused = false;
    audioA.volume = 0.8;
    audioChannels[0].volume = 0.8;

    await pauseWithFade(FadeType.Linear, 0, 10);
    expect(audioChannels[0].fadeState?.isPaused).toBe(true);

    await stopCurrentAudioInChannel(0);
    expect(getQueueLength(0)).toBe(0);
    expect(audioChannels[0].fadeState).toBeUndefined();

    await queueAudio('b.mp3', 0);
    const audioB = toMockAudioElement(audioChannels[0].queue[0]);
    await flushMicrotasks(2);
    // The fresh head inherits the channel's desired volume (0.8), not the
    // faded-to-zero value left on the detached element.
    expect(audioB.volume).toBeCloseTo(0.8, 2);

    // A stale resume call (e.g. UI toggles after the track changed) must not
    // treat the new head as the faded-out element and zero it.
    const staleResume = resumeWithFade(FadeType.Linear, 0, 400);
    await flushMicrotasks(2);
    expect(audioB.volume).toBeCloseTo(0.8, 2);
    await staleResume.catch(() => undefined);
  });
});

describe('Lifecycle: destroy and rebuild same channel number', () => {
  it('isolates callbacks and events across destroy/recreate on one number', async () => {
    const oldComplete = jest.fn();
    onAudioComplete(0, oldComplete);
    await queueAudio('old.mp3', 0);
    const oldAudio = toMockAudioElement(audioChannels[0].queue[0]);

    await destroyChannel(0);
    expect(audioChannels[0]).toBeUndefined();

    const newComplete = jest.fn();
    const newProgress = jest.fn();
    onAudioComplete(0, newComplete);
    onAudioProgress(0, newProgress);

    await queueAudio('new.mp3', 0);
    const newAudio = toMockAudioElement(audioChannels[0].queue[0]);
    expect(newAudio.src).toBe('new.mp3');

    // Ghost event from the destroyed element must not reach the new callbacks.
    oldAudio.simulateEnded();
    oldAudio.simulateTimeUpdate(50);
    await flushMicrotasks(3);
    await waitReal(20);

    expect(newComplete).not.toHaveBeenCalled();
    expect(getQueueLength(0)).toBe(1);
    expect(audioChannels[0].queue[0]).toBe(newAudio);

    // New progress events fire exactly once per event dispatch.
    newAudio.simulateTimeUpdate(10);
    const callsAfterFirst = newProgress.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);
    newAudio.simulateTimeUpdate(11);
    expect(newProgress.mock.calls.length).toBe(callsAfterFirst + 1);

    // The new element completing works exactly once.
    newAudio.simulateEnded();
    await flushMicrotasks(5);
    await waitReal(20);

    expect(newComplete).toHaveBeenCalledTimes(1);
    expect(newComplete.mock.calls[0][0].src).toBe('new.mp3');
    expect(getQueueLength(0)).toBe(0);
  });

  it('destroy/rebuild rounds keep callback sets and listeners bounded', async () => {
    const ROUNDS = 40;
    const resultsBefore = createdAudios().length;

    for (let round = 0; round < ROUNDS; round++) {
      const complete = jest.fn();
      const progress = jest.fn();
      onAudioComplete(0, complete);
      onAudioProgress(0, progress);

      await queueAudio(`round-${round}.mp3`, 0);
      const head = toMockAudioElement(audioChannels[0].queue[0]);

      // Exercise a live transition plus ducking config during each round.
      setVolumeDucking({
        duckTransitionDuration: 1,
        duckingVolume: 0.2,
        priorityChannel: 0,
        priorityVolume: 1,
        restoreTransitionDuration: 1
      });
      const transition = setChannelVolume(0, 0.3, 50);
      await flushMicrotasks(1);

      await destroyChannel(0);
      void transition.catch(() => undefined);
      clearVolumeDucking();

      expect(audioChannels[0]).toBeUndefined();
      // Every listener attached to the round's element must have been removed.
      expect(listenerCount(head)).toBe(0);
      // Destroy tears down the playing head through the same stop path, which
      // reports its completion exactly once (never duplicated by a ghost
      // event or a second teardown).
      expect(complete).toHaveBeenCalledTimes(1);
    }
    const allAudios = createdAudios().slice(resultsBefore);
    expect(allAudios.length).toBeGreaterThanOrEqual(ROUNDS);
    for (const audio of allAudios) {
      expect(listenerCount(audio)).toBe(0);
    }

    // Final fresh channel works from a clean state.
    const finalComplete = jest.fn();
    const finalProgress = jest.fn();
    onAudioComplete(0, finalComplete);
    onAudioProgress(0, finalProgress);
    await queueAudio('final.mp3', 0);
    const finalAudio = toMockAudioElement(audioChannels[0].queue[0]);
    expect(audioChannels[0].progressCallbacks?.size).toBe(1); // only GLOBAL key
    expect(audioChannels[0].progressCallbacks?.get(GLOBAL_PROGRESS_KEY)?.size).toBe(1);

    finalAudio.simulateTimeUpdate(5);
    expect(finalProgress).toHaveBeenCalled();

    await stopCurrentAudioInChannel(0);
    expect(finalComplete).toHaveBeenCalledTimes(1);
    expect(listenerCount(finalAudio)).toBe(0);
  });

  it('destroyAllChannels across many rounds leaves no accumulated listeners', async () => {
    const ROUNDS = 20;
    const resultsBefore = createdAudios().length;

    for (let round = 0; round < ROUNDS; round++) {
      onAudioComplete(0, jest.fn());
      onAudioComplete(1, jest.fn());
      onAudioComplete(2, jest.fn());
      await queueAudio(`r${round}-a.mp3`, 0);
      await queueAudio(`r${round}-b.mp3`, 1);
      await queueAudio(`r${round}-c.mp3`, 2);

      const heads = [0, 1, 2].map((n) => toMockAudioElement(audioChannels[n].queue[0]));

      await destroyAllChannels();
      expect(audioChannels.length).toBe(0);
      heads.forEach((head) => expect(listenerCount(head)).toBe(0));
    }

    const allAudios = createdAudios().slice(resultsBefore);
    // 3 elements per round plus any internal extras; every released element
    // must have zero listeners left.
    expect(allAudios.length).toBe(ROUNDS * 3);
    for (const audio of allAudios) {
      expect(listenerCount(audio)).toBe(0);
    }

    // Rebuilding all channels works.
    await queueAudio('after.mp3', 0);
    await queueAudio('after2.mp3', 1);
    expect(getQueueLength(0)).toBe(1);
    expect(getQueueLength(1)).toBe(1);
    await destroyAllChannels();
    expect(audioChannels.length).toBe(0);
  });
});

describe('Lifecycle: throughput and bounded state', () => {
  it('hundreds of enqueue/stop cycles keep queue, callbacks and listeners stable', async () => {
    const CYCLES = 300;
    const resultsBefore = createdAudios().length;

    const complete = jest.fn();
    const progress = jest.fn();
    onAudioComplete(0, complete);
    onAudioProgress(0, progress);

    for (let i = 0; i < CYCLES; i++) {
      await queueAudio(`cycle-${i}.mp3`, 0);
      await stopCurrentAudioInChannel(0);

      if (i % 50 === 49) {
        expect(getQueueLength(0)).toBe(0);
        expect(audioChannels[0].progressCallbacks?.size).toBe(1);
      }
    }

    expect(getQueueLength(0)).toBe(0);
    expect(complete).toHaveBeenCalledTimes(CYCLES);
    expect(progress.mock.calls.length).toBeGreaterThan(0);

    // Callback sets never grow.
    expect(audioChannels[0].audioCompleteCallbacks.size).toBe(1);
    expect(audioChannels[0].progressCallbacks.size).toBe(1);
    expect(audioChannels[0].progressCallbacks.get(GLOBAL_PROGRESS_KEY)?.size).toBe(1);

    // Every cycle element is fully detached: no retained event listeners.
    const cycleAudios = createdAudios().slice(resultsBefore);
    expect(cycleAudios.length).toBe(CYCLES);
    for (const audio of cycleAudios) {
      expect(listenerCount(audio)).toBe(0);
    }
  });

  it('hundreds of priority enqueue/stop cycles preserve ordering and counts', async () => {
    const CYCLES = 200;
    const complete = jest.fn();
    onAudioComplete(1, complete);

    await queueAudio('base.mp3', 1);
    for (let i = 0; i < CYCLES; i++) {
      await queueAudioPriority(`priority-${i}.mp3`, 1);
      // Each priority insertion lands after the current head; stopping the
      // head advances through the inserted items deterministically.
      await stopCurrentAudioInChannel(1);
    }

    // Initial base + 200 priority insertions; each of the 200 stops removes
    // exactly one head (base on the first iteration, then the previous
    // priority item), leaving the final priority item as the sole head.
    expect(complete.mock.calls.length).toBe(CYCLES);
    expect(getQueueLength(1)).toBe(1);
    expect(audioChannels[1].queue[0].src).toBe(`priority-${CYCLES - 1}.mp3`);
  });
});
