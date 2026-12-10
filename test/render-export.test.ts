import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ContextNotReadyError,
  createSeslen,
  DecodeError,
  LoadError,
  RenderError,
  SeslenError,
} from "../src/index.ts"
import { normalizeRenderParams, renderToWav } from "../src/_render.ts"
import type { SoundFactory } from "../src/_types.ts"
import {
  createSineBuffer,
  FakeOfflineAudioContext,
  fakeOfflineInstances,
  installAudioDoubles,
  parseBlobWav,
  parseWavArrayBuffer,
  peakOf,
  rmsOf,
  type ParsedWav,
} from "./helpers/audio-double.ts"

const SR = 44100

let restoreDoubles: () => void

beforeEach(() => {
  restoreDoubles = installAudioDoubles({ live: true })
  // The library's browser detection only needs a `window` global; point it at
  // the Node global so `ses.bus()` / `play()` boot the live-context double.
  ;(globalThis as Record<string, unknown>).window = globalThis
})

afterEach(() => {
  restoreDoubles()
  delete (globalThis as Record<string, unknown>).window
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

async function renderWav(
  ses: ReturnType<typeof createSeslen>,
  name: string,
  opts: Parameters<typeof ses.render>[1] = {},
): Promise<ParsedWav> {
  return parseBlobWav(await ses.render(name, opts))
}

async function renderBytes(
  ses: ReturnType<typeof createSeslen>,
  name: string,
  opts: Parameters<typeof ses.render>[1] = {},
): Promise<{ wav: ParsedWav; bytes: Uint8Array }> {
  const blob = (await ses.render(name, opts)) as { arrayBuffer(): Promise<ArrayBuffer> }
  const ab = await blob.arrayBuffer()
  return { wav: parseWavArrayBuffer(ab), bytes: new Uint8Array(ab) }
}

describe("render — bus and master mixer fidelity (A1)", () => {
  it("exports unity-level audio before bus changes", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone }, buses: { ui: {} } })
    await ses.bus("ui") // boot the live mixer
    const wav = await renderWav(ses, "tone", { bus: "ui", durationSeconds: 1 })
    expect(wav.channels).toBe(2)
    expect(wav.sampleRate).toBe(SR)
    expect(wav.frames).toBe(SR)
    expect(peakOf(wav.data[0]!)).toBeGreaterThan(0.45)
  })

  it("scales the exported peak proportionally to bus volume", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone }, buses: { ui: {} } })
    const ui = ses.bus("ui")

    const full = await renderWav(ses, "tone", { bus: "ui", durationSeconds: 1 })
    const fullPeak = peakOf(full.data[0]!)

    ui.setVolume(0.25)
    const quiet = await renderWav(ses, "tone", { bus: "ui", durationSeconds: 1 })
    const quietPeak = peakOf(quiet.data[0]!)
    expect(quietPeak / fullPeak).toBeCloseTo(0.25, 2)
    expect(quietPeak).toBeLessThan(0.2)

    ui.setVolume(0.5)
    const half = await renderWav(ses, "tone", { bus: "ui", durationSeconds: 1 })
    expect(peakOf(half.data[0]!) / fullPeak).toBeCloseTo(0.5, 2)
  })

  it("renders a muted bus as digital silence", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone }, buses: { ui: {} } })
    const ui = ses.bus("ui")
    ui.mute()
    const muted = await renderWav(ses, "tone", { bus: "ui", durationSeconds: 1 })
    expect(Math.max(peakOf(muted.data[0]!), peakOf(muted.data[1]!))).toBe(0)
  })

  it("reflects master volume and master mute", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone }, volume: 0.5 })
    const reference = createSeslen({ sources: { tone } })
    const full = await renderWav(reference, "tone", { durationSeconds: 1 })
    const scaled = await renderWav(ses, "tone", { durationSeconds: 1 })
    expect(peakOf(scaled.data[0]!) / peakOf(full.data[0]!)).toBeCloseTo(0.5, 2)

    ses.mute()
    const muted = await renderWav(ses, "tone", { durationSeconds: 1 })
    expect(Math.max(peakOf(muted.data[0]!), peakOf(muted.data[1]!))).toBe(0)
  })

  it("uses initial bus config when the live bus was never instantiated", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone }, buses: { music: { volume: 0.2 } } })
    // No ses.bus() / play() call → the live mixer module does not exist yet;
    // the render snapshot falls back to the declared initial bus config.
    const full = await renderWav(createSeslen({ sources: { tone } }), "tone", {
      durationSeconds: 1,
    })
    const initial = await renderWav(ses, "tone", { bus: "music", durationSeconds: 1 })
    expect(peakOf(initial.data[0]!) / peakOf(full.data[0]!)).toBeCloseTo(0.2, 2)
  })
})

