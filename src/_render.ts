/// <reference path="./env.d.ts" />
import { ContextNotReadyError, RenderError, SeslenError } from "./errors.ts"
import type { PlayOptions, RenderOptions, SoundFactory, SoundSource } from "./_types.ts"

/** Safety bounds for offline exports. The renderer normalises caller input
 *  into these ranges so a typo (0 Hz, `-2` channels, `1e9` seconds) can never
 *  crash the runtime, allocate gigabytes or write an invalid WAV header. */
export const RENDER_LIMITS: {
  readonly minSampleRate: number
  readonly maxSampleRate: number
  readonly minChannels: number
  readonly maxChannels: number
  readonly minDurationSeconds: number
  readonly maxDurationSeconds: number
  /** Hard ceiling on the encoded WAV byte size (header + PCM data). */
  readonly maxWavBytes: number
  /** Floor used for ramps that fade towards silence (matches `_player`). */
  readonly fadeFloor: number
  /** Minimum retrigger period when looping a finite synthesised factory.
   *  Keeps tight recipes (e.g. the 5 ms tick) from spawning thousands of
   *  voices, mirroring the playground's retrigger loop floor. */
  readonly factoryLoopMinPeriodSeconds: number
} = {
  minSampleRate: 8000,
  maxSampleRate: 192000,
  minChannels: 1,
  maxChannels: 32,
  minDurationSeconds: 0.01,
  maxDurationSeconds: 600,
  maxWavBytes: 512 * 1024 * 1024,
  fadeFloor: 0.0001,
  factoryLoopMinPeriodSeconds: 0.06,
}

/** Logical state of one live bus, as captured for an offline export. */
export interface RenderBusState {
  volume: number
  muted: boolean
}

/** Snapshot of the live mixer that the offline render must reproduce.
 *  The instance builds this from its master/bus state right before rendering
 *  — the live `AudioContext` graph is never touched, so playback is not
 *  interrupted and no live nodes are created or retained. */
export interface RenderMixState {
  /** Effective master gain (already `0` when master is muted). Default `1`. */
  masterGain?: number
  /** Current volume/mute of buses keyed by name. */
  buses?: Record<string, RenderBusState>
  /** Initial `buses` config from `createSeslen`, used when the requested bus
   *  has never been instantiated on the live context (e.g. render first). */
  initialBuses?: Record<string, { volume?: number; muted?: boolean }>
}

/** Fully normalised render parameters (all values safe to pass to
 *  `OfflineAudioContext` and the WAV encoder). */
export interface NormalizedRenderParams {
  sampleRate: number
  channels: number
  /** Timeline length in seconds after the frame budget is applied. */
  seconds: number
  length: number
}

/** Clamp raw render options into a valid, bounded `OfflineAudioContext`
 *  configuration. Invalid numbers fall back to sensible defaults instead of
 *  throwing from the context constructor or producing a corrupt file. */
export function normalizeRenderParams(raw: RenderOptions = {}): NormalizedRenderParams {
  const sampleRate = normalizeSampleRate(raw.sampleRate ?? 44100)
  const channels = normalizeChannels(raw.channels ?? 2)
  const requestedSeconds = normalizeDuration(raw.durationSeconds ?? 2)

  let length = Math.max(1, Math.floor(requestedSeconds * sampleRate))

  // Bound the PCM payload so extreme duration/rate/channel combinations
  // cannot exceed the WAV 32-bit data size or exhaust memory.
  const bytesPerFrame = channels * 2 // 16-bit PCM
  const maxFrames = Math.max(1, Math.floor((RENDER_LIMITS.maxWavBytes - 44) / bytesPerFrame))
  if (length > maxFrames) length = maxFrames

  return {
    sampleRate,
    channels,
    length,
    seconds: length / sampleRate,
  }
}

function normalizeSampleRate(value: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 44100
  return Math.max(RENDER_LIMITS.minSampleRate, Math.min(RENDER_LIMITS.maxSampleRate, Math.round(n)))
}

function normalizeChannels(value: number): number {
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n)) return 2
  return Math.max(RENDER_LIMITS.minChannels, Math.min(RENDER_LIMITS.maxChannels, n))
}

function normalizeDuration(value: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 2
  return Math.max(RENDER_LIMITS.minDurationSeconds, Math.min(RENDER_LIMITS.maxDurationSeconds, n))
}

