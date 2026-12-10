// Test-only shims for the Web Audio / Worker surface used by the library.
// The strategies and the OutputStreamNode state machine are exercised against
// these instead of a real browser. Timers are real node timers so lingering
// intervals can be detected deterministically.

let activeIntervalCount = 0

export function getActiveIntervalCount() {
  return activeIntervalCount
}

export function installTimerHooks() {
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  globalThis.setInterval = function hookedSetInterval(...args) {
    const id = originalSetInterval(...args)
    activeIntervalCount++
    return id
  }
  globalThis.clearInterval = function hookedClearInterval(id) {
    if (id !== undefined && id !== null) {
      activeIntervalCount = Math.max(0, activeIntervalCount - 1)
    }
    originalClearInterval(id)
  }
}

// Minimal EventTarget with addEventListener/removeEventListener/dispatchEvent.
class ShimEventTarget {
  #listeners = new Map()

  addEventListener(type, listener) {
    if (!this.#listeners.has(type)) {
      this.#listeners.set(type, new Set())
    }
    this.#listeners.get(type).add(listener)
  }

  removeEventListener(type, listener) {
    this.#listeners.get(type)?.delete(listener)
  }

  dispatchEvent(event) {
    const set = this.#listeners.get(event.type)
    if (set) {
      for (const listener of [...set]) {
        if (listener.once) {
          set.delete(listener)
        }
        listener.call(this, event)
      }
    }
    const onHandler = this[`on${event.type}`]
    if (typeof onHandler === 'function') {
      onHandler.call(this, event)
    }
    return true
  }
}

class ShimMessagePort extends ShimEventTarget {
  constructor() {
    super()
    this.closed = false
    // Messages posted from the node side are queued here for the test driver
    // to emulate the AudioWorkletProcessor receiving them.
    this.posted = []
  }

  postMessage(message) {
    this.posted.push(message)
  }

  close() {
    this.closed = true
  }
}

// Stands in for AudioWorkletNode. The test constructs OutputStreamNode directly.
export class ShimAudioWorkletNode extends ShimEventTarget {
  constructor(baseAudioContext, name, options) {
    super()
    this.context = baseAudioContext
    this.name = name
    this.processorOptions = options.processorOptions
    this.outputChannelCount = options.outputChannelCount
    this.numberOfOutputs = 1
    this.port = new ShimMessagePort()
    this.disconnected = false
  }

  connect() {
    this.numberOfOutputs = 1
  }

  disconnect() {
    this.disconnected = true
    this.numberOfOutputs = 0
  }
}

export function installAudioWorkletShim() {
  globalThis.AudioWorkletNode = ShimAudioWorkletNode
  // The timed strategy schedules via window.setInterval; alias it in Node.
  globalThis.window = globalThis
}

// A controllable Worker double. It records lifecycle events and lets the test
// drive the messages the real worker would send back.
export class FakeWorker {
  static instances = []
  static reset() {
    FakeWorker.instances = []
  }

  constructor() {
    this.onmessage = null
    this.sent = []
    this.terminated = false
    this.eventListeners = new Map()
    FakeWorker.instances.push(this)
  }

  postMessage(message) {
    this.sent.push(message)
  }

  addEventListener(type, listener) {
    if (!this.eventListeners.has(type)) {
      this.eventListeners.set(type, new Set())
    }
    this.eventListeners.get(type).add(listener)
  }

  removeEventListener(type, listener) {
    this.eventListeners.get(type)?.delete(listener)
  }

  // Test helper: emulate a message emitted by the real worker.
  emitFromWorker(data) {
    const event = { data }
    for (const listener of [...(this.eventListeners.get('message') ?? [])]) {
      listener(event)
    }
    if (typeof this.onmessage === 'function') {
      this.onmessage({ data })
    }
  }

  terminate() {
    this.terminated = true
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
