/* SPDX-License-Identifier: AGPL-3.0-or-later
   Copyright (c) 2026 Arnold Wender / Wender Media
   ──────────────────────────────────────────────────────────
   Lifecycle regression specs for the polyphonic voice engine, mapping to the
   performance self-consistency acceptance checks:
     A1 — timbre switch while held retires old voices (no residue)
     A2 — async resource completing after note-off never starts a voice
     A3 — rapid same-pitch re-press/release races produce no ghost/stuck voice
     A4 — hundreds of cycles keep active voices within the polyphony cap
     A5 — the stuck-note watchdog + reaper clear timers and disconnect nodes
   The AudioContext / SoundFont module are doubled with deterministic mocks;
   source 'ended' callbacks are captured so teardown can be flushed manually.
   ────────────────────────────────────────────────────────── */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface MockGainParam {
  value: number
  setValueAtTime: ReturnType<typeof vi.fn>
  linearRampToValueAtTime: ReturnType<typeof vi.fn>
  exponentialRampToValueAtTime: ReturnType<typeof vi.fn>
  cancelScheduledValues: ReturnType<typeof vi.fn>
}

interface MockSourceNode {
  type: string
  frequency: { value: number }
  detune: { value: number }
  playbackRate: { value: number }
  buffer: unknown
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  addEventListener: ReturnType<typeof vi.fn>
}

interface MockFilterNode {
  type: BiquadFilterType
  frequency: { value: number }
  Q: { value: number }
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}

interface MockGainNode {
  gain: MockGainParam
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}

