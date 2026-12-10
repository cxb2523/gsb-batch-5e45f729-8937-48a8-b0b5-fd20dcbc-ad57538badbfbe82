import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createSeslen } from "../src/index.ts"
import type { SoundSource } from "../src/index.ts"
import { presetEntries } from "../src/presets/index.ts"
import { installAudioDoubles, parseBlobWav, peakOf, rmsOf } from "./helpers/audio-double.ts"

let restoreDoubles: () => void

beforeEach(() => {
  restoreDoubles = installAudioDoubles()
})

afterEach(() => {
  restoreDoubles()
})

/** Every built-in factory must render through the new mixer-aware path
 *  without throwing and produce a valid, finite WAV. This covers oscillators,
 *  gain envelopes, biquad filters and noise buffers across all 36 presets. */
describe("render — built-in preset catalog", () => {
  const ses = createSeslen<string>({
    sources: Object.fromEntries(
      Object.values(presetEntries).map((entry) => [entry.id, entry.factory]),
    ) as Record<string, SoundSource>,
  })

  it("renders every preset to a valid stereo WAV", async () => {
    const ids = Object.keys(presetEntries)
    expect(ids.length).toBeGreaterThanOrEqual(36)
    for (const id of ids) {
      const wav = await parseBlobWav(
        await ses.render(id, { durationSeconds: 0.75, sampleRate: 22050 }),
      )
      expect(wav.channels, `${id} channels`).toBe(2)
      expect(wav.sampleRate, `${id} sampleRate`).toBe(22050)
      expect(wav.frames, `${id} frames`).toBeGreaterThan(0)
      expect(wav.byteLength, `${id} size`).toBe(44 + wav.frames * wav.channels * 2)
      let finite = true
      for (const channel of wav.data) {
        for (let i = 0; i < channel.length; i += 97) {
          if (!Number.isFinite(channel[i]!)) {
            finite = false
            break
          }
        }
        if (!finite) break
      }
      expect(finite, `${id} samples finite`).toBe(true)
      // Every preset has an audible recipe (peak above Int16 floor).
      expect(Math.max(peakOf(wav.data[0]!), peakOf(wav.data[1]!)), `${id} audible`).toBeGreaterThan(
        0.001,
      )
    }
  })

  it("applies pan/fade/gain treatments to representative recipes", async () => {
    for (const id of ["tick", "victory", "explosion", "swoosh"]) {
      const wav = await parseBlobWav(
        await ses.render(id, {
          durationSeconds: 0.75,
          sampleRate: 22050,
          pan: -0.6,
          fadeIn: 0.02,
          fadeOut: 0.05,
          gain: 0.8,
        }),
      )
      expect(wav.frames).toBeGreaterThan(0)
      // pan=-0.6 → left dominant; the treatment chain must not collapse.
      expect(peakOf(wav.data[0]!)).toBeGreaterThan(peakOf(wav.data[1]!) * 1.5)
      expect(peakOf(wav.data[0]!)).toBeGreaterThan(0.001)
    }
  })

  it("loops the tick factory across the export window", async () => {
    const wav = await parseBlobWav(
      await ses.render("tick", { durationSeconds: 0.3, sampleRate: 22050, loop: true }),
    )
    const late = rmsOf(wav.data[0]!, Math.floor(0.22 * 22050), Math.floor(0.3 * 22050) - 1)
    expect(late).toBeGreaterThan(0.001)
  })
})
