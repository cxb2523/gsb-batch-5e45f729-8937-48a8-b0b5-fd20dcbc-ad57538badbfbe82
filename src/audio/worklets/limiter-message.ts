import type { StereoMeterReading } from '../../core/audio-analysis/stereo-metering'

export const LIMITER_PROCESSOR_NAME = 'melodymate-peak-limiter'

export interface LimiterConfigMessage {
  type: 'config'
  ceilingDb: number
  releaseMs: number
}

/**
 * Clears the worklet-side protection statistics and meter window without changing any audio
 * parameter or processing state. Sent when the protection chain is reset so the next telemetry
 * frame cannot carry gain-reduction or sanitized-sample residue from a previous run.
 */
export interface LimiterResetMessage {
  type: 'reset'
}

export type LimiterInboundMessage = LimiterConfigMessage | LimiterResetMessage

export interface LimiterTelemetryMessage {
  type: 'telemetry'
  gainReductionDb: number
  maxGainReductionDb: number
  sanitizedSamples: number
  latencySamples: number
  postProtection: StereoMeterReading
}