const harness = vi.hoisted(() => {
  const oscillators: MockSourceNode[] = []
  const bufferSources: MockSourceNode[] = []
  const filters: MockFilterNode[] = []
  const gains: MockGainNode[] = []
  const endedCbs: Array<() => void> = []
  let fontImpl: ((...args: unknown[]) => Promise<MockSourceNode>) | null = null

  const makeGainParam = (value: number): MockGainParam => ({
    value,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  })

  const makeSource = (): MockSourceNode => ({
    type: 'sine',
    frequency: { value: 440 },
    detune: { value: 0 },
    playbackRate: { value: 1 },
    buffer: null,
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    addEventListener: vi.fn((_type: string, cb: () => void) => {
      endedCbs.push(cb)
    }),
  })

  const masterGain: MockGainNode = {
    gain: makeGainParam(1),
    connect: vi.fn(),
    disconnect: vi.fn(),
  }

  const ctx = {
    state: 'running' as const,
    currentTime: 10,
    sampleRate: 44100,
    resume: vi.fn().mockResolvedValue(undefined),
    createOscillator: vi.fn(() => {
      const node = makeSource()
      oscillators.push(node)
      return node
    }),
    createBufferSource: vi.fn(() => {
      const node = makeSource()
      bufferSources.push(node)
      return node
    }),
    createGain: vi.fn((): MockGainNode => {
      const node: MockGainNode = {
        gain: makeGainParam(0.25),
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
      gains.push(node)
      return node
    }),
    createBiquadFilter: vi.fn((): MockFilterNode => {
      const node: MockFilterNode = {
        type: 'lowpass',
        frequency: { value: 2000 },
        Q: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
      filters.push(node)
      return node
    }),
    createDelay: vi.fn(() => ({
      delayTime: { value: 0.25 },
      connect: vi.fn(),
    })),
    createWaveShaper: vi.fn(() => ({
      curve: null as Float32Array | null,
      oversample: '2x',
      connect: vi.fn(),
    })),
    createConvolver: vi.fn(() => ({ buffer: null as unknown, connect: vi.fn() })),
    createBuffer: vi.fn((channels: number, length: number) => ({
      getChannelData: vi.fn(() => new Float32Array(length)),
      numberOfChannels: channels,
      length,
    })),
    decodeAudioData: vi.fn().mockResolvedValue({ duration: 1.2 }),
  }

  const getFontBufferSource = vi.fn(async (...args: unknown[]): Promise<MockSourceNode> => {
    if (fontImpl) return fontImpl(...args)
    return ctx.createBufferSource()
  })
  const setSoundfontUrl = vi.fn()

  return {
    ctx,
    masterGain,
    oscillators,
    bufferSources,
    filters,
    gains,
    endedCbs,
    getFontBufferSource,
    setSoundfontUrl,
    setFontImpl: (fn: ((...args: unknown[]) => Promise<MockSourceNode>) | null) => {
      fontImpl = fn
    },
    fireEnded: () => {
      const cbs = endedCbs.splice(0, endedCbs.length)
      for (const cb of cbs) cb()
    },
    reset: () => {
      oscillators.length = 0
      bufferSources.length = 0
      filters.length = 0
      gains.length = 0
      endedCbs.length = 0
      fontImpl = null
      getFontBufferSource.mockClear()
      setSoundfontUrl.mockClear()
    },
  }
})

vi.mock('./context', () => ({
  getSharedContext: () => harness.ctx,
  getMasterGain: () => harness.masterGain,
}))

vi.mock('@strudel/soundfonts', () => ({
  getFontBufferSource: harness.getFontBufferSource,
  setSoundfontUrl: harness.setSoundfontUrl,
}))

import {
  __resetSynthVoiceEngineForTests,
  getActiveVoiceCount,
  getLivePressCount,
  getManagedVoiceCount,
  playSynthNote,
  setVoiceEngineParams,
  stopAllSynthNotes,
  stopSynthNote,
} from './synth-voice-engine'

/** A controllable deferred promise for one asynchronous soundfont load. */
function deferredSource(): {
  promise: Promise<MockSourceNode>
  resolve: (source: MockSourceNode) => void
  source: MockSourceNode
} {
  let resolve!: (source: MockSourceNode) => void
  const source = harness.ctx.createBufferSource() as MockSourceNode
  const promise = new Promise<MockSourceNode>((res) => {
    resolve = res
  })
  return { promise, resolve, source }
}

describe('audio/synth-voice-engine lifecycle (A1–A5)', () => {
  beforeEach(() => {
    vi.useRealTimers()
    __resetSynthVoiceEngineForTests()
    harness.reset()
  })

  afterEach(() => {
    vi.useRealTimers()
    harness.fireEnded()
    __resetSynthVoiceEngineForTests()
  })

  it('A1: switching timbre while holding releases the old voice; later note-off is a no-op for it', () => {
    setVoiceEngineParams({ sound: 'triangle', release: 0.02 })
    playSynthNote(60, 0.8, { hold: true })

    const oldOsc = harness.oscillators[0]
    expect(oldOsc.type).toBe('triangle')
    expect(oldOsc.stop).not.toHaveBeenCalled()
    expect(getActiveVoiceCount()).toBe(1)

    /* Switch to a different source while the key is still held. */
    setVoiceEngineParams({ sound: 'sawtooth' })

    expect(oldOsc.stop).toHaveBeenCalledTimes(1)
    const stoppedAt = oldOsc.stop.mock.calls[0][0] as number
    expect(stoppedAt).toBeCloseTo(10 + 0.02 + 0.02, 2)
    expect(getActiveVoiceCount()).toBe(0)
    expect(getManagedVoiceCount()).toBe(1) // release tail awaiting ended/reaper

    /* Releasing the same key afterwards must not re-trigger or double-stop. */
    stopSynthNote(60)
    expect(oldOsc.stop).toHaveBeenCalledTimes(1)
    expect(getLivePressCount()).toBe(0)

    harness.fireEnded()
    expect(getManagedVoiceCount()).toBe(0)
    expect(oldOsc.disconnect).toHaveBeenCalled()

    /* A fresh press after the switch uses the NEW timbre. */
    playSynthNote(60, 0.8, { hold: true })
    const newOsc = harness.oscillators[1]
    expect(newOsc.type).toBe('sawtooth')
    expect(harness.oscillators).toHaveLength(2)

    stopSynthNote(60)
    expect(newOsc.stop).toHaveBeenCalledTimes(1)
    harness.fireEnded()
    expect(getManagedVoiceCount()).toBe(0)
  })

  it('A1b: filter parameter changes are applied live to held voices', () => {
    setVoiceEngineParams({
      sound: 'sine',
      release: 0.02,
      filterType: 'lpf',
      filterCutoff: 1000,
      filterResonance: 0.2,
    })
    playSynthNote(62, 0.8, { hold: true })
    const filter = harness.filters[harness.filters.length - 1]
    expect(filter.frequency.value).toBe(1000)

    setVoiceEngineParams({ filterType: 'hpf', filterCutoff: 3200, filterResonance: 0.8 })
    expect(filter.type).toBe('highpass')
    expect(filter.frequency.value).toBe(3200)
    expect(filter.Q.value).toBeCloseTo(0.5 + 0.8 * 19.5, 3)

    stopSynthNote(62)
    harness.fireEnded()
  })

  it('A2: a soundfont load that resolves after note-off never starts a voice', async () => {
    const gate = deferredSource()
    harness.setFontImpl(() => gate.promise)
    setVoiceEngineParams({ sound: 'superpiano', release: 0.02 })

    playSynthNote(64, 0.9, { hold: true })
    await vi.waitFor(() => expect(harness.getFontBufferSource).toHaveBeenCalledTimes(1))
    expect(gate.source.start).not.toHaveBeenCalled()

    /* User releases before the resource finishes loading. */
    stopSynthNote(64)
    expect(getLivePressCount()).toBe(0)

    /* Load completes late — the engine must discard and tear the source down. */
    gate.resolve(gate.source)
    await vi.waitFor(() => expect(gate.source.disconnect).toHaveBeenCalled())

    expect(gate.source.start).not.toHaveBeenCalled()
    expect(getActiveVoiceCount()).toBe(0)
    expect(getManagedVoiceCount()).toBe(0)
    expect(getLivePressCount()).toBe(0)
  })

  it('A3: overlapping async loads from rapid same-pitch re-press are all fenced after release', async () => {
    const first = deferredSource()
    const second = deferredSource()
    let call = 0
    harness.setFontImpl(() => {
      call += 1
      return call === 1 ? first.promise : second.promise
    })
    setVoiceEngineParams({ sound: 'superpiano', release: 0.02 })

    playSynthNote(60, 0.8, { hold: true })
    await vi.waitFor(() => expect(harness.getFontBufferSource).toHaveBeenCalledTimes(1))

    stopSynthNote(60)
    playSynthNote(60, 0.8, { hold: true })
    await vi.waitFor(() => expect(harness.getFontBufferSource).toHaveBeenCalledTimes(2))
    expect(getLivePressCount()).toBe(1) // only the newest press is open

    /* Stale first load resolves after the second press started. */
    first.resolve(first.source)
    await vi.waitFor(() => expect(first.source.disconnect).toHaveBeenCalled())
    expect(first.source.start).not.toHaveBeenCalled()
    expect(getManagedVoiceCount()).toBe(0)

    /* Release the second press while its load is still pending, then resolve. */
    stopSynthNote(60)
    expect(getLivePressCount()).toBe(0)
    second.resolve(second.source)
    await vi.waitFor(() => expect(second.source.disconnect).toHaveBeenCalled())
    expect(second.source.start).not.toHaveBeenCalled()

    expect(getActiveVoiceCount()).toBe(0)
    expect(getManagedVoiceCount()).toBe(0)
  })

  it('A3b: 60 rapid synchronous press/release cycles on one pitch leave no residue', async () => {
    setVoiceEngineParams({ sound: 'square', release: 0.01 })
    for (let i = 0; i < 60; i++) {
      playSynthNote(60, 0.8, { hold: true })
      expect(getActiveVoiceCount()).toBe(1)
      stopSynthNote(60)
      expect(getActiveVoiceCount()).toBe(0)
    }
    expect(harness.oscillators).toHaveLength(60)
    for (const osc of harness.oscillators) {
      expect(osc.stop).toHaveBeenCalledTimes(1)
    }

    /* Release-tail reapers (and the captured ended callbacks) reclaim all. */
    harness.fireEnded()
    await vi.waitFor(() => expect(getManagedVoiceCount()).toBe(0), { timeout: 3000 })
    for (const osc of harness.oscillators) {
      expect(osc.disconnect).toHaveBeenCalled()
    }
    expect(getLivePressCount()).toBe(0)
  })

  it('A4: 300 mixed cycles with frequent timbre switches stay bounded and drain completely', async () => {
    const sounds = ['sine', 'sawtooth', 'square', 'triangle'] as const
    setVoiceEngineParams({ sound: 'sine', release: 0.01 })

    let maxActive = 0
    for (let i = 0; i < 300; i++) {
      setVoiceEngineParams({ sound: sounds[i % sounds.length] })
      const note = 48 + (i % 12)
      playSynthNote(note, 0.8, { hold: true })
      maxActive = Math.max(maxActive, getActiveVoiceCount())
      expect(getActiveVoiceCount()).toBeLessThanOrEqual(16)
      stopSynthNote(note)
    }
    expect(maxActive).toBe(1) // paired press/release never overlaps on this path
    expect(harness.oscillators).toHaveLength(300)

    harness.fireEnded()
    await vi.waitFor(() => expect(getManagedVoiceCount()).toBe(0), { timeout: 5000 })
    expect(getLivePressCount()).toBe(0)
    expect(getActiveVoiceCount()).toBe(0)
    for (const osc of harness.oscillators) {
      expect(osc.disconnect).toHaveBeenCalled()
    }
  })

  it('A4b: 20 simultaneously held notes cap active voices at MAX_POLYPHONY and steal oldest', () => {
    setVoiceEngineParams({ sound: 'sine', release: 0.02 })
    for (let note = 48; note <= 67; note++) {
      playSynthNote(note, 0.8, { hold: true })
      expect(getActiveVoiceCount()).toBeLessThanOrEqual(16)
    }
    expect(getActiveVoiceCount()).toBe(16)
    expect(harness.oscillators).toHaveLength(20)

    /* Oldest four notes (48..51) were stolen to make room; their sources were
     * stopped with the fast steal release. The rest remain held. */
    expect(harness.oscillators[0].stop).toHaveBeenCalledTimes(1)
    expect(harness.oscillators[1].stop).toHaveBeenCalledTimes(1)
    expect(harness.oscillators[2].stop).toHaveBeenCalledTimes(1)
    expect(harness.oscillators[3].stop).toHaveBeenCalledTimes(1)
    expect(harness.oscillators[4].stop).not.toHaveBeenCalled()
    expect(harness.oscillators[19].stop).not.toHaveBeenCalled()

    stopAllSynthNotes()
    expect(getLivePressCount()).toBe(0)
    harness.fireEnded()
    expect(getManagedVoiceCount()).toBe(0)
    expect(getActiveVoiceCount()).toBe(0)
  })

  it('A5: the 8s stuck-note watchdog releases the voice and the reaper clears all nodes', async () => {
    vi.useFakeTimers()
    setVoiceEngineParams({ sound: 'sine', release: 0.02 })
    playSynthNote(72, 0.8, { hold: true })
    const osc = harness.oscillators[harness.oscillators.length - 1]
    expect(osc.stop).not.toHaveBeenCalled()

    /* Watchdog fires after STUCK_NOTE_TIMEOUT_MS even without a note-off. */
    await vi.advanceTimersByTimeAsync(8000)
    expect(osc.stop).toHaveBeenCalledTimes(1)

    /* The release-tail reaper then tears the graph down. */
    await vi.advanceTimersByTimeAsync(300)
    expect(getManagedVoiceCount()).toBe(0)
    expect(osc.disconnect).toHaveBeenCalled()

    vi.useRealTimers()
  })

  it('stopAllSynthNotes fences pending async loads and releases held voices', async () => {
    const gate = deferredSource()
    harness.setFontImpl(() => gate.promise)
    setVoiceEngineParams({ sound: 'gm_piano', release: 0.02 })
    playSynthNote(60, 0.8, { hold: true })
    await vi.waitFor(() => expect(harness.getFontBufferSource).toHaveBeenCalled())

    stopAllSynthNotes()
    expect(getLivePressCount()).toBe(0)

    gate.resolve(gate.source)
    await vi.waitFor(() => expect(gate.source.disconnect).toHaveBeenCalled())
    expect(gate.source.start).not.toHaveBeenCalled()
    expect(getManagedVoiceCount()).toBe(0)
  })
})
