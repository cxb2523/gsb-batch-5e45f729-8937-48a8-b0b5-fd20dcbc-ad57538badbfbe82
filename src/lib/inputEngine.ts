import { KEY_COUNT } from './keyboard';

export interface PressTransition {
  index: number;
  pressed: boolean;
}

/**
 * Reference-counted mapping of input sources to the nine key positions.
 *
 * A source is an identity such as `key:KeyA` or `touch:<identifier>`. Two fingers
 * on the same zone, or a finger plus the matching physical key, both keep the key
 * pressed until *every* source lets go. Sliding a finger calls `move`, which
 * emits a release for the old index and a press for the new one in one step.
 */
export class PressTracker {
  private sourceIndex = new Map<string, number>();
  private counts: number[] = new Array(KEY_COUNT).fill(0);

  press(source: string, index: number): PressTransition[] {
    if (index < 0 || index >= KEY_COUNT) return [];
    const current = this.sourceIndex.get(source);
    if (current === index) return [];
    const transitions = current === undefined ? [] : this.releaseSource(source);
    this.sourceIndex.set(source, index);
    this.counts[index] += 1;
    if (this.counts[index] === 1) {
      transitions.push({ index, pressed: true });
    }
    return transitions;
  }

  move(source: string, index: number): PressTransition[] {
    return this.press(source, index);
  }

  release(source: string): PressTransition[] {
    return this.releaseSource(source);
  }

  releaseAll(prefix?: string): PressTransition[] {
    const transitions: PressTransition[] = [];
    for (const source of Array.from(this.sourceIndex.keys())) {
      if (prefix === undefined || source.startsWith(prefix)) {
        transitions.push(...this.releaseSource(source));
      }
    }
    return transitions;
  }

  releaseAllSources(): PressTransition[] {
    return this.releaseAll();
  }

  isPressed(index: number): boolean {
    return this.counts[index] > 0;
  }

  snapshot(): number[] {
    return this.counts.map((count) => (count > 0 ? 1 : 0));
  }

  private releaseSource(source: string): PressTransition[] {
    const index = this.sourceIndex.get(source);
    if (index === undefined) return [];
    this.sourceIndex.delete(source);
    this.counts[index] -= 1;
    if (this.counts[index] <= 0) {
      this.counts[index] = 0;
      return [{ index, pressed: false }];
    }
    return [];
  }
}

type TransitionsHandler = (transitions: PressTransition[]) => void;

/**
 * Process-wide singleton. Every input path (keyboard listener, touch overlay)
 * funnels through here, and exactly one subscriber turns transitions into game
 * state, audio and highlighting.
 */
class InputEngine {
  private tracker = new PressTracker();
  private handler: TransitionsHandler | null = null;
  private pending: PressTransition[] = [];
  private flushScheduled = false;

  connect(handler: TransitionsHandler) {
    this.handler = handler;
    return () => {
      if (this.handler === handler) this.handler = null;
    };
  }

  /**
   * Coalesces transitions produced by one browser event batch (e.g. two fingers
   * landing in the same `touchstart`) and notifies once, so judgment always sees
   * the complete simultaneous state rather than a half-applied chord.
   */
  private enqueue(transitions: PressTransition[]) {
    if (transitions.length === 0) return;
    this.pending.push(...transitions);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      const batch = this.pending;
      this.pending = [];
      if (batch.length > 0) this.handler?.(batch);
    });
  }

  press(source: string, index: number) {
    this.enqueue(this.tracker.press(source, index));
  }

  release(source: string) {
    this.enqueue(this.tracker.release(source));
  }

  move(source: string, index: number) {
    this.enqueue(this.tracker.move(source, index));
  }

  releaseAll(prefix?: string) {
    this.enqueue(this.tracker.releaseAll(prefix));
  }

  /**
   * Drops every held source and any queued transitions without notifying the
   * subscriber. Used by session resets/teardown so the synthetic release events
   * of a forced clear can never be judged (a rest step would otherwise "pass")
   * or leak into the next level.
   */
  hardReset() {
    this.pending = [];
    this.tracker.releaseAll();
  }

  isPressed(index: number) {
    return this.tracker.isPressed(index);
  }

  snapshot() {
    return this.tracker.snapshot();
  }
}

export const inputEngine = new InputEngine();