describe("render — pan, fades and loop (A2)", () => {
  it("places a panned tone on the correct channel with the equal-power law", async () => {
    const longTone = createSineBuffer({ seconds: 2, freq: 220, amp: 0.8 })
    const ses = createSeslen({ sources: { long: longTone } })
    const wav = await renderWav(ses, "long", {
      durationSeconds: 1,
      pan: 0.8,
      fadeIn: 0.2,
      fadeOut: 0.3,
    })
    const plateau = [Math.floor(0.4 * SR), Math.floor(0.6 * SR)] as const
    const leftPeak = peakOf(wav.data[0]!, plateau[0], plateau[1])
    const rightPeak = peakOf(wav.data[1]!, plateau[0], plateau[1])
    // pan=+0.8 → L≈0.8·cos(0.45π)=0.125, R≈0.8·sin(0.45π)=0.790.
    expect(rightPeak).toBeGreaterThan(0.6)
    expect(leftPeak).toBeLessThan(0.25)
    expect(rightPeak / Math.max(leftPeak, 1e-6)).toBeGreaterThan(4)

    const centered = await renderWav(ses, "long", { durationSeconds: 1, pan: 0 })
    expect(peakOf(centered.data[0]!, plateau[0], plateau[1])).toBeCloseTo(
      peakOf(centered.data[1]!, plateau[0], plateau[1]),
      1,
    )
  })

  it("applies fade-in and fade-out envelopes", async () => {
    const longTone = createSineBuffer({ seconds: 2, freq: 220, amp: 0.8 })
    const ses = createSeslen({ sources: { long: longTone } })
    const wav = await renderWav(ses, "long", {
      durationSeconds: 1,
      pan: 0.8,
      fadeIn: 0.2,
      fadeOut: 0.3,
    })
    const plateauEnd = Math.floor(0.6 * SR)
    const plateauStart = Math.floor(0.4 * SR)
    const plateauRight = peakOf(wav.data[1]!, plateauStart, plateauEnd)
    const earlyRight = peakOf(wav.data[1]!, 0, Math.floor(0.05 * SR))
    const tailRight = peakOf(wav.data[1]!, Math.floor(0.9 * SR), Math.floor(1 * SR) - 1)
    expect(earlyRight).toBeLessThan(0.45 * plateauRight)
    expect(tailRight).toBeLessThan(0.55 * plateauRight)
  })

  it("loops a buffer source for the whole export window", async () => {
    const blip = createSineBuffer({ seconds: 0.1, freq: 440, amp: 0.6 })
    const ses = createSeslen({ sources: { blip } })
    const lateStart = Math.floor(0.3 * SR)
    const lateEnd = Math.floor(0.5 * SR) - 1

    const looped = await renderWav(ses, "blip", { durationSeconds: 0.5, loop: true })
    const oneShot = await renderWav(ses, "blip", { durationSeconds: 0.5, loop: false })

    expect(rmsOf(looped.data[0]!, lateStart, lateEnd)).toBeGreaterThan(0.05)
    expect(rmsOf(oneShot.data[0]!, lateStart, lateEnd)).toBeLessThan(0.01)
  })

  it("re-triggers a finite synthesised factory when loop is requested", async () => {
    const factory: SoundFactory = (ctx, destination) => {
      const t = ctx.currentTime
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = "sine"
      osc.frequency.value = 660
      gain.gain.value = 0.4
      osc.connect(gain).connect(destination)
      osc.start(t)
      osc.stop(t + 0.05)
      return {
        stop() {},
        get done() {
          return false
        },
        duration: null,
        onEnded() {},
      }
    }
    const ses = createSeslen({ sources: { beep: factory } })
    const wav = await renderWav(ses, "beep", { durationSeconds: 0.5, loop: true })
    expect(rmsOf(wav.data[0]!, 0, Math.floor(0.05 * SR))).toBeGreaterThan(0.01)
    expect(rmsOf(wav.data[0]!, Math.floor(0.4 * SR), Math.floor(0.5 * SR) - 1)).toBeGreaterThan(
      0.01,
    )
  })

  it("honours rate and detune for buffer sources", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone } })
    const halfRate = await renderWav(ses, "tone", { durationSeconds: 1, rate: 0.5 })
    // Half playback rate stretches the 440 Hz tone to ~220 Hz; zero-crossing
    // count over the first 0.2 s should roughly halve.
    const crossings = (channel: Float32Array, from: number, to: number): number => {
      let count = 0
      for (let i = from + 1; i < to; i++) {
        if ((channel[i - 1] ?? 0) <= 0 && (channel[i] ?? 0) > 0) count++
      }
      return count
    }
    const windowEnd = Math.floor(0.2 * SR)
    const normal = await renderWav(ses, "tone", { durationSeconds: 1 })
    const cNormal = crossings(normal.data[0]!, 0, windowEnd)
    const cHalf = crossings(halfRate.data[0]!, 0, windowEnd)
    expect(cHalf).toBeLessThan(cNormal * 0.7)
    expect(cHalf).toBeGreaterThan(cNormal * 0.3)
  })
})

