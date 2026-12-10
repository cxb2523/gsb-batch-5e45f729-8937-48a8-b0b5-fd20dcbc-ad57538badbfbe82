// Ownership state machine for the Trailer Reel: generation-guarded advance
// timers, film-id-scoped callbacks, the failure cap and manual reset. These
// run under the standard `npm run test:unit` suite with a manual clock.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ReelController, type ReelTimerClock } from '../../src/views/components/discover/reelController.js';

/** Deterministic clock: timers are held until the test fires them. */
class ManualClock implements ReelTimerClock {
  private handlers = new Map<number, () => void>();
  private nextId = 0;
  readonly scheduled: Array<{ id: number; handler: () => void }> = [];

  setTimeout(handler: () => void): number {
    const id = (this.nextId += 1);
    this.handlers.set(id, handler);
    this.scheduled.push({ id, handler });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.handlers.delete(handle as number);
  }

  pendingCount(): number {
    return this.handlers.size;
  }

  /** Fire every timer that is still pending. */
  fireAll(): void {
    const pending = [...this.handlers.entries()];
    this.handlers.clear();
    for (const [, handler] of pending) {
      handler();
    }
  }

  /** The handler of the most recently scheduled timer (may already be cleared). */
  lastScheduledHandler(): () => void {
    const entry = this.scheduled[this.scheduled.length - 1];
    assert.ok(entry, 'expected a scheduled timer');
    return entry.handler;
  }
}

interface Harness {
  controller: ReelController;
  clock: ManualClock;
  indexChanges: number[];
  autoChanges: boolean[];
  filmIds: string[];
  currentId: () => string;
}

function setup(filmCount = 3, maxFailures = 3): Harness {
  const clock = new ManualClock();
  const indexChanges: number[] = [];
  const autoChanges: boolean[] = [];
  const filmIds = Array.from({ length: filmCount }, (_, i) => `film-${i}`);
  const controller = new ReelController({
    count: filmCount,
    filmIds,
    advanceDelayMs: 4_000,
    maxFailures,
    clock,
    onIndexChange: index => indexChanges.push(index),
    onAutoAdvanceChange: enabled => autoChanges.push(enabled),
  });
  return {
    controller,
    clock,
    indexChanges,
    autoChanges,
    filmIds,
    currentId: () => filmIds[controller.index] ?? filmIds[0]!,
  };
}

describe('ReelController selection', () => {
  it('selects an absolute queue index and notifies once', () => {
    const h = setup(3);
    h.controller.select(2);
    assert.equal(h.controller.index, 2);
    assert.deepEqual(h.indexChanges, [2]);
  });

  it('normalizes out-of-range and negative targets with wrapping', () => {
    const h = setup(3);
    h.controller.select(-1);
    assert.equal(h.controller.index, 2);
    h.controller.select(3); // 3 mod 3 === 0, and 0 differs from 2
    assert.equal(h.controller.index, 0);
  });

  it('treats selecting the current film as a no-op', () => {
    const h = setup(3);
    h.controller.select(1);
    assert.deepEqual(h.indexChanges, [1]);
    h.controller.select(1);
    assert.deepEqual(h.indexChanges, [1]);
  });

  it('next advances one step and wraps at the end', () => {
    const h = setup(3);
    h.controller.next();
    h.controller.next();
    h.controller.next();
    assert.equal(h.controller.index, 0);
    assert.deepEqual(h.indexChanges, [1, 2, 0]);
  });

  it('advances every click of a synchronous 12-click burst', () => {
    const h = setup(12);
    for (let i = 0; i < 12; i += 1) {
      h.controller.next();
    }
    assert.equal(h.controller.index, 0);
    assert.deepEqual(h.indexChanges, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0]);
  });
});

describe('ReelController advance timer ownership', () => {
  it('advances after the end-card beat and clears the waiting flag', () => {
    const h = setup(3);
    h.controller.handleEnded(h.currentId());
    assert.equal(h.controller.waiting, true);
    assert.equal(h.clock.pendingCount(), 1);
    h.clock.fireAll();
    assert.equal(h.controller.index, 1);
    assert.equal(h.controller.waiting, false);
    assert.deepEqual(h.indexChanges, [1]);
  });

  it('manual selection cancels the pending beat and invalidates a surviving stale callback', () => {
    const h = setup(3);
    h.controller.handleError(h.currentId());
    assert.equal(h.clock.pendingCount(), 1);
    const staleTimerHandler = h.clock.lastScheduledHandler();

    // User jumps from film 0 to film 2 during the error-card beat.
    h.controller.select(2);
    assert.equal(h.controller.index, 2);
    assert.equal(h.clock.pendingCount(), 0);
    assert.deepEqual(h.indexChanges, [2]);

    // The old timer's callback still runs (e.g. clearTimeout raced the event
    // loop): the generation guard must refuse to advance from the old epoch.
    staleTimerHandler();
    assert.equal(h.controller.index, 2);
    assert.deepEqual(h.indexChanges, [2]);
  });

  it('replay cancels the beat and invalidates it for the same film', () => {
    const h = setup(3);
    h.controller.handleEnded(h.currentId());
    const staleTimerHandler = h.clock.lastScheduledHandler();

    h.controller.handleReplay(h.currentId());
    assert.equal(h.clock.pendingCount(), 0);
    assert.equal(h.controller.waiting, false);

    staleTimerHandler();
    assert.equal(h.controller.index, 0);
    assert.deepEqual(h.indexChanges, []);

    // A later end of the replayed pass schedules a fresh beat that works.
    h.controller.handleEnded(h.currentId());
    assert.equal(h.clock.pendingCount(), 1);
    h.clock.fireAll();
    assert.equal(h.controller.index, 1);
  });

  it('ignores player callbacks that do not belong to the current film', () => {
    const h = setup(3);
    h.controller.select(1); // current film is film-1
    h.controller.handleEnded('film-0'); // late event from the superseded film 0
    assert.equal(h.controller.waiting, false);
    assert.equal(h.clock.pendingCount(), 0);
    h.controller.handleError('film-2'); // event from a never-current instance
    assert.equal(h.controller.failures, 0);
    assert.equal(h.clock.pendingCount(), 0);

    // The current film's own callback is accepted.
    h.controller.handleError('film-1');
    assert.equal(h.controller.failures, 1);
    assert.equal(h.clock.pendingCount(), 1);
  });

  it('dispose cancels and invalidates the pending timer', () => {
    const h = setup(3);
    h.controller.handleEnded(h.currentId());
    const staleTimerHandler = h.clock.lastScheduledHandler();
    h.controller.dispose();
    assert.equal(h.clock.pendingCount(), 0);
    staleTimerHandler();
    assert.equal(h.controller.index, 0);
    assert.deepEqual(h.indexChanges, []);
  });
});

