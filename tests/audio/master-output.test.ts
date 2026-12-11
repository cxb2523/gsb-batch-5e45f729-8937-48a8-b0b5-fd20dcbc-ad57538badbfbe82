import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decibelsToGain } from '@/core/audio/gain-staging'
import { DEFAULT_LIMITER_CEILING_DB, lookaheadMsToSamples } from '@/core/audio-dsp/peak-limiter'
import { LIMITER_PROCESSOR_NAME, type LimiterTelemetryMessage } from '@/audio/worklets/limiter-message'

const { MockGain } = vi.hoisted(() => {
  class MockGain {
    input = { connect: vi.fn() }
    connect = vi.fn()
    disconnect = vi.fn()
    dispose = vi.fn()
    toDestination = vi.fn()
    gain = { rampTo: vi.fn(), value: 1 }
  }
  return { MockGain }
})

vi.mock('tone', () => ({
  Gain: MockGain,
  getContext: vi.fn(() => ({ rawContext: undefined, state: 'running' }))
}))

import { MasterOutput } from '@/audio/mixer/master-output'

interface FakeWorkletNode {
  port: {
    onmessage: ((event: MessageEvent<LimiterTelemetryMessage>) => void) | null
    postMessage: ReturnType<typeof vi.fn>
  }
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  context: unknown
  name: string
}

let workletInstances: FakeWorkletNode[] = []

class FakeAudioWorkletNode implements FakeWorkletNode {
  port = { onmessage: null as FakeWorkletNode['port']['onmessage'], postMessage: vi.fn() }
  connect = vi.fn()
  disconnect = vi.fn()
  context: unknown
  name: string

  constructor(context: unknown, name: string, _options?: AudioWorkletNodeOptions) {
    this.context = context
    this.name = name
    workletInstances.push(this)
  }
}

function createContext(options: { failModule?: boolean; usableFallback?: boolean } = {}): BaseAudioContext {
  const context: Record<string, unknown> = {
    sampleRate: 48000,
    audioWorklet: {
      addModule: options.failModule
        ? vi.fn().mockRejectedValue(new Error('worklet blocked'))
        : vi.fn().mockResolvedValue(undefined)
    }
  }
  if (options.usableFallback !== false) {
    context.createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
    context.createWaveShaper = vi.fn(() => ({
      curve: null,
      oversample: 'none',
      connect: vi.fn(),
      disconnect: vi.fn()
    }))
  }
  return context as unknown as BaseAudioContext
}

