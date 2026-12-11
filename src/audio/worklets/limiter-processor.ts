import {
  accumulateStereoSamples,
  createStereoMeterMeasurements,
  resetStereoMeterMeasurements,
  toStereoMeterReading
} from '../../core/audio-analysis/stereo-metering'
import { PeakLimiter } from '../../core/audio-dsp/peak-limiter'
import { LIMITER_PROCESSOR_NAME, type LimiterInboundMessage, type LimiterTelemetryMessage } from './limiter-message'

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort
}

declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void
declare const sampleRate: number

class PeakLimiterProcessor extends AudioWorkletProcessor {
  private readonly limiter = new PeakLimiter({ sampleRate })
  // Allocated once and reset in place at every report boundary: no per-window allocation.
  private measurements = createStereoMeterMeasurements()
  private framesSinceReport = 0
  private readonly reportInterval = Math.max(1, Math.floor(sampleRate / 25))

  constructor() {
    super()
    this.port.onmessage = (event: MessageEvent<LimiterInboundMessage>) => {
      const message = event.data
      if (message?.type === 'config') {
        // Both setters are plain scalar updates: they take effect on the next process() sample,
        // with no queuing delay beyond the message hop and no per-sample allocation.
        this.limiter.setCeilingDb(message.ceilingDb)
        this.limiter.setReleaseMs(message.releaseMs)
      } else if (message?.type === 'reset') {
        // Drop every statistic from the previous run but keep the audio path running untouched.
        this.limiter.resetTelemetry()
        resetStereoMeterMeasurements(this.measurements)
        this.framesSinceReport = 0
      }
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0] ?? []
    const output = outputs[0] ?? []
    const frameCount = output[0]?.length ?? 0
    if (frameCount === 0) return true

    const inputLeft = input[0]?.length ? input[0] : undefined
    const inputRight = input[1]?.length ? input[1] : undefined

    const outputLeft = output[0]
    const outputRight = output[1] ?? outputLeft

    this.limiter.process(inputLeft, inputRight, outputLeft, outputRight, frameCount)
    for (let channel = 2; channel < output.length; channel += 1) output[channel].fill(0)

    accumulateStereoSamples(this.measurements, outputLeft, outputRight)
    this.framesSinceReport += frameCount
    if (this.framesSinceReport >= this.reportInterval) {
      const report = this.limiter.getReport()
      const message: LimiterTelemetryMessage = {
        type: 'telemetry',
        gainReductionDb: report.gainReductionDb,
        maxGainReductionDb: report.maxGainReductionDb,
        sanitizedSamples: report.sanitizedSamples,
        latencySamples: report.latencySamples,
        postProtection: toStereoMeterReading(this.measurements)
      }
      this.port.postMessage(message)
      this.limiter.resetReport()
      // Reuse the preallocated accumulator: telemetry must not allocate per report window.
      resetStereoMeterMeasurements(this.measurements)
      this.framesSinceReport = 0
    }
    return true
  }
}

registerProcessor(LIMITER_PROCESSOR_NAME, PeakLimiterProcessor)
