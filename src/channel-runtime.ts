/**
 * @fileoverview Per-channel serialized operation runtime.
 *
 * Structural lifecycle operations on the same channel (enqueue, stop current,
 * clear all, destroy) are serialized through a promise chain so their async
 * bodies can never interleave. Each channel number also owns a monotonic
 * generation counter: detaching the playing head, clearing the queue or
 * destroying the channel bumps/invalidates it, allowing asynchronous work
 * captured by an older generation (media event handlers, volume animations,
 * scheduled retries) to recognize itself as stale and become a no-op.
 *
 * The runtime is keyed by channel number in a module-level Map and is dropped
 * when a channel is destroyed, so recycling the same number later starts from
 * a brand new runtime (new chain, generation and epoch identity).
 */

/**
 * Runtime bookkeeping for one channel number.
 * @internal
 */
export interface ChannelRuntime {
  /** Promise chain serializing mutating lifecycle operations */
  chain: Promise<void>;
  /** Unique identity of this runtime instance (never reused after destroy) */
  epoch: number;
  /** Monotonic generation; bumped whenever the active queue generation changes */
  generation: number;
}

let epochSequence: number = 0;

const channelRuntimes: Map<number, ChannelRuntime> = new Map();

/**
 * Returns the runtime for a channel number, creating one on first use.
 * @param channelNumber - The channel number
 * @returns The channel runtime
 * @internal
 */
export const getChannelRuntime = (channelNumber: number): ChannelRuntime => {
  let runtime: ChannelRuntime | undefined = channelRuntimes.get(channelNumber);
  if (!runtime) {
    epochSequence += 1;
    runtime = {
      chain: Promise.resolve(),
      epoch: epochSequence,
      generation: 0
    };
    channelRuntimes.set(channelNumber, runtime);
  }
  return runtime;
};

/**
 * Returns the runtime for a channel number without creating one.
 * @param channelNumber - The channel number
 * @returns The existing runtime or undefined
 * @internal
 */
export const peekChannelRuntime = (channelNumber: number): ChannelRuntime | undefined => {
  return channelRuntimes.get(channelNumber);
};

/**
 * Invalidates the current generation of a channel (head detached, queue
 * cleared or channel destroyed). In-flight work that captured the previous
 * generation must stop touching the channel.
 * @param channelNumber - The channel number
 * @returns The bumped runtime, or undefined if none exists
 * @internal
 */
export const bumpChannelGeneration = (channelNumber: number): ChannelRuntime | undefined => {
  const runtime: ChannelRuntime | undefined = channelRuntimes.get(channelNumber);
  if (runtime) {
    runtime.generation += 1;
  }
  return runtime;
};

/**
 * Drops the runtime for a destroyed channel so reusing the channel number
 * creates a completely fresh runtime.
 * @param channelNumber - The channel number
 * @internal
 */
export const disposeChannelRuntime = (channelNumber: number): void => {
  channelRuntimes.delete(channelNumber);
};

/**
 * Serializes an asynchronous structural operation on a channel behind its
 * promise chain. Operations appended while an earlier one is pending run in
 * call order; the chain itself never rejects so a failing operation cannot
 * break subsequent ones. The returned promise adopts the task result and may
 * reject for the caller (e.g. a queue-limit error).
 * @param channelNumber - The channel number to operate on
 * @param task - The operation body
 * @returns A promise resolving with the task result
 * @internal
 */
export const enqueueChannelOperation = <T>(
  channelNumber: number,
  task: () => Promise<T>
): Promise<T> => {
  const runtime: ChannelRuntime = getChannelRuntime(channelNumber);

  const run: Promise<T> = runtime.chain.then(() => task());

  // Advance the shared chain regardless of task outcome.
  runtime.chain = run.then(
    () => undefined,
    () => undefined
  );

  return run;
};