describe('MasterOutput protection runtime', () => {
  beforeEach(() => {
    workletInstances = []
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('installs the limiter worklet as the final stage and reports latency', async () => {
    const output = new MasterOutput()
    const context = createContext()
    const createNode = vi.fn(
      (name: string, options: AudioWorkletNodeOptions) =>
        new FakeAudioWorkletNode(context, name, options) as unknown as AudioWorkletNode
    )

    const ready = await output.initialize(context, createNode)

    expect(ready).toBe(true)
    expect(output.isActive()).toBe(true)
    expect(output.getStatus()).toBe('active')
    expect(output.getError()).toBeNull()
    expect(createNode).toHaveBeenCalledWith(LIMITER_PROCESSOR_NAME, expect.any(Object))

    const node = workletInstances[0]
    expect(node.name).toBe(LIMITER_PROCESSOR_NAME)
    expect(node.port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'config', ceilingDb: DEFAULT_LIMITER_CEILING_DB })
    )

    const snapshot = output.getSnapshot()
    expect(snapshot.latencySamples).toBe(lookaheadMsToSamples(2, 48000))
    expect(snapshot.latencyMs).toBeCloseTo(2, 6)
    expect(output.getLatencySeconds()).toBeCloseTo(0.002, 9)
    expect(snapshot.ceilingDb).toBe(DEFAULT_LIMITER_CEILING_DB)

    output.dispose()
  })

  it('exposes gain reduction and post-protection telemetry from the worklet', async () => {
    const output = new MasterOutput()
    await output.initialize(createContext())
    const node = workletInstances[0]

    const message: LimiterTelemetryMessage = {
      type: 'telemetry',
      gainReductionDb: 3.5,
      maxGainReductionDb: 6.25,
      sanitizedSamples: 4,
      latencySamples: 96,
      postProtection: {
        leftPeakDb: -1,
        rightPeakDb: -1.2,
        leftRmsDb: -12,
        rightRmsDb: -12.4,
        overloadSamples: 0,
        nonFiniteSamples: 0,
        frames: 2048
      }
    }
    node.port.onmessage?.({ data: message } as MessageEvent<LimiterTelemetryMessage>)

    expect(output.getGainReductionDb()).toBe(3.5)
    const snapshot = output.getSnapshot()
    expect(snapshot.maxGainReductionDb).toBe(6.25)
    expect(snapshot.sanitizedSamples).toBe(4)
    expect(snapshot.postProtection?.leftPeakDb).toBe(-1)

    output.resetTelemetry()
    expect(output.getGainReductionDb()).toBe(0)
    expect(output.getSnapshot().postProtection).toBeNull()

    output.dispose()
  })

  it('hot-updates ceiling and release through the worklet and clamps the values', async () => {
    const output = new MasterOutput()
    await output.initialize(createContext())
    const node = workletInstances[0]
    node.port.postMessage.mockClear()

    output.setCeilingDb(-12)
    expect(output.getCeilingDb()).toBe(-12)
    expect(node.port.postMessage).toHaveBeenLastCalledWith({ type: 'config', ceilingDb: -12, releaseMs: 80 })

    output.setReleaseMs(250)
    expect(node.port.postMessage).toHaveBeenLastCalledWith({ type: 'config', ceilingDb: -12, releaseMs: 250 })

    // Out-of-range values are clamped before they ever reach the worklet.
    output.setCeilingDb(-80)
    expect(output.getCeilingDb()).toBe(-24)
    output.setCeilingDb(6)
    expect(output.getCeilingDb()).toBe(0)
    output.setReleaseMs(5)
    expect(node.port.postMessage).toHaveBeenLastCalledWith({ type: 'config', ceilingDb: 0, releaseMs: 10 })

    output.dispose()
  })

  it('updates the fallback clip curve when the ceiling changes without a worklet', async () => {
    const output = new MasterOutput()
    const context = createContext({ failModule: true })
    await output.initialize(context)
    expect(output.getStatus()).toBe('fallback')

    output.setCeilingDb(-12)
    expect(output.getCeilingDb()).toBe(-12)
    const clip = (context.createWaveShaper as ReturnType<typeof vi.fn>).mock.results[0].value as {
      curve: Float32Array
    }
    for (const value of clip.curve) {
      expect(Math.abs(value)).toBeLessThanOrEqual(decibelsToGain(-12) + 1e-9)
    }

    output.dispose()
  })

  it('sends a reset message and clears the main-thread mirror on telemetry reset', async () => {
    const output = new MasterOutput()
    await output.initialize(createContext())
    const node = workletInstances[0]

    node.port.onmessage?.({
      data: {
        type: 'telemetry',
        gainReductionDb: 4,
        maxGainReductionDb: 9,
        sanitizedSamples: 2,
        latencySamples: 96,
        postProtection: {
          leftPeakDb: -1,
          rightPeakDb: -1,
          leftRmsDb: -12,
          rightRmsDb: -12,
          overloadSamples: 0,
          nonFiniteSamples: 0,
          frames: 2048
        }
      }
    } as MessageEvent<LimiterTelemetryMessage>)
    expect(output.getSnapshot().maxGainReductionDb).toBe(9)

    output.resetTelemetry()
    expect(node.port.postMessage).toHaveBeenLastCalledWith({ type: 'reset' })
    expect(output.getGainReductionDb()).toBe(0)
    expect(output.getSnapshot().maxGainReductionDb).toBe(0)
    expect(output.getSnapshot().sanitizedSamples).toBe(0)
    expect(output.getSnapshot().postProtection).toBeNull()

    output.dispose()
  })

  it('mirrors the worklet lifetime maximum instead of accumulating a never-decreasing max', async () => {
    const output = new MasterOutput()
    await output.initialize(createContext())
    const node = workletInstances[0]

    const telemetry = (maxGainReductionDb: number): LimiterTelemetryMessage => ({
      type: 'telemetry',
      gainReductionDb: 1,
      maxGainReductionDb,
      sanitizedSamples: 0,
      latencySamples: 96,
      postProtection: {
        leftPeakDb: -1,
        rightPeakDb: -1,
        leftRmsDb: -12,
        rightRmsDb: -12,
        overloadSamples: 0,
        nonFiniteSamples: 0,
        frames: 2048
      }
    })

    node.port.onmessage?.({ data: telemetry(8) } as MessageEvent<LimiterTelemetryMessage>)
    expect(output.getSnapshot().maxGainReductionDb).toBe(8)
    // After a worklet-side reset the lifetime counter restarts; the main thread must follow it.
    node.port.onmessage?.({ data: telemetry(2) } as MessageEvent<LimiterTelemetryMessage>)
    expect(output.getSnapshot().maxGainReductionDb).toBe(2)

    output.dispose()
  })

  it('marks a visible bounded fallback when the worklet cannot load', async () => {
    const output = new MasterOutput()
    const context = createContext({ failModule: true })

    const ready = await output.initialize(context)

    expect(ready).toBe(false)
    expect(output.isActive()).toBe(false)
    expect(output.getStatus()).toBe('fallback')
    expect(output.getError()).toContain('worklet blocked')
    expect(output.getLatencySeconds()).toBe(0)
    expect(context.createWaveShaper).toHaveBeenCalled()

    const clip = (context.createWaveShaper as ReturnType<typeof vi.fn>).mock.results[0].value as {
      curve: Float32Array
    }
    for (const value of clip.curve) {
      expect(Math.abs(value)).toBeLessThanOrEqual(decibelsToGain(DEFAULT_LIMITER_CEILING_DB) + 1e-9)
    }

    output.dispose()
  })
  it('flags failure instead of silently passing audio when even the fallback is impossible', async () => {
    const output = new MasterOutput()
    const context = createContext({ failModule: true, usableFallback: false })

    const ready = await output.initialize(context)

    expect(ready).toBe(false)
    expect(output.getStatus()).toBe('failed')
    expect(output.getError()).toContain('Fallback protection unavailable')

    output.dispose()
  })
})
