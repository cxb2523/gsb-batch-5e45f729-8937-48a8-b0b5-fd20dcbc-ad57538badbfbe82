import { describe, expect, it } from 'vitest'
import {
  createCeilingClipCurve,
  DEFAULT_LIMITER_RELEASE_MS,
  LIMITER_CEILING_TOLERANCE,
  lookaheadMsToSamples,
  PeakLimiter
} from '@/core/audio-dsp/peak-limiter'
import { decibelsToGain } from '@/core/audio/gain-staging'

const SAMPLE_RATE = 48000
const CEILING = decibelsToGain(-1)

function process(left: Float32Array, right?: Float32Array, limiter?: PeakLimiter): [Float32Array, Float32Array] {
  const engine = limiter ?? new PeakLimiter({ sampleRate: SAMPLE_RATE })
  const outLeft = new Float32Array(left.length)
  const outRight = new Float32Array((right ?? left).length)
  engine.process(left, right ?? left, outLeft, outRight)
  return [outLeft, outRight]
}

function peakOf(...channels: Float32Array[]): number {
  let peak = 0
  for (const channel of channels) {
    for (const sample of channel) peak = Math.max(peak, Math.abs(sample))
  }
  return peak
}

describe('PeakLimiter ceiling', () => {
  it('passes silence through unchanged with zero reduction and no faults', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const [left, right] = process(new Float32Array(512), undefined, limiter)

    expect(peakOf(left, right)).toBe(0)
    const report = limiter.getReport()
    expect(report.gainReductionDb).toBe(0)
    expect(report.sanitizedSamples).toBe(0)
  })

  it('bounds an impulse that is far above the ceiling', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const input = new Float32Array(2048)
    input[100] = 12
    const [left, right] = process(input, input, limiter)

    expect(peakOf(left, right)).toBeLessThanOrEqual(CEILING + LIMITER_CEILING_TOLERANCE)
    expect(peakOf(left, right)).toBeGreaterThan(CEILING * 0.99)
    expect(limiter.getReport().gainReductionDb).toBeGreaterThan(20)
  })

  it('bounds a sustained overload and reports continuous reduction', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const input = new Float32Array(9600)
    input.fill(2)
    const [left, right] = process(input, input, limiter)

    expect(peakOf(left, right)).toBeLessThanOrEqual(CEILING + LIMITER_CEILING_TOLERANCE)
    expect(limiter.getReport().gainReductionDb).toBeGreaterThan(5)
  })

  it('bounds high-frequency full-scale alternation', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const input = new Float32Array(4096)
    for (let index = 0; index < input.length; index += 1) input[index] = index % 2 === 0 ? 1.4 : -1.4
    const [left, right] = process(input, input, limiter)

    expect(peakOf(left, right)).toBeLessThanOrEqual(CEILING + LIMITER_CEILING_TOLERANCE)
  })

  it('holds the ceiling for a correlated stereo overload', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const input = new Float32Array(4800)
    input.fill(3)
    const [left, right] = process(input, input, limiter)

    expect(peakOf(left, right)).toBeLessThanOrEqual(CEILING + LIMITER_CEILING_TOLERANCE)
    for (let index = 0; index < left.length; index += 1) {
      expect(Math.abs(left[index] - right[index])).toBeLessThan(1e-9)
    }
  })

  it('links gain across channels so the stereo balance is preserved', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const length = 4096
    const left = new Float32Array(length)
    const right = new Float32Array(length)
    for (let index = 0; index < length; index += 1) {
      left[index] = 1.5
      right[index] = 0.75
    }
    const [outLeft, outRight] = process(left, right, limiter)

    expect(peakOf(outLeft)).toBeLessThanOrEqual(CEILING + LIMITER_CEILING_TOLERANCE)
    const settledLeft = outLeft[length - 1]
    const settledRight = outRight[length - 1]
    expect(settledLeft / settledRight).toBeCloseTo(2, 5)
    expect(settledLeft).toBeGreaterThan(0)
  })

  it('sanitizes non-finite samples and counts them without leaking NaN', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const left = new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, 1.2, 0])
    const right = new Float32Array([0, Number.NEGATIVE_INFINITY, 0, 0])
    const [outLeft, outRight] = process(left, right, limiter)

    for (const sample of [...outLeft, ...outRight]) expect(Number.isFinite(sample)).toBe(true)
    expect(limiter.getReport().sanitizedSamples).toBe(3)
    expect(peakOf(outLeft, outRight)).toBeLessThanOrEqual(CEILING + LIMITER_CEILING_TOLERANCE)
  })
})

