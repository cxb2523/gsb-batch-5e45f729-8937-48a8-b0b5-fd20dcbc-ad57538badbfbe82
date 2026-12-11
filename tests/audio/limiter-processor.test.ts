import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decibelsToGain } from '@/core/audio/gain-staging'
import { LIMITER_CEILING_TOLERANCE } from '@/core/audio-dsp/peak-limiter'
import type { LimiterInboundMessage, LimiterTelemetryMessage } from '@/audio/worklets/limiter-message'

const SAMPLE_RATE = 48000

type ProcessorConstructor = new () => {
  port: {
    onmessage: ((event: MessageEvent<LimiterInboundMessage>) => void) | null
    postMessage: (message: LimiterTelemetryMessage) => void
  }
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean
}

interface ProcessorInstance {
  port: {
    onmessage: ((event: MessageEvent<LimiterInboundMessage>) => void) | null
    postMessage: ReturnType<typeof vi.fn>
  }
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean
}

const registerProcessor = vi.fn()
let processorConstructor: ProcessorConstructor | null = null

class MockAudioWorkletProcessor {
  port: {
    onmessage: ((event: MessageEvent<LimiterInboundMessage>) => void) | null
    postMessage: ReturnType<typeof vi.fn>
  }

  constructor() {
    this.port = { onmessage: null, postMessage: vi.fn() }
  }
}

vi.stubGlobal('AudioWorkletProcessor', MockAudioWorkletProcessor)
vi.stubGlobal('registerProcessor', (name: string, processor: ProcessorConstructor) => {
  registerProcessor(name, processor)
  processorConstructor = processor
})
vi.stubGlobal('sampleRate', SAMPLE_RATE)

await import('@/audio/worklets/limiter-processor')

function createProcessor(): ProcessorInstance {
  if (!processorConstructor) throw new Error('limiter processor never registered')
  return new processorConstructor() as unknown as ProcessorInstance
}

function stereoBlock(fill: (frame: number) => number, frameCount = 128): Float32Array[][] {
  const left = new Float32Array(frameCount)
  const right = new Float32Array(frameCount)
  for (let frame = 0; frame < frameCount; frame += 1) {
    left[frame] = fill(frame)
    right[frame] = fill(frame)
  }
  return [[left, right]]
}

function outputBlock(frameCount = 128): Float32Array[][] {
  return [[new Float32Array(frameCount), new Float32Array(frameCount)]]
}

function peakOf(block: Float32Array[][]): number {
  let peak = 0
  for (const channel of block[0]) for (const sample of channel) peak = Math.max(peak, Math.abs(sample))
  return peak
}

function drainTelemetry(processor: ProcessorInstance): LimiterTelemetryMessage[] {
  return processor.port.postMessage.mock.calls
    .map((call) => call[0] as LimiterTelemetryMessage)
    .filter((message) => message.type === 'telemetry')
}

