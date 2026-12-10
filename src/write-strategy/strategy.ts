import type { OutputStreamNode } from '../output-stream-node'

/**
 * BufferWriteStrategy interface
 * Defines the methods for buffer writing strategies.
 *
 * Lifecycle:
 * 1. `onInit` is called once when the {@link OutputStreamNode} is created.
 * 2. `onStart` is called once when playback starts.
 * 3. When a stop is requested (either by the user or by the strategy itself),
 *    `onStop` is called exactly once. Implementations must stop producing any
 *    new audio data and release their data-producing resources (such as timers)
 *    immediately, without waiting for the playback to drain.
 * 4. When playback has completely stopped, `onStopped` is called exactly once.
 *    Implementations must release every remaining resource (such as background
 *    workers) here. Both `onStop` and `onStopped` must be idempotent so that the
 *    different ending paths (active stop, natural end, data exhaustion) can
 *    never perform a duplicated teardown.
 */
export interface BufferWriteStrategy {
  /**
   * Initializes the strategy.
   * @param node - The OutputStreamNode instance.
   * @returns A promise that resolves to true when initialization is complete.
   */
  onInit(node: OutputStreamNode): Promise<boolean>

  /**
   * Starts the strategy.
   * @param node - The OutputStreamNode instance.
   * @returns A boolean indicating whether the strategy started successfully.
   */
  onStart(node: OutputStreamNode): boolean

  /**
   * Requests the strategy to stop producing audio data.
   * Called exactly once when a stop is requested, before playback has fully
   * stopped. After this method returns, no further audio frames may be written
   * to the buffer. Data-producing resources (e.g. timers) must be released here
   * so that they do not linger while the remaining buffered frames drain.
   * This method must be idempotent.
   * @param node - The OutputStreamNode instance.
   */
  onStop(node: OutputStreamNode): void

  /**
   * Notifies the strategy that playback has completely stopped.
   * Called exactly once. Every remaining resource (e.g. background workers)
   * must be released here. This method must be idempotent.
   */
  onStopped(): void
}
