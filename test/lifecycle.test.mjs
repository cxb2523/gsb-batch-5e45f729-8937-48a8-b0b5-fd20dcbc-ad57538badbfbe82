import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import {
  installTimerHooks,
  installAudioWorkletShim,
  getActiveIntervalCount,
  FakeWorker,
  sleep,
} from './shims.mjs'

installTimerHooks()
installAudioWorkletShim()

const { createFrameBufferContext, FrameBufferWriter } = await import(
  '@ain1084/audio-frame-buffer'
)
const { OutputStreamNode } = await import('../dist/output-stream-node.js')
const { ManualBufferWriteStrategy } = await import('../dist/write-strategy/manual-strategy.js')
const { TimedBufferWriteStrategy } = await import('../dist/write-strategy/timed-strategy.js')
const { WorkerBufferWriteStrategy } = await import('../dist/write-strategy/worker-strategy.js')
const { BufferFillWorker } = await import('../dist/write-strategy/worker/worker.js')
const { StopEvent } = await import('../dist/events.js')

const CHANNEL_COUNT = 1
const FRAME_COUNT = 1024
const FILL_INTERVAL = 20

function makeFrameBufferContext(frameCount = FRAME_COUNT, channelCount = CHANNEL_COUNT) {
  return createFrameBufferContext({ frameCount, channelCount })
}

// A filler whose behavior is scripted: it writes `framesPerCall` frames while
// `alive` is true, returns false (end of data) once killed, and records calls.
class ScriptedFiller {
  constructor(framesPerCall = 64) {
    this.framesPerCall = framesPerCall
    this.alive = true
    this.fillCalls = 0
    this.framesWritten = 0
  }

  fill(writer) {
    this.fillCalls++
    if (!this.alive) {
      return false
    }
    const written = writer.write((segment) => {
      const count = Math.min(this.framesPerCall, segment.frameCount)
      for (let i = 0; i < count; i++) {
        for (let ch = 0; ch < segment.channels; ch++) {
          segment.set(i, ch, 0.1)
        }
      }
      return count
    })
    this.framesWritten += written
    return true
  }
}

// FillerFrameBufferContext shape used by the timed/worker strategies.
function makeFillerContext() {
  return {
    ...makeFrameBufferContext(),
    sampleRate: 48000,
    fillInterval: FILL_INTERVAL,
  }
}

async function createNodeWithStrategy(strategy, context) {
  return OutputStreamNode.create(/* audioContext */ { sampleRate: 48000 }, context, strategy)
}

// Emulates the AudioWorkletProcessor reacting to the node's posted stop
// messages. Reads the stop directive queued on the port and posts the stop
// acknowledgement back, reporting the frames the processor had read.
function emulateProcessorStopAck(node) {
  const port = node.port
  const messages = port.posted.splice(0, port.posted.length)
  const stopMessage = messages.find((m) => m.type === 'stop')
  assert.ok(stopMessage, 'processor must receive a stop message')
  const totalProcessedFrames = node.totalReadFrames
  port.onmessage?.({ data: { type: 'stop', totalProcessedFrames } })
}

beforeEach(() => {
  FakeWorker.reset()
})

afterEach(async () => {
  // Let any erroneously lingering timer fire before asserting.
  await sleep(FILL_INTERVAL * 2)
})