/**
 * Render a `SoundSource` to a 16-bit PCM WAV `Blob` via `OfflineAudioContext`.
 *
 * The offline graph mirrors the live `play()` signal chain 1:1:
 *
 *   source / factory recipe → voice gain (gain + fade-in/out envelopes)
 *     → StereoPanner (pan) → named bus gain (current volume/mute)
 *     → master gain (current master volume/mute) → offline destination
 *
 * - Synthesised factories run inside the offline context, so the recipe is
 *   captured exactly; the call-level gain is already applied by the factory
 *   itself (`callGain`), so the outer voice stage stays at unity and only
 *   adds the fade/pan treatment — matching the live factory path.
 * - Buffer/URL sources go through the same gain/fade/pan chain as
 *   `startBuffer`, with native loop / rate / detune / sprite support.
 * - `loop: true` for a finite factory re-triggers the recipe at its measured
 *   span so looped synth sounds stay audible for the whole export window.
 *
 * A fresh context and graph are created per call and disconnected in
 * `finally`; nothing is stored on module or instance state, so repeated
 * exports are independent and do not accumulate resources.
 */
export async function renderToWav(
  source: SoundSource,
  loadBuffer: (url: string, ctx: OfflineAudioContext) => Promise<AudioBuffer>,
  opts: RenderOptions = {},
  mix: RenderMixState = {},
): Promise<unknown> {
  if (typeof OfflineAudioContext === "undefined") {
    throw new ContextNotReadyError("seslen: OfflineAudioContext is not available")
  }

  const params = normalizeRenderParams(opts)
  const offline = createOfflineContext(params)
  let disposeGraph: () => void = () => {}

  try {
    const mixer = buildMixer(offline, mix, opts.bus)
    // Buffer sources own their level in the outer gain (same as startBuffer).
    // Factories apply `opts.gain` inside their recipe via callGain, so the
    // outer stage is unity there to avoid double attenuation.
    const baseGain = typeof source === "function" ? 1 : clamp01(opts.gain ?? 1)
    const chain = buildVoiceChain(offline, mixer.output, opts, params.seconds, baseGain)
    disposeGraph = () => {
      chain.dispose()
      mixer.dispose()
    }

    await wireSource(offline, source, loadBuffer, opts, chain, params.seconds)

    const rendered = await offline.startRendering()
    assertRenderedBuffer(rendered)

    const wav = encodeWav(rendered)
    if (wav.byteLength < 44) {
      throw new RenderError("seslen: WAV encoding produced a truncated file")
    }
    if (typeof Blob === "undefined") {
      throw new SeslenError("seslen: Blob is not available in this runtime")
    }
    return new Blob([wav], { type: "audio/wav" })
  } catch (error) {
    // Library errors (unknown runtime, load/decode failures wrapped by the
    // caller, render errors) keep their recognisable type.
    if (error instanceof SeslenError) throw error
    throw new RenderError(`seslen: WAV export failed: ${errorMessage(error)}`, { cause: error })
  } finally {
    disposeGraph()
  }
}

function createOfflineContext(params: NormalizedRenderParams): OfflineAudioContext {
  try {
    return new OfflineAudioContext(params.channels, params.length, params.sampleRate)
  } catch (cause) {
    throw new RenderError(
      `seslen: OfflineAudioContext constructor rejected ` +
        `(channels=${params.channels}, length=${params.length}, sampleRate=${params.sampleRate})`,
      { cause },
    )
  }
}

/* ------------------------------------------------------------------ mixer */

interface MixerGraph {
  /** Node the voice chain connects to — the resolved bus or master. */
  readonly output: AudioNode
  dispose(): void
}

/** Rebuild the current master + named-bus mixer state inside the offline
 *  context. Gain values are snapshots of the live logical state, so a bus
 *  turned down or muted (or the master muted) is reproduced in the WAV. */
function buildMixer(
  offline: OfflineAudioContext,
  mix: RenderMixState,
  busName: string | undefined,
): MixerGraph {
  const master = offline.createGain()
  master.gain.value = clamp01(mix.masterGain ?? 1)
  master.connect(offline.destination)

  if (!busName) {
    return {
      output: master,
      dispose: () => disconnectQuietly(master),
    }
  }

  const state = mix.buses?.[busName] ?? mix.initialBuses?.[busName]
  const volume = state?.volume ?? 1
  const muted = state?.muted ?? false
  const bus = offline.createGain()
  bus.gain.value = muted ? 0 : clamp01(volume)
  bus.connect(master)

  return {
    output: bus,
    dispose: () => {
      disconnectQuietly(bus)
      disconnectQuietly(master)
    },
  }
}

/* ------------------------------------------------------------- voice chain */

interface VoiceChain {
  /** Input node every source (or factory destination) connects to. */
  readonly input: GainNode
  readonly startAt: number
  dispose(): void
}

/** Build the per-call processing stage: gain envelope (fade-in/out) plus an
 *  optional StereoPanner. Topology and automation mirror `startBuffer()` in
 *  `_player.ts` so export and live playback share the same treatment. */