describe("render — boundary inputs (A4)", () => {
  it("normalises invalid sample rate / channels / duration without throwing", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone } })
    const cases: Array<{ label: string; opts: Parameters<typeof ses.render>[1] }> = [
      { label: "sampleRate 0", opts: { sampleRate: 0 } },
      { label: "sampleRate -44100", opts: { sampleRate: -44100 } },
      { label: "sampleRate NaN", opts: { sampleRate: Number.NaN } },
      { label: "channels 0", opts: { channels: 0 } },
      { label: "channels -2", opts: { channels: -2 } },
      { label: "channels 1.9", opts: { channels: 1.9 } },
      { label: "duration 0", opts: { durationSeconds: 0 } },
      { label: "duration -1", opts: { durationSeconds: -1 } },
      { label: "duration Infinity", opts: { durationSeconds: Number.POSITIVE_INFINITY } },
      { label: "absurd combination", opts: { durationSeconds: 1e9, sampleRate: 1, channels: -9 } },
    ]
    for (const { label, opts } of cases) {
      const wav = await renderWav(ses, "tone", opts)
      expect(wav.sampleRate, label).toBeGreaterThanOrEqual(8000)
      expect(wav.sampleRate, label).toBeLessThanOrEqual(192000)
      expect(wav.channels, label).toBeGreaterThanOrEqual(1)
      expect(wav.channels, label).toBeLessThanOrEqual(32)
      expect(wav.frames, label).toBeGreaterThan(0)
      expect(wav.byteLength, label).toBe(44 + wav.frames * wav.channels * 2)
      for (const channel of wav.data) {
        for (let i = 0; i < Math.min(channel.length, 256); i++) {
          expect(Number.isFinite(channel[i]!), label).toBe(true)
        }
      }
    }
  })

  it("exposes pure normalization rules", () => {
    expect(normalizeRenderParams({})).toMatchObject({ sampleRate: 44100, channels: 2 })
    expect(normalizeRenderParams({ sampleRate: 0, channels: -3 })).toMatchObject({
      sampleRate: 8000,
      channels: 1,
    })
    const extreme = normalizeRenderParams({
      durationSeconds: 1e9,
      sampleRate: 192000,
      channels: 32,
    })
    expect(extreme.seconds).toBeLessThanOrEqual(600)
    expect(extreme.length * extreme.channels * 2 + 44).toBeLessThanOrEqual(512 * 1024 * 1024)
  })

  it("wraps an OfflineAudioContext constructor failure as RenderError", async () => {
    const tone = createSineBuffer({ seconds: 0.1, freq: 440, amp: 0.5 })
    vi.stubGlobal(
      "OfflineAudioContext",
      class {
        constructor() {
          throw new Error("unsupported sample rate")
        }
      },
    )
    await expect(
      renderToWav(tone, async () => {
        throw new Error("unused")
      }),
    ).rejects.toBeInstanceOf(RenderError)
  })

  it("throws ContextNotReadyError when OfflineAudioContext is absent", async () => {
    const saved = (globalThis as Record<string, unknown>).OfflineAudioContext
    delete (globalThis as Record<string, unknown>).OfflineAudioContext
    try {
      await expect(
        renderToWav(createSineBuffer({ seconds: 0.1 }), async () => {
          throw new Error("unused")
        }),
      ).rejects.toBeInstanceOf(ContextNotReadyError)
    } finally {
      ;(globalThis as Record<string, unknown>).OfflineAudioContext = saved
    }
  })
})