describe('TimedBufferWriteStrategy', () => {
  test('active stop: releases timer immediately, no new data after request, single completion', async () => {
    const context = makeFillerContext()
    const filler = new ScriptedFiller()
    const strategy = new TimedBufferWriteStrategy(context, filler)
    const node = await createNodeWithStrategy(strategy, context)
    node.connect()
    node.start()

    assert.equal(getActiveIntervalCount(), 1, 'fill timer must be active while playing')
    const framesAtStop = node.totalWriteFrames
    assert.ok(framesAtStop > 0n)

    let stopEventCount = 0
    node.addEventListener(StopEvent.type, () => { stopEventCount++ })

    const stopPromise = node.stop()
    // The strategy must stop producing data immediately at request time.
    assert.equal(getActiveIntervalCount(), 0, 'fill timer must be released on stop request')
    const framesRightAfterRequest = node.totalWriteFrames

    // Wait long enough that a still-live timer would have filled again.
    await sleep(FILL_INTERVAL * 3)
    assert.equal(node.totalWriteFrames, framesRightAfterRequest,
      'no new frames may be written after the stop request')

    // Emulate the processor draining and acknowledging the stop.
    emulateProcessorStopAck(node)
    await stopPromise

    assert.equal(stopEventCount, 1, 'StopEvent must fire exactly once')
    assert.equal(getActiveIntervalCount(), 0, 'no lingering timers after completion')
    assert.equal(node.isStart, false)
    assert.ok(node.disconnected)
    assert.equal(node.port.closed, true)
  })

  test('natural end of data: clears timer and stops after draining, exactly once', async () => {
    const context = makeFillerContext()
    const filler = new ScriptedFiller()
    const strategy = new TimedBufferWriteStrategy(context, filler)
    const node = await createNodeWithStrategy(strategy, context)
    node.connect()
    node.start()
    assert.equal(getActiveIntervalCount(), 1)

    let stopEventCount = 0
    node.addEventListener(StopEvent.type, () => { stopEventCount++ })

    // Signal end of data; the next timer tick must notice it.
    filler.alive = false
    await sleep(FILL_INTERVAL * 2)

    assert.equal(getActiveIntervalCount(), 0, 'timer released as soon as data ends')
    // Strategy requested a stop at the last written frame.
    assert.equal(node.port.posted.some((m) => m.type === 'stop'), true)

    const stopPromise = node.stop()
    emulateProcessorStopAck(node)
    await stopPromise

    assert.equal(stopEventCount, 1)
    assert.equal(getActiveIntervalCount(), 0)
  })

  test('temporary underrun does not stop playback and resumes when data returns', async () => {
    const context = makeFillerContext()
    // A filler that can be paused (returns true but writes nothing) without
    // ending the stream, then resumed.
    class PausableFiller {
      constructor() { this.paused = false; this.calls = 0; this.frames = 0 }
      fill(writer) {
        this.calls++
        if (this.paused) {
          return true // still alive, just no data right now
        }
        const written = writer.write((segment) => {
          const count = Math.min(32, segment.frameCount)
          for (let i = 0; i < count; i++) segment.set(i, 0, 0.2)
          return count
        })
        this.frames += written
        return true
      }
    }
    const filler = new PausableFiller()
    const strategy = new TimedBufferWriteStrategy(context, filler)
    const node = await createNodeWithStrategy(strategy, context)
    node.connect()
    node.start()

    filler.paused = true
    const framesBeforeGap = node.totalWriteFrames
    await sleep(FILL_INTERVAL * 3)
    assert.equal(node.isStart, true, 'underrun must not trigger a stop')
    assert.equal(node.port.posted.some((m) => m.type === 'stop'), false)
    assert.equal(getActiveIntervalCount(), 1, 'timer keeps running through the gap')

    filler.paused = false
    await sleep(FILL_INTERVAL * 2)
    assert.ok(node.totalWriteFrames > framesBeforeGap, 'playback resumes automatically with new data')

    const stopPromise = node.stop()
    assert.equal(getActiveIntervalCount(), 0)
    emulateProcessorStopAck(node)
    await stopPromise
  })

  test('repeated stop calls share one completion and never double-teardown', async () => {
    const context = makeFillerContext()
    const filler = new ScriptedFiller()
    const strategy = new TimedBufferWriteStrategy(context, filler)
    const node = await createNodeWithStrategy(strategy, context)
    node.connect()
    node.start()

    let stopEventCount = 0
    node.addEventListener(StopEvent.type, () => { stopEventCount++ })

    const p1 = node.stop()
    const p2 = node.stop()
    const p3 = node.stop()
    assert.equal(p1, p2, 'concurrent stop calls must return the same promise')
    assert.equal(p2, p3)

    await sleep(FILL_INTERVAL)
    emulateProcessorStopAck(node)
    // A processor duplicate ack must be tolerated (teardown idempotent).
    emulateProcessorStopAckSafe(node)

    const results = await Promise.all([p1, p2, p3])
    assert.deepEqual(results, [undefined, undefined, undefined])
    assert.equal(stopEventCount, 1)
    assert.equal(getActiveIntervalCount(), 0)
  })

  test('many start/stop rounds leave zero timers and bounded teardown', async () => {
    const ROUNDS = 12
    const timings = []
    for (let round = 0; round < ROUNDS; round++) {
      const context = makeFillerContext()
      const filler = new ScriptedFiller()
      const strategy = new TimedBufferWriteStrategy(context, filler)
      const node = await createNodeWithStrategy(strategy, context)
      node.connect()
      node.start()
      assert.equal(getActiveIntervalCount(), 1)
      await sleep(FILL_INTERVAL)

      const begin = performance.now()
      const stopPromise = node.stop()
      assert.equal(getActiveIntervalCount(), 0)
      emulateProcessorStopAck(node)
      await stopPromise
      timings.push(performance.now() - begin)
      assert.equal(getActiveIntervalCount(), 0, `no timer may survive round ${round}`)
    }
    // Teardown latency must not grow with the number of rounds.
    const firstHalfAvg = avg(timings.slice(0, ROUNDS / 2))
    const secondHalfAvg = avg(timings.slice(ROUNDS / 2))
    assert.ok(secondHalfAvg <= firstHalfAvg + 25,
      `teardown latency grew: first=${firstHalfAvg.toFixed(2)}ms second=${secondHalfAvg.toFixed(2)}ms`)
  })
})

