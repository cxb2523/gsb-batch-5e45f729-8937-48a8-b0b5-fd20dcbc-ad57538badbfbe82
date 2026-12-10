// ─────────────────────────────────────────────────────────────────────────
// Trailer Reel — selection / failure / advance ownership state machine
// ─────────────────────────────────────────────────────────────────────────
// Framework-agnostic on purpose: the React panel is a thin render binding,
// and the whole switch/timer/failure policy is unit-testable with a manual
// clock (see test/unit/reelController.test.ts).
//
// Invariant this module enforces: at any moment the reel presents exactly one
// film — `index`. Every deferred advance captures a `generation` token that
// is bumped by every manual selection, a replay, an auto-toggle-off or
// disposal. A timer that fires after a newer generation is ignored even if
// its clearTimeout never ran. Player callbacks also carry the reporting film
// id and are ignored unless it is the current film, so a late event from a
// superseded player instance can never touch the reel's state.
// ─────────────────────────────────────────────────────────────────────────

import { nextIndex } from '../../../discover/model.js';

/** Time the end (or error) card stays up before the reel moves on. */
export const REEL_ADVANCE_DELAY_MS = 4_000;

/** Consecutive previews that may fail before automatic advancement stops. */
export const REEL_MAX_FAILURES_IN_A_ROW = 3;

/** Minimal timer surface so tests can drive the beat with a manual clock. */
export interface ReelTimerClock {
  setTimeout(handler: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const browserReelClock: ReelTimerClock = {
  setTimeout: (handler, delayMs) => setTimeout(handler, delayMs),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
};

export interface ReelControllerListeners {
  /** The active film index changed (selection, or a fired auto-advance). */
  onIndexChange?: (index: number) => void;
  /** The auto-advance checkbox changed. */
  onAutoAdvanceChange?: (enabled: boolean) => void;
}

export interface ReelControllerOptions extends ReelControllerListeners {
  /** Queue length; defaults to the number of `filmIds` when those are given. */
  count?: number;
  /** Film ids in queue order, used to scope player callbacks to the current film. */
  filmIds?: readonly string[];
  advanceDelayMs?: number;
  maxFailures?: number;
  clock?: ReelTimerClock;
}

export class ReelController {
  /** The one film the panel currently presents. */
  index = 0;
  /** Whether the current film's end/error card is up. */
  waiting = false;
  /** The auto-advance preference (mirrored into the checkbox state). */
  autoAdvance = true;
  /** Previews in a row that could not play; reset by any successful end or manual pick. */
  failures = 0;
  /** Number of films in the queue; updated if the payload ever changes. */
  count: number;

  private filmIds: readonly string[];
  private generation = 0;
  private timer: unknown;
  private readonly advanceDelayMs: number;
  private readonly maxFailures: number;
  private readonly clock: ReelTimerClock;
  private readonly listeners: ReelControllerListeners;

  constructor(options: ReelControllerOptions) {
    this.filmIds = options.filmIds ?? [];
    this.count = Math.max(0, options.count ?? this.filmIds.length);
    this.advanceDelayMs = options.advanceDelayMs ?? REEL_ADVANCE_DELAY_MS;
    this.maxFailures = options.maxFailures ?? REEL_MAX_FAILURES_IN_A_ROW;
    this.clock = options.clock ?? browserReelClock;
    this.listeners = {
      onIndexChange: options.onIndexChange,
      onAutoAdvanceChange: options.onAutoAdvanceChange,
    };
  }

  /** Replace the queue identity list and keep the length in sync with the payload. */
  setQueue(filmIds: readonly string[]): void {
    this.filmIds = filmIds;
    this.setCount(filmIds.length);
  }

  /** Keep the queue length in sync with the payload the panel renders. */
  setCount(count: number): void {
    this.count = Math.max(0, count);
    if (this.index >= this.count) {
      this.index = this.count > 0 ? this.count - 1 : 0;
    }
  }

  /**
   * Manual queue selection. `target` is normalized into the queue (negative
   * and out-of-range values wrap). Selecting the film already current is a
   * no-op: its end card's Replay restarts it, and the beat already scheduled
   * behind that card is left intact.
   */
  select(target: number): void {
    if (this.count <= 0) {
      return;
    }
    const next = nextIndex(target, this.count, 0);
    if (next === this.index) {
      return;
    }
    this.cancelAdvanceTimer();
    // Any beat scheduled for the previous selection is now stale, whether or
    // not its timer handle was cleared.
    this.generation += 1;
    // The user is choosing again: the failure streak starts from zero.
    this.failures = 0;
    this.setWaiting(false);
    this.index = next;
    this.listeners.onIndexChange?.(next);
  }

  /** The "Next preview" control: one step forward, wrapping at the queue end. */
  next(): void {
    this.select(this.index + 1);
  }

  /** A preview played through its window. Its success clears the failure streak. */
  handleEnded(filmId: string): void {
    if (!this.belongsToCurrentFilm(filmId)) {
      return;
    }
    this.failures = 0;
    this.setWaiting(true);
    this.scheduleAdvance();
  }

  /** A preview failed to load or play; the streak grows and the reel may move on. */
  handleError(filmId: string): void {
    if (!this.belongsToCurrentFilm(filmId)) {
      return;
    }
    this.failures += 1;
    this.setWaiting(true);
    this.scheduleAdvance();
  }

  /** Replay pressed on the current film's end card: restart only this film. */
  handleReplay(filmId: string): void {
    if (!this.belongsToCurrentFilm(filmId)) {
      return;
    }
    // The card's beat is cancelled and its generation invalidated; the player
    // itself seeks back to the window start and replays the same film.
    this.cancelAdvanceTimer();
    this.generation += 1;
    this.setWaiting(false);
  }

  /** The auto-advance checkbox changed. */
  setAutoAdvance(enabled: boolean): void {
    if (this.autoAdvance === enabled) {
      return;
    }
    this.autoAdvance = enabled;
    this.listeners.onAutoAdvanceChange?.(enabled);
    if (!enabled) {
      this.cancelAdvanceTimer();
      return;
    }
    // Turned back on while a card is up: resume the beat.
    if (this.waiting) {
      this.scheduleAdvance();
    }
  }

  /** Drop every pending timer when the panel unmounts. */
  dispose(): void {
    this.generation += 1;
    this.cancelAdvanceTimer();
  }

  private belongsToCurrentFilm(filmId: string): boolean {
    return this.filmIds[this.index] === filmId;
  }

  private get atQueueEnd(): boolean {
    return this.index >= this.count - 1;
  }

  private get failureCapReached(): boolean {
    return this.failures >= this.maxFailures;
  }

  private scheduleAdvance(): void {
    this.cancelAdvanceTimer();
    if (!this.autoAdvance || this.count <= 1 || this.atQueueEnd || this.failureCapReached) {
      return;
    }
    const generation = this.generation;
    const fromIndex = this.index;
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      // Superseded by a newer selection/replay/disposal.
      if (generation !== this.generation) {
        return;
      }
      if (this.index !== fromIndex) {
        return;
      }
      this.setWaiting(false);
      this.index = fromIndex + 1;
      this.listeners.onIndexChange?.(this.index);
    }, this.advanceDelayMs);
  }

  private cancelAdvanceTimer(): void {
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private setWaiting(waiting: boolean): void {
    this.waiting = waiting;
  }
}