describe("render — repeatability and resource use (A5)", () => {
  it("produces byte-identical WAVs across 50 exports and one context per call", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone } })
    let first: Uint8Array | null = null
    let last: Uint8Array | null = null
    const sizes: number[] = []
    for (let i = 0; i < 50; i++) {
      const { bytes, wav } = await renderBytes(ses, "tone", { durationSeconds: 1 })
      sizes.push(bytes.length)
      expect(wav.frames).toBe(SR)
      if (i === 0) first = bytes
      if (i === 49) last = bytes
    }
    expect(sizes.every((size) => size === sizes[0])).toBe(true)
    expect(sizes[0]).toBe(44 + SR * 2 * 2) // 44 header + 44100 frames × 2 ch × 2 bytes
    expect(first).not.toBeNull()
    expect(last).not.toBeNull()
    expect(bytesEqual(first!, last!)).toBe(true)
    // Each export builds a fresh offline context; production keeps no registry
    // of them (the test helper array is the only holder).
    expect(fakeOfflineInstances).toHaveLength(50)
  })

  it("renders many concurrent exports independently", async () => {
    const tone = createSineBuffer({ seconds: 0.2, freq: 660, amp: 0.4 })
    const ses = createSeslen({ sources: { tone }, buses: { ui: { volume: 0.7 } } })
    const results = await Promise.all(
      Array.from({ length: 12 }, () => renderWav(ses, "tone", { bus: "ui", durationSeconds: 0.2 })),
    )
    for (const wav of results) {
      expect(wav.frames).toBeCloseTo(8820, -1)
      expect(peakOf(wav.data[0]!)).toBeGreaterThan(0.2)
    }
  })
})

describe("render — identifiable failures (A6)", () => {
  it("wraps fetch failures in LoadError", async () => {
    const ses = createSeslen({ sources: { missing: "/no-such-sound.wav" } })
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down")
      }),
    )
    await expect(ses.render("missing")).rejects.toBeInstanceOf(LoadError)
    await expect(ses.render("missing")).rejects.toBeInstanceOf(SeslenError)
  })

  it("wraps non-ok HTTP responses in LoadError", async () => {
    const ses = createSeslen({ sources: { missing: "/missing.wav" } })
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })),
    )
    await expect(ses.render("missing")).rejects.toBeInstanceOf(LoadError)
  })

  it("wraps decode failures in DecodeError", async () => {
    const ses = createSeslen({ sources: { broken: "/broken.wav" } })
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })),
    )
    vi.spyOn(FakeOfflineAudioContext.prototype, "decodeAudioData").mockRejectedValueOnce(
      new Error("decode failed"),
    )
    await expect(ses.render("broken")).rejects.toBeInstanceOf(DecodeError)
  })

  it("wraps startRendering rejections in RenderError and returns no Blob", async () => {
    const tone = createSineBuffer({ seconds: 0.1, freq: 440, amp: 0.5 })
    vi.spyOn(FakeOfflineAudioContext.prototype, "startRendering").mockRejectedValueOnce(
      new Error("pipeline exploded"),
    )
    await expect(
      renderToWav(tone, async () => {
        throw new Error("unused")
      }),
    ).rejects.toBeInstanceOf(RenderError)
  })

  it("throws SeslenError for an unknown sound", async () => {
    const ses = createSeslen<string>({ sources: {} })
    await expect(ses.render("nope")).rejects.toBeInstanceOf(SeslenError)
  })
})