describe('PeakLimiterProcessor hot parameter updates', () => {
  // Each test gets fresh per-instance port mocks; module-level registration state is preserved.
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('registers under the shared processor name and keeps processing alive', () => {
    expect(processorConstructor).not.toBeNull()
    const processor = createProcessor()
    const inputs = stereoBlock(() => 0.5)
    const outputs = outputBlock()
    expect(processor.process(inputs, outputs)).toBe(true)
    // The 2 ms lookahead delays the stream, but a sub-ceiling signal passes through unattenuated.
    expect(outputs[0][0][127]).toBeCloseTo(0.5, 5)
  })

  it('applies a ceiling config before the next process block and bounds the output', () => {
    const processor = createProcessor()
    processor.port.onmessage?.({
      data: { type: 'config', ceilingDb: -12, releaseMs: 80 }
    } as MessageEvent<LimiterInboundMessage>)

    const outputs = outputBlock()
    processor.process(
      stereoBlock(() => 2),
      outputs
    )

    expect(peakOf(outputs)).toBeLessThanOrEqual(decibelsToGain(-12) + LIMITER_CEILING_TOLERANCE)
  })

  it('bounds stale lookahead-buffered samples immediately after the ceiling is lowered', () => {
    const processor = createProcessor()
    const process = (inputs: Float32Array[][], outputs: Float32Array[][]) => processor.process(inputs, outputs)

    // Unity ceiling: loud material passes at full amplitude into the delay line.
    processor.port.onmessage?.({
      data: { type: 'config', ceilingDb: 0, releaseMs: 10 }
    } as MessageEvent<LimiterInboundMessage>)
    process(
      stereoBlock(() => 0.95, 256),
      outputBlock(256)
    )
    process(
      stereoBlock(() => 0, 2048),
      outputBlock(2048)
    )

    // Drop the ceiling, then emit only silence: the delay line still holds loud samples.
    processor.port.onmessage?.({
      data: { type: 'config', ceilingDb: -12, releaseMs: 10 }
    } as MessageEvent<LimiterInboundMessage>)
    const outputs = outputBlock(256)
    process(
      stereoBlock(() => 0, 256),
      outputs
    )

    expect(peakOf(outputs)).toBeLessThanOrEqual(decibelsToGain(-12) + LIMITER_CEILING_TOLERANCE)
  })

  it('reports telemetry at ~25 Hz windows and restarts each window cleanly', () => {
    const processor = createProcessor()
    const process = (inputs: Float32Array[][], outputs: Float32Array[][]) => processor.process(inputs, outputs)

    const reportInterval = Math.floor(SAMPLE_RATE / 25)
    const blocks = Math.ceil(reportInterval / 128) + 1
    for (let block = 0; block < blocks; block += 1) {
      process(
        stereoBlock(() => 3),
        outputBlock()
      )
    }

    const reports = drainTelemetry(processor)
    expect(reports.length).toBeGreaterThan(0)
    for (const report of reports) {
      expect(report.gainReductionDb).toBeGreaterThan(0)
      expect(report.postProtection.frames).toBeGreaterThan(0)
      expect(report.postProtection.leftPeakDb).toBeLessThanOrEqual(-0.9)
    }
  })

  it('clears worklet telemetry on a reset message without disrupting audio output', () => {
    const processor = createProcessor()
    const process = (inputs: Float32Array[][], outputs: Float32Array[][]) => processor.process(inputs, outputs)

    const reportInterval = Math.floor(SAMPLE_RATE / 25)
    const blocks = Math.ceil(reportInterval / 128) + 1
    for (let block = 0; block < blocks; block += 1) {
      process(
        stereoBlock(() => 4),
        outputBlock()
      )
    }
    expect(drainTelemetry(processor).length).toBeGreaterThan(0)

    // Let the gain follower fully recover (several 80 ms release time constants) before reset.
    const recoveryBlocks = Math.ceil(SAMPLE_RATE / 128)
    for (let block = 0; block < recoveryBlocks; block += 1) {
      process(
        stereoBlock(() => 0),
        outputBlock()
      )
    }
    processor.port.postMessage.mockClear()

    processor.port.onmessage?.({ data: { type: 'reset' } } as MessageEvent<LimiterInboundMessage>)

    // Every post-reset window observed only silence: it must report zero reduction and no
    // leftover peak, proving the reset dropped both lifetime and windowed statistics.
    const silentBlocks = Math.ceil((reportInterval * 2) / 128) + 2
    for (let block = 0; block < silentBlocks; block += 1) {
      process(
        stereoBlock(() => 0),
        outputBlock()
      )
    }
    const reports = drainTelemetry(processor)
    expect(reports.length).toBeGreaterThan(1)
    for (const report of reports) {
      // A one-pole follower only approaches unity asymptotically; accept sub-0.001 dB residue.
      expect(report.gainReductionDb).toBeLessThan(0.001)
      expect(report.maxGainReductionDb).toBeLessThan(0.001)
      expect(report.sanitizedSamples).toBe(0)
      expect(report.postProtection.leftPeakDb).toBe(-Infinity)
    }

    // Audio still flows after the reset and limiting still engages on new overloads.
    const outputs = outputBlock()
    process(
      stereoBlock(() => 2),
      outputs
    )
    expect(peakOf(outputs)).toBeLessThanOrEqual(decibelsToGain(-1) + LIMITER_CEILING_TOLERANCE)
  })

  it('never emits non-finite samples under rapid config churn', () => {
    const processor = createProcessor()
    const process = (inputs: Float32Array[][], outputs: Float32Array[][]) => processor.process(inputs, outputs)

    for (let block = 0; block < 400; block += 1) {
      processor.port.onmessage?.({
        data: { type: 'config', ceilingDb: (block % 3) * -6, releaseMs: 10 + (block % 9) * 80 }
      } as MessageEvent<LimiterInboundMessage>)
      const outputs = outputBlock(128)
      process(
        stereoBlock((frame) => Math.sin((block * 128 + frame) * 0.2) * (block % 5 === 0 ? 6 : 0.4), 128),
        outputs
      )
      for (const channel of outputs[0]) {
        for (const sample of channel) expect(Number.isFinite(sample)).toBe(true)
      }
    }
  })
})