function buildVoiceChain(
  offline: OfflineAudioContext,
  destination: AudioNode,
  opts: RenderOptions,
  seconds: number,
  baseGain: number,
): VoiceChain {
  const gain = offline.createGain()
  const pan = clampPan(opts.pan ?? 0)
  const startAt = clampNonNegative(opts.when ?? 0, seconds)

  applyGainEnvelope(gain.gain, baseGain, startAt, seconds, opts.fadeIn ?? 0, opts.fadeOut ?? 0)

  let panner: StereoPannerNode | null = null
  if (pan !== 0) {
    panner = offline.createStereoPanner()
    panner.pan.value = pan
    gain.connect(panner)
    panner.connect(destination)
  } else {
    gain.connect(destination)
  }

  return {
    input: gain,
    startAt,
    dispose() {
      disconnectQuietly(gain)
      disconnectQuietly(panner)
    },
  }
}

/** Schedule the gain envelope for an export. Unlike live playback (where
 *  `fadeOut` is triggered by `handle.stop()`), an export is a complete
 *  capture of the requested window, so the fade-out is anchored at the end
 *  of the rendered timeline. Fade durations that overlap the available
 *  window are scaled proportionally instead of producing overlapping or
 *  out-of-order automation events. */
function applyGainEnvelope(
  param: AudioParam,
  base: number,
  startAt: number,
  end: number,
  fadeInRaw: number,
  fadeOutRaw: number,
): void {
  const fadeIn = finiteNonNegative(fadeInRaw)
  const fadeOut = finiteNonNegative(fadeOutRaw)
  const window = Math.max(0, end - startAt)

  if (fadeIn === 0 && fadeOut === 0) {
    if (startAt > 0) {
      // Delayed start with no fades: stay silent until `startAt`.
      param.value = 0
      param.setValueAtTime(base, startAt)
    } else {
      param.value = base
    }
    return
  }

  let fi = Math.min(fadeIn, window)
  let fo = Math.min(fadeOut, window)
  if (fi + fo > window && fi + fo > 0) {
    const scale = window / (fi + fo)
    fi *= scale
    fo *= scale
  }

  // Gate the stage before a delayed voice start.
  param.value = 0

  if (fi > 0) {
    param.setValueAtTime(RENDER_LIMITS.fadeFloor, startAt)
    param.linearRampToValueAtTime(base, startAt + fi)
  } else {
    param.setValueAtTime(base, startAt)
  }

  if (fo > 0) {
    const outStart = end - fo
    // Only re-anchor when there is a audible plateau between the fades;
    // adjacent ramps are already continuous from the fade-in endpoint.
    if (outStart > startAt + fi + 1e-9) {
      param.setValueAtTime(base, outStart)
    }
    param.linearRampToValueAtTime(RENDER_LIMITS.fadeFloor, end)
  }
}

/* ----------------------------------------------------------------- sources */

async function wireSource(
  offline: OfflineAudioContext,
  source: SoundSource,
  loadBuffer: (url: string, ctx: OfflineAudioContext) => Promise<AudioBuffer>,
  opts: RenderOptions,
  chain: VoiceChain,
  seconds: number,
): Promise<void> {
  const ac = offline as unknown as AudioContext

  if (typeof source === "function") {
    const factory = source as SoundFactory
    if (opts.loop) {
      renderLoopedFactory(ac, chain.input, factory, opts, chain.startAt, seconds)
    } else {
      factory(ac, chain.input, opts)
    }
    return
  }

  let buffer: AudioBuffer
  if (typeof source === "string") {
    buffer = await loadBuffer(source, offline)
  } else {
    buffer = source
  }

  const src = offline.createBufferSource()
  src.buffer = buffer
  src.loop = opts.loop ?? false
  src.playbackRate.value = finiteOr(opts.rate, 1)
  src.detune.value = finiteOr(opts.detune, 0)
  src.connect(chain.input)

  if (opts.sprite) {
    src.start(chain.startAt, opts.sprite[0], opts.sprite[1])
  } else {
    src.start(chain.startAt)
  }
}

/** Re-run a finite synthesised factory across the export window when
 *  `loop: true` is set. The first run is observed through a time-shifting
 *  context proxy to measure the recipe's scheduled span (via node `stop()`
 *  times); subsequent runs are scheduled one period apart with the same
 *  proxy trick so every recipe's internal `ctx.currentTime`-relative
 *  scheduling lands at the right offset on the shared offline timeline. */