describe('ReelController failure cap', () => {
  it('stops auto-advance after three consecutive failures and resets on manual select', () => {
    const h = setup(5, 3);

    h.controller.handleError('film-0');
    assert.equal(h.controller.failures, 1);
    h.clock.fireAll();
    assert.equal(h.controller.index, 1);

    h.controller.handleError('film-1');
    assert.equal(h.controller.failures, 2);
    h.clock.fireAll();
    assert.equal(h.controller.index, 2);

    h.controller.handleError('film-2');
    assert.equal(h.controller.failures, 3);
    assert.equal(h.controller.waiting, true);
    // Cap reached: no advance timer is scheduled.
    assert.equal(h.clock.pendingCount(), 0);
    h.clock.fireAll();
    assert.equal(h.controller.index, 2);
    assert.deepEqual(h.indexChanges, [1, 2]);

    // The user manually picks the playable film: count restarts at zero.
    h.controller.select(3);
    assert.equal(h.controller.failures, 0);
    assert.equal(h.controller.index, 3);

    // Its successful end clears the streak and the rhythm resumes.
    h.controller.handleEnded('film-3');
    assert.equal(h.controller.failures, 0);
    assert.equal(h.clock.pendingCount(), 1);
    h.clock.fireAll();
    assert.equal(h.controller.index, 4);
    assert.deepEqual(h.indexChanges, [1, 2, 3, 4]);
  });

  it('does not schedule an advance from the last film even after failure', () => {
    const h = setup(2);
    h.controller.select(1);
    h.controller.handleError('film-1');
    assert.equal(h.controller.failures, 1);
    assert.equal(h.clock.pendingCount(), 0);
  });

  it('a successful end resets an earlier failure streak', () => {
    const h = setup(4);
    h.controller.handleError('film-0');
    assert.equal(h.controller.failures, 1);
    h.clock.fireAll(); // → film-1
    h.controller.handleEnded('film-1');
    assert.equal(h.controller.failures, 0);
    h.clock.fireAll(); // → film-2
    h.controller.handleError('film-2');
    assert.equal(h.controller.failures, 1);
  });
});

describe('ReelController auto-advance toggle', () => {
  it('cancels the beat when switched off and resumes when switched on over a card', () => {
    const h = setup(3);
    h.controller.handleEnded(h.currentId());
    assert.equal(h.clock.pendingCount(), 1);

    h.controller.setAutoAdvance(false);
    assert.equal(h.controller.autoAdvance, false);
    assert.deepEqual(h.autoChanges, [false]);
    assert.equal(h.clock.pendingCount(), 0);

    // Repeated setting is idempotent and does not notify.
    h.controller.setAutoAdvance(false);
    assert.deepEqual(h.autoChanges, [false]);

    h.controller.setAutoAdvance(true);
    assert.deepEqual(h.autoChanges, [false, true]);
    assert.equal(h.clock.pendingCount(), 1);
    h.clock.fireAll();
    assert.equal(h.controller.index, 1);
  });

  it('switching on without a card up does not schedule anything', () => {
    const h = setup(3);
    h.controller.setAutoAdvance(false);
    h.controller.setAutoAdvance(true);
    assert.equal(h.clock.pendingCount(), 0);
  });
});

describe('ReelController payload queue changes', () => {
  it('re-syncs ids and clamps the index when the queue shrinks', () => {
    const h = setup(3);
    h.controller.select(2);
    h.controller.setQueue(['only']);
    assert.equal(h.controller.count, 1);
    assert.equal(h.controller.index, 0);
    h.controller.handleEnded('only');
    assert.equal(h.clock.pendingCount(), 0); // single-film queue never advances

    h.controller.setQueue([]);
    h.controller.next();
    assert.equal(h.controller.index, 0);
  });
});