describe('PeakLimiter timing and settings', () => {
  it('delays the signal by the configured lookahead', () => {
    const lookaheadMs = 2
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE, lookaheadMs })
    const latency = lookaheadMsToSamples(lookaheadMs, SAMPLE_RATE)
    expect(limiter.latencySamples).toBe(latency)
    expect(limiter.getLatencySeconds()).toBeCloseTo(latency / SAMPLE_RATE, 12)

    const input = new Float32Array(1024)
    input[10] = 0.5
    const [left] = process(input, undefined, limiter)

    expect(left[10 + latency]).toBeCloseTo(0.5, 6)
    expect(left[10]).toBeCloseTo(0, 9)
  })

  it('recovers to unity after an overload within a bounded release', () => {
    const releaseMs = 20
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE, releaseMs })
    const overload = new Float32Array(2000)
    overload.fill(2)
    process(overload, undefined, limiter)

    const quiet = new Float32Array(SAMPLE_RATE)
    quiet.fill(0.1)
    const [left] = process(quiet, undefined, limiter)

    // One-pole recovery: after several time constants the small signal is essentially untouched.
    expect(left[left.length - 1]).toBeCloseTo(0.1, 2)
  })

  it('applies a lowered ceiling immediately and raises it without a jump', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE, ceilingDb: 0 })
    const overload = new Float32Array(4800)
    overload.fill(1)

    limiter.setCeilingDb(-12)
    const [lowered] = process(overload, undefined, limiter)
    const loweredCeiling = decibelsToGain(-12)
    expect(peakOf(lowered)).toBeLessThanOrEqual(loweredCeiling + LIMITER_CEILING_TOLERANCE)

    limiter.setCeilingDb(0)
    const short = new Float32Array(64)
    short.fill(1)
    const [raised] = process(short, undefined, limiter)
    // The first sample after raising must not jump straight back to unity ceiling.
    expect(raised[0]).toBeLessThan(1)
  })

  it('re-bounds samples already buffered in the lookahead delay when the ceiling drops', () => {
    // With a 0 dB ceiling the loud block passes at unity and the gain follower fully recovers,
    // so the only thing still holding those amplitudes is the lookahead delay line.
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE, ceilingDb: 0, releaseMs: 10 })
    const loud = new Float32Array(512)
    loud.fill(0.95)
    const loudOut = new Float32Array(512)
    limiter.process(loud, loud, loudOut, loudOut)
    expect(peakOf(loudOut)).toBeCloseTo(0.95, 5)

    // Silence at the input: every emitted sample now comes from the preallocated delay line.
    limiter.setCeilingDb(-12)
    const silence = new Float32Array(512)
    const drained = new Float32Array(512)
    limiter.process(silence, silence, drained, drained)

    const loweredCeiling = decibelsToGain(-12)
    expect(peakOf(drained)).toBeLessThanOrEqual(loweredCeiling + LIMITER_CEILING_TOLERANCE)
    // The stale entries must still be audible (attenuated, not muted) and remain finite.
    let audible = 0
    for (const sample of drained) {
      expect(Number.isFinite(sample)).toBe(true)
      if (Math.abs(sample) > 1e-4) audible += 1
    }
    expect(audible).toBeGreaterThan(0)
  })

  it('never exceeds the ceiling in force under rapid alternating ceiling changes', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE, ceilingDb: -1, releaseMs: 10 })
    const block = new Float32Array(256)
    block.fill(2)
    const out = new Float32Array(256)

    for (let iteration = 0; iteration < 400; iteration += 1) {
      const ceilingDb = iteration % 2 === 0 ? -18 : -1
      limiter.setCeilingDb(ceilingDb)
      const ceilingLinear = decibelsToGain(ceilingDb)
      limiter.process(block, block, out, out)
      expect(peakOf(out)).toBeLessThanOrEqual(ceilingLinear + LIMITER_CEILING_TOLERANCE)
    }
  })

  it('keeps the no-lookahead path bounded when the ceiling is lowered mid-stream', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE, ceilingDb: 0, lookaheadMs: 0 })
    expect(limiter.latencySamples).toBe(0)
    const loud = new Float32Array(256)
    loud.fill(1.4)
    const first = new Float32Array(256)
    limiter.process(loud, loud, first, first)
    expect(peakOf(first)).toBeCloseTo(1, 5)

    limiter.setCeilingDb(-6)
    const second = new Float32Array(256)
    limiter.process(loud, loud, second, second)
    expect(peakOf(second)).toBeLessThanOrEqual(decibelsToGain(-6) + LIMITER_CEILING_TOLERANCE)
  })

  it('converges release recovery at the newly swapped release coefficient', () => {
    function drive(releaseMs: number): PeakLimiter {
      const engine = new PeakLimiter({ sampleRate: SAMPLE_RATE, releaseMs })
      const hit = new Float32Array(256)
      hit.fill(4)
      const out = new Float32Array(256)
      engine.process(hit, hit, out, out)
      const quiet = new Float32Array(2048)
      quiet.fill(0.05)
      engine.process(quiet, quiet, out, out)
      return engine
    }

    const nowSlow = drive(10)
    nowSlow.setReleaseMs(1000)
    const nowFast = drive(1000)
    nowFast.setReleaseMs(10)

    const quiet = new Float32Array(2048)
    quiet.fill(0.05)
    const slowOut = new Float32Array(2048)
    const fastOut = new Float32Array(2048)
    nowSlow.process(quiet, quiet, slowOut, slowOut)
    nowFast.process(quiet, quiet, fastOut, fastOut)

    // After swapping, the engine now using the fast release recovers much further toward unity.
    const slowRecovery = slowOut[slowOut.length - 1] / 0.05
    const fastRecovery = fastOut[fastOut.length - 1] / 0.05
    expect(fastRecovery).toBeGreaterThan(slowRecovery * 1.5)
    expect(fastRecovery).toBeGreaterThan(0.9)
    expect(slowRecovery).toBeLessThan(0.7)
  })

  it('clears only telemetry in resetTelemetry while preserving audio state', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE, ceilingDb: -6 })
    const overload = new Float32Array(4096)
    overload.fill(6)
    const out = new Float32Array(4096)
    limiter.process(overload, overload, out, out)
    expect(limiter.getReport().maxGainReductionDb).toBeGreaterThan(10)
    expect(limiter.getReport().gainReductionDb).toBeGreaterThan(10)

    limiter.resetTelemetry()
    const cleared = limiter.getReport()
    expect(cleared.gainReductionDb).toBe(0)
    expect(cleared.maxGainReductionDb).toBe(0)
    expect(cleared.sanitizedSamples).toBe(0)
    expect(cleared.outputPeak).toBe(0)
    // Parameters and the ceiling are untouched by a telemetry-only reset.
    expect(limiter.getCeilingDb()).toBeCloseTo(-6, 10)
    expect(limiter.getReleaseMs()).toBe(DEFAULT_LIMITER_RELEASE_MS)

    // Processing keeps working and re-accumulates fresh statistics.
    limiter.process(overload, overload, out, out)
    expect(limiter.getReport().gainReductionDb).toBeGreaterThan(10)
  })

  it('stays finite and bounded through thousands of rapid parameter changes', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const blockSize = 128
    const input = new Float32Array(blockSize)
    const out = new Float32Array(blockSize)

    for (let block = 0; block < 3000; block += 1) {
      limiter.setCeilingDb((block % 3) * -6) // 0, -6, -12 dB rotation
      limiter.setReleaseMs(10 + (block % 10) * 50)
      for (let frame = 0; frame < blockSize; frame += 1) {
        input[frame] = Math.sin((block * blockSize + frame) * 0.13) * (block % 7 === 0 ? 5 : 0.6)
      }
      limiter.process(input, input, out, out)
      const ceilingLinear = decibelsToGain((block % 3) * -6)
      for (const sample of out) {
        expect(Number.isFinite(sample)).toBe(true)
        expect(Math.abs(sample)).toBeLessThanOrEqual(ceilingLinear + LIMITER_CEILING_TOLERANCE)
      }
    }
  })

  it('reports latency, output peak and maximum reduction', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE, lookaheadMs: 3 })
    const input = new Float32Array(4096)
    input.fill(4)
    process(input, undefined, limiter)

    const report = limiter.getReport()
    expect(report.latencySamples).toBe(lookaheadMsToSamples(3, SAMPLE_RATE))
    expect(report.latencyMs).toBeCloseTo(limiter.getLatencySeconds() * 1000, 9)
    expect(report.outputPeak).toBeLessThanOrEqual(CEILING + LIMITER_CEILING_TOLERANCE)
    expect(report.maxGainReductionDb).toBeGreaterThan(report.gainReductionDb - 1e-9)

    limiter.resetReport()
    expect(limiter.getReport().gainReductionDb).toBe(0)
    expect(limiter.getReport().outputPeak).toBe(0)
  })

  it('resets all state back to unity', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const input = new Float32Array(2048)
    input.fill(5)
    process(input, undefined, limiter)
    limiter.reset()

    const [left] = process(new Float32Array(512), undefined, limiter)
    expect(peakOf(left)).toBe(0)
    expect(limiter.getReport().maxGainReductionDb).toBe(0)
    expect(limiter.getReport().sanitizedSamples).toBe(0)
  })

  it('maintains ceiling when sample index crosses 32-bit signed boundary (2^31 - 1)', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    // Simulate long-running session reaching 2^31 - 1 frames
    ;(limiter as unknown as { sampleIndex: number }).sampleIndex = 2147483645

    const overload = new Float32Array(512)
    overload.fill(3)
    const [left, right] = process(overload, overload, limiter)

    expect(peakOf(left, right)).toBeLessThanOrEqual(CEILING + LIMITER_CEILING_TOLERANCE)
    expect(limiter.getReport().gainReductionDb).toBeGreaterThan(5)
  })

  it('runs continuously for 100,000 frames without NaNs or zero-locking', () => {
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const blockSize = 128
    const inL = new Float32Array(blockSize)
    const inR = new Float32Array(blockSize)
    const outL = new Float32Array(blockSize)
    const outR = new Float32Array(blockSize)

    let nonZeroOutputs = 0
    for (let block = 0; block < 1000; block++) {
      for (let i = 0; i < blockSize; i++) {
        // Musical signal alternating between silence, notes, and loud peaks
        inL[i] = Math.sin((block * blockSize + i) * 0.1) * (block % 10 === 0 ? 3 : 0.5)
        inR[i] = Math.cos((block * blockSize + i) * 0.1) * (block % 10 === 0 ? 3 : 0.5)
      }
      limiter.process(inL, inR, outL, outR, blockSize)
      for (let i = 0; i < blockSize; i++) {
        expect(Number.isFinite(outL[i])).toBe(true)
        expect(Number.isFinite(outR[i])).toBe(true)
        if (Math.abs(outL[i]) > 0.01) nonZeroOutputs++
      }
    }
    expect(nonZeroOutputs).toBeGreaterThan(50000)
  })

  it('survives a multi-minute soak with constant parameter churn and telemetry resets', () => {
    // ~3 minutes at 48 kHz, rendered in 128-frame blocks like the AudioWorklet path.
    const totalFrames = SAMPLE_RATE * 60 * 3
    const blockSize = 128
    const limiter = new PeakLimiter({ sampleRate: SAMPLE_RATE })
    const inL = new Float32Array(blockSize)
    const inR = new Float32Array(blockSize)
    const outL = new Float32Array(blockSize)
    const outR = new Float32Array(blockSize)

    const ceilings = [0, -3, -6, -12, -18, -24]
    const releases = [10, 40, 80, 250, 600, 1000]
    let nonFiniteCount = 0
    let overshootCount = 0
    let nonZeroOutputs = 0
    let blocks = 0

    for (let frameOffset = 0; frameOffset < totalFrames; frameOffset += blockSize) {
      const ceilingDb = ceilings[blocks % ceilings.length]
      const ceilingLinear = decibelsToGain(ceilingDb)
      limiter.setCeilingDb(ceilingDb)
      limiter.setReleaseMs(releases[(blocks * 7) % releases.length])

      for (let frame = 0; frame < blockSize; frame += 1) {
        const absoluteFrame = frameOffset + frame
        const amplitude = blocks % 9 === 0 ? 4 : 0.4
        inL[frame] = Math.sin(absoluteFrame * 0.07) * amplitude
        inR[frame] = Math.cos(absoluteFrame * 0.11) * amplitude
      }

      limiter.process(inL, inR, outL, outR, blockSize)
      for (let frame = 0; frame < blockSize; frame += 1) {
        if (!Number.isFinite(outL[frame]) || !Number.isFinite(outR[frame])) nonFiniteCount += 1
        if (Math.abs(outL[frame]) > ceilingLinear + LIMITER_CEILING_TOLERANCE) overshootCount += 1
        if (Math.abs(outR[frame]) > ceilingLinear + LIMITER_CEILING_TOLERANCE) overshootCount += 1
        if (Math.abs(outL[frame]) > 1e-4 || Math.abs(outR[frame]) > 1e-4) nonZeroOutputs += 1
      }

      // Simulate UI-driven telemetry resets at irregular intervals; audio must keep flowing.
      if (blocks % 37 === 0) limiter.resetTelemetry()
      blocks += 1
    }

    expect(nonFiniteCount).toBe(0)
    expect(overshootCount).toBe(0)
    // No silence lock: the overwhelming majority of samples on a driven signal stay audible.
    expect(nonZeroOutputs).toBeGreaterThan(totalFrames * 0.5)
    expect(limiter.getReport()).toBeDefined()
  })
})

describe('limiter helpers', () => {
  it('maps lookahead milliseconds to samples and clamps the range', () => {
    expect(lookaheadMsToSamples(2, 48000)).toBe(96)
    expect(lookaheadMsToSamples(2, 44100)).toBe(88)
    expect(lookaheadMsToSamples(-5, 48000)).toBe(0)
    expect(lookaheadMsToSamples(1000, 48000)).toBe(lookaheadMsToSamples(20, 48000))
    expect(lookaheadMsToSamples(2, 0)).toBe(96)
  })

  it('builds a hard ceiling clip curve bounded by the ceiling', () => {
    const ceiling = decibelsToGain(-1)
    const curve = createCeilingClipCurve(ceiling, 257)
    for (const value of curve) {
      expect(Math.abs(value)).toBeLessThanOrEqual(ceiling + 1e-9)
    }
    expect(curve[0]).toBeCloseTo(-ceiling, 6)
    expect(curve[curve.length - 1]).toBeCloseTo(ceiling, 6)
    expect(curve[(curve.length - 1) / 2]).toBeCloseTo(0, 6)
  })
})