function renderLoopedFactory(
  ac: AudioContext,
  destination: AudioNode,
  factory: SoundFactory,
  opts: PlayOptions,
  startAt: number,
  seconds: number,
): void {
  const timing: RecipeTiming = { span: 0 }
  const probe = createTimeShiftedContext(ac, startAt, timing)
  factory(probe, destination, opts)

  const recipeSpan = timing.span > startAt ? timing.span - startAt : 0
  const period = Math.max(recipeSpan, RENDER_LIMITS.factoryLoopMinPeriodSeconds)

  let repetition = 1
  while (startAt + repetition * period < seconds) {
    const shifted = createTimeShiftedContext(ac, startAt + repetition * period)
    factory(shifted, destination, opts)
    repetition++
  }
}

interface RecipeTiming {
  /** Latest absolute `stop(when)` time observed in the probe run. */
  span: number
}

/** Wrap a context so reads of `currentTime` report `shift` while every
 *  node factory still creates real nodes on the underlying offline context.
 *  When `timing` is provided, oscillator/buffer-source `stop()` calls are
 *  observed to measure the recipe length. */
function createTimeShiftedContext(
  base: AudioContext,
  shift: number,
  timing?: RecipeTiming,
): AudioContext {
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "currentTime") return shift
      const value = Reflect.get(target, prop)
      if (typeof value !== "function") return value
      const method = value as (...args: unknown[]) => unknown
      return (...args: unknown[]) => {
        const node = method.apply(target, args) as
          | (AudioNode & { stop?: (when?: number) => void })
          | null
        if (timing && node && (prop === "createOscillator" || prop === "createBufferSource")) {
          observeStop(node, timing)
        }
        return node
      }
    },
  }) as unknown as AudioContext
}

function observeStop(node: { stop?: (when?: number) => void }, timing: RecipeTiming): void {
  const rawStop = node.stop
  if (typeof rawStop !== "function") return
  node.stop = ((when?: number) => {
    if (typeof when === "number" && Number.isFinite(when)) {
      timing.span = Math.max(timing.span, when)
    }
    return rawStop.call(node, when)
  }) as (when?: number) => void
}

/* ------------------------------------------------------------------ WAV */

/** Encode an `AudioBuffer` to a 16-bit little-endian PCM WAV `ArrayBuffer`. */
export function encodeWav(buffer: AudioBuffer): ArrayBuffer {
  const numChannels = buffer.numberOfChannels
  const sampleRate = buffer.sampleRate
  const numFrames = buffer.length
  const bytesPerSample = 2
  const blockAlign = numChannels * bytesPerSample
  const byteRate = sampleRate * blockAlign
  const dataSize = numFrames * blockAlign
  const headerSize = 44
  const totalSize = headerSize + dataSize

  const ab = new ArrayBuffer(totalSize)
  const view = new DataView(ab)

  // RIFF header
  writeString(view, 0, "RIFF")
  view.setUint32(4, totalSize - 8, true)
  writeString(view, 8, "WAVE")
  // fmt subchunk
  writeString(view, 12, "fmt ")
  view.setUint32(16, 16, true) // subchunk size
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bytesPerSample * 8, true)
  // data subchunk
  writeString(view, 36, "data")
  view.setUint32(40, dataSize, true)

  // Interleave + convert Float32 → Int16
  const channels: Float32Array[] = []
  for (let c = 0; c < numChannels; c++) channels.push(buffer.getChannelData(c))
  let offset = headerSize
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const s = clampSample(channels[c]?.[i] ?? 0)
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
      offset += 2
    }
  }
  return ab
}

function assertRenderedBuffer(
  buffer: AudioBuffer | null | undefined,
): asserts buffer is AudioBuffer {
  if (
    !buffer ||
    !Number.isInteger(buffer.length) ||
    buffer.length <= 0 ||
    !Number.isInteger(buffer.numberOfChannels) ||
    buffer.numberOfChannels <= 0 ||
    !Number.isFinite(buffer.sampleRate) ||
    buffer.sampleRate <= 0
  ) {
    throw new RenderError("seslen: offline render returned an empty or invalid AudioBuffer")
  }
}

/* ---------------------------------------------------------------- helpers */

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

function clampPan(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(-1, Math.min(1, v))
}

function clampNonNegative(v: number, max: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0
  return Math.min(v, Math.max(0, max))
}

function finiteNonNegative(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0
  return v
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback
}

function clampSample(v: number): number {
  if (v > 1) return 1
  if (v < -1) return -1
  if (!Number.isFinite(v)) return 0
  return v
}

function disconnectQuietly(node: AudioNode | null | undefined): void {
  if (!node) return
  try {
    node.disconnect()
  } catch {
    // A node may already be disconnected; cleanup must never mask the
    // render result.
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function writeString(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i))
}