describe('ManualBufferWriteStrategy', () => {
  test('stop halts and frame counters are stable at completion', async () => {
    const context = makeFrameBufferContext()
    const strategy = new ManualBufferWriteStrategy(context)
    const node = await createNodeWithStrategy(strategy, context)
    node.connect()

    strategy.writer.write((segment) => {
      for (let i = 0; i < segment.frameCount; i++) segment.set(i, 0, 0.3)
      return segment.frameCount
    })
    const written = node.totalWriteFrames
    node.start()

    let eventFrames = null
    node.addEventListener(StopEvent.type, (ev) => { eventFrames = ev.stoppedAtFrame })

    const stopPromise = node.stop(written)
    emulateProcessorStopAck(node)
    await stopPromise

    assert.equal(node.totalWriteFrames, written, 'written frame count must not move after stop')
    assert.ok(eventFrames !== null)
    assert.ok(eventFrames <= written)
    assert.equal(getActiveIntervalCount(), 0)
  })

  test('stop before start resolves and fully tears down', async () => {
    const context = makeFrameBufferContext()
    const strategy = new ManualBufferWriteStrategy(context)
    const node = await createNodeWithStrategy(strategy, context)
    // Note: not connected / not started.
    await node.stop()
    assert.equal(node.isStart, false)
    assert.equal(node.port.closed, true)
    assert.ok(node.disconnected)
    // Repeated stop stays resolved.
    await node.stop()
  })
})

// Creates the node while completing the worker init handshake. The FakeWorker
// is constructed synchronously inside onInit, then its 'init-done' reply is
// emitted on a microtask so the awaited init promise can resolve.
async function createWorkerNode(strategy, context) {
  const nodePromise = createNodeWithStrategy(strategy, context)
  const worker = FakeWorker.instances[FakeWorker.instances.length - 1]
  await Promise.resolve()
  worker.emitFromWorker({ type: 'init-done' })
  const node = await nodePromise
  return { node, worker }
}

describe('WorkerBufferWriteStrategy', () => {
  test('active stop notifies worker immediately and stops data production', async () => {
    const context = makeFillerContext()
    const strategy = new WorkerBufferWriteStrategy(context, FakeWorker, {})
    const { node, worker } = await createWorkerNode(strategy, context)

    node.connect()
    node.start()
    assert.ok(worker.sent.some((m) => m.type === 'start'))

    const stopPromise = node.stop()
    // The worker must be told to stop producing at request time...
    const stopMessages = worker.sent.filter((m) => m.type === 'stop')
    assert.equal(stopMessages.length, 1, 'exactly one stop message to the worker')
    assert.equal(worker.terminated, false, 'worker stays alive while buffered frames drain')

    // A late natural-end message from the worker must be ignored after stop.
    worker.emitFromWorker({ type: 'stop', stopFrames: 999n })
    assert.equal(node.port.posted.filter((m) => m.type === 'stop').length, 1,
      'late worker stop must not trigger another node stop')

    emulateProcessorStopAck(node)
    await stopPromise
    assert.equal(worker.terminated, true, 'worker terminated once playback fully stopped')
  })

  test('natural end from worker stops node and terminates worker once', async () => {
    const context = makeFillerContext()
    const strategy = new WorkerBufferWriteStrategy(context, FakeWorker, {})
    const { node, worker } = await createWorkerNode(strategy, context)

    node.connect()
    node.start()
    worker.emitFromWorker({ type: 'stop', stopFrames: 128n })
    assert.equal(node.port.posted.some((m) => m.type === 'stop'), true)

    const p1 = node.stop()
    const p2 = node.stop()
    assert.equal(p1, p2)
    emulateProcessorStopAck(node)
    await p1
    assert.equal(worker.terminated, true)
    assert.equal(worker.sent.filter((m) => m.type === 'stop').length >= 1, true)
  })

  test('repeated create/stop rounds leave zero workers and zero timers', async () => {
    const ROUNDS = 10
    for (let round = 0; round < ROUNDS; round++) {
      const context = makeFillerContext()
      const strategy = new WorkerBufferWriteStrategy(context, FakeWorker, {})
      const { node, worker } = await createWorkerNode(strategy, context)
      node.connect()
      node.start()

      const stopPromise = node.stop()
      emulateProcessorStopAck(node)
      await stopPromise
      assert.equal(worker.terminated, true, `worker of round ${round} must be terminated`)
    }
    const terminatedCount = FakeWorker.instances.filter((w) => w.terminated).length
    assert.equal(terminatedCount, ROUNDS, 'every worker across all rounds is released')
    assert.equal(getActiveIntervalCount(), 0)
  })
})

