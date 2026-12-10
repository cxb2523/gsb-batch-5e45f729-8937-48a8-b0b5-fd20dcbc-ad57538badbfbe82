import type { BufferWriteStrategy } from './strategy'
import type { FillerFrameBufferContext } from '../filler-frame-buffer-context'
import { FrameBufferWriter } from '@ain1084/audio-frame-buffer'
import type { FrameBufferFiller } from '../frame-buffer-filler'
import type { OutputStreamNode } from '../output-stream-node'

/**
 * PlayContext class
 * Manages the buffer filling process using a timer.
 */
class PlayContext {
  private _timerId: number = 0
  private readonly _node: OutputStreamNode
  private readonly _writer: FrameBufferWriter
  private readonly _filler: FrameBufferFiller

  /**
   * Creates an instance of PlayContext.
   * @param node - The OutputStreamNode instance.
   * @param writer - The FrameBufferWriter instance.
   * @param filler - The FrameBufferFiller instance.
   * @param fillInterval - The interval in milliseconds for filling the buffer.
   */
  constructor(node: OutputStreamNode, writer: FrameBufferWriter, filler: FrameBufferFiller, fillInterval: number) {
    this._node = node
    this._writer = writer
    this._filler = filler
    this._timerId = window.setInterval(() => {
      this.onTimer()
    }, fillInterval)
  }

  /**
   * Periodically fills the buffer.
   * A temporary data exhaustion (underrun) does not stop playback: the timer
   * simply waits for the next tick, and playback resumes automatically once the
   * filler supplies frames again. Only an explicit end of data (the filler
   * returning false) schedules a stop after the written frames have drained.
   */
  private onTimer(): void {
    // A callback that was already queued when the timer was cleared must be a no-op.
    if (!this._timerId) {
      return
    }
    let continuePlayback: boolean
    try {
      continuePlayback = this._filler.fill(this._writer)
    }
    catch {
      // Stop producing immediately and let the node complete its teardown.
      this.cleanup()
      this._node.stop()
      return
    }
    if (!continuePlayback) {
      // End of data: no new frames will ever be produced, so release the timer
      // immediately and stop after all already-written frames have played.
      this.cleanup()
      this._node.stop(this._writer.totalFrames)
    }
  }

  /**
   * Cleans up the timer.
   * Idempotent: safe to call from a stop request, from natural end of data,
   * and again when the node has completely stopped.
   */
  public cleanup(): void {
    if (this._timerId) {
      clearInterval(this._timerId)
      this._timerId = 0
    }
  }
}

/**
 * TimedBufferWriteStrategy class
 * Implements the BufferWriteStrategy interface using a timer to manage buffer filling.
 */
export class TimedBufferWriteStrategy implements BufferWriteStrategy {
  private readonly _writer: FrameBufferWriter
  private readonly _filler: FrameBufferFiller
  private readonly _interval: number
  private readonly _isContinuePlayback: boolean
  private _context: PlayContext | null = null

  /**
   * Creates an instance of TimedBufferWriteStrategy.
   * @param bufferContext - The configuration for the filler frame buffer.
   * @param filler - The FrameBufferFiller instance.
   */
  constructor(bufferContext: FillerFrameBufferContext, filler: FrameBufferFiller) {
    this._writer = new FrameBufferWriter(bufferContext)
    this._filler = filler
    this._interval = bufferContext.fillInterval
    this._isContinuePlayback = this._filler.fill(this._writer)
  }

  /**
   * Initializes the strategy.
   * @returns A promise that resolves to true when initialization is complete.
   */
  async onInit(/* node: OutputStreamNode */): Promise<boolean> {
    return true
  }

  /**
   * Starts the strategy.
   * @param node - The OutputStreamNode instance.
   * @returns A boolean indicating whether the strategy started successfully.
   */
  onStart(node: OutputStreamNode): boolean {
    if (this._context) {
      throw new Error('Invalid state: context is not null.')
    }
    if (!this._isContinuePlayback) {
      return false
    }
    this._context = new PlayContext(node, this._writer, this._filler, this._interval)
    return true
  }

  /**
   * Requests the strategy to stop producing audio data.
   * The fill timer is released immediately, so no new audio data is written
   * after the stop request even while the buffered frames are still draining.
   * Idempotent.
   * @param node - The OutputStreamNode instance.
   */
  onStop(/* node: OutputStreamNode */): void {
    this._context?.cleanup()
    this._context = null
  }

  /**
   * Notifies the strategy that playback has completely stopped.
   * Releases the timer if it has not already been released. Idempotent.
   */
  onStopped(): void {
    this._context?.cleanup()
    this._context = null
  }
}