describe('BufferFillWorker (worker-side driver)', () => {
  // Self-contained emulation of the worker global scope, exercising the real
  // BufferFillWorker class and its Context timer lifecycle.
  function makeWorkerScope() {
    const messages = []
    const scope = {
      intervals: new Map(),
      nextTimerId: 1,
      posted: messages,
      onmessage: null,
      setInterval(fn, ms) {
        const id = this.nextTimerId++
        this.intervals.set(id, { fn, ms })
        return id
      },
      clearInterval(id) {
        this.intervals.delete(id)
      },
      postMessage(data) {
        messages.push(data)
      },
      tick() {
        for (const entry of [...this.intervals.values()]) {
          entry.fn()
        }
      },
      get activeTimerCount() {
        return this.intervals.size
      },
    }
    return scope
  }

  test('stop message clears the fill timer and prevents further writes', async () => {
    const scope = makeWorkerScope()
    const previousSelf = globalThis.self
    globalThis.self = scope

    const fillState = { calls: 0, alive: true, frames: 0n }
    class LocalFiller {
      fill(writer) {
        fillState.calls++
        if (!fillState.alive) {
          return false
        }
        const written = writer.write((segment) => {
          for (let i = 0; i < segment.frameCount; i++) segment.set(i, 0, 0.5)
          return segment.frameCount
        })
        fillState.frames += BigInt(written)
        return true
      }
    }
    new BufferFillWorker(LocalFiller)

    const context = makeFillerContext()
    scope.onmessage({ data: { type: 'init', config: context, fillerParams: {} } })
    await sleep(2) // init handler is async
    assert.ok(scope.posted.some((m) => m.type === 'init-done'))
    const callsAfterInit = fillState.calls

    scope.onmessage({ data: { type: 'start' } })
    assert.equal(scope.activeTimerCount, 1)
    scope.tick()
    assert.ok(fillState.calls > callsAfterInit, 'timer fills data while running')

    // Request stop: timer must be cleared and no further fills happen.
    const framesAtStop = fillState.frames
    scope.onmessage({ data: { type: 'stop' } })
    assert.equal(scope.activeTimerCount, 0, 'worker fill timer released on stop')
    scope.tick()
    scope.tick()
    assert.equal(fillState.frames, framesAtStop, 'no frames written after stop')

    // Duplicate stop must be safe.
    scope.onmessage({ data: { type: 'stop' } })
    assert.equal(scope.activeTimerCount, 0)
    globalThis.self = previousSelf
  })

  test('end of data posts stop once and clears its own timer', async () => {
    const scope = makeWorkerScope()
    const previousSelf = globalThis.self
    globalThis.self = scope

    const state = { invocations: 0, zeroWriteTicks: 0 }
    class EndingFiller {
      fill(writer) {
        state.invocations++
        const written = writer.write((segment) => {
          const count = Math.min(16, segment.frameCount)
          for (let i = 0; i < count; i++) segment.set(i, 0, 0.5)
          return count
        })
        // Signal end of data once the buffer can no longer accept frames.
        if (written === 0) {
          state.zeroWriteTicks++
        }
        return state.zeroWriteTicks === 0
      }
    }
    new BufferFillWorker(EndingFiller)

    const context = makeFillerContext()
    scope.onmessage({ data: { type: 'init', config: context, fillerParams: {} } })
    await sleep(2) // async init, also performs the initial fill
    scope.onmessage({ data: { type: 'start' } })

    // Drive ticks until the buffer fills and the filler reports end of data.
    for (let i = 0; i < 200 && scope.activeTimerCount > 0; i++) {
      scope.tick()
    }

    const stopPosts = scope.posted.filter((m) => m.type === 'stop')
    assert.equal(stopPosts.length, 1, 'end-of-data reported exactly once')
    assert.equal(scope.activeTimerCount, 0, 'timer cleared on natural end')
    assert.ok(state.invocations > 1)

    globalThis.self = previousSelf
  })
})

function avg(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

// A processor ack that tolerates a node which has already fully stopped.
function emulateProcessorStopAckSafe(node) {
  const port = node.port
  if (port.closed) {
    return
  }
  emulateProcessorStopAck(node)
}
