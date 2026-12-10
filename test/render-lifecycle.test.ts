import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createSeslen } from "../src/index.ts"
import {
  createSineBuffer,
  fakeLiveInstances,
  fakeOfflineInstances,
  installAudioDoubles,
  parseBlobWav,
  peakOf,
} from "./helpers/audio-double.ts"

let restoreDoubles: () => void

beforeEach(() => {
  restoreDoubles = installAudioDoubles({ live: true })
  ;(globalThis as Record<string, unknown>).window = globalThis
})

afterEach(() => {
  restoreDoubles()
  delete (globalThis as Record<string, unknown>).window
})

describe("render lifecycle — live playback coexistence and cleanup (A3)", () => {
  it("renders while live playback runs without touching the live graph", async () => {
    const tone = createSineBuffer({ seconds: 1, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone }, buses: { ui: { volume: 0.8 } } })

    // Start a real (double-backed) live voice routed through the ui bus.
    const handle = await ses.play("tone", { bus: "ui" })
    expect(handle).not.toBeNull()
    expect(handle!.done).toBe(false)

    const live = fakeLiveInstances.at(-1)!
    const liveNodesBefore = live.createdNodes.length
    const liveStateBefore = ses.state()

    // Export several times while the live voice is still "active".
    for (let i = 0; i < 5; i++) {
      const wav = await parseBlobWav(await ses.render("tone", { bus: "ui", durationSeconds: 0.2 }))
      expect(wav.frames).toBeGreaterThan(0)
      expect(peakOf(wav.data[0]!)).toBeGreaterThan(0)
    }

    // Rendering is fully offline + snapshot-only: no live nodes created,
    // live context not closed/suspended, live handle still alive.
    expect(live.createdNodes.length).toBe(liveNodesBefore)
    expect(live.closed).toBe(false)
    expect(ses.state()).toBe(liveStateBefore)
    expect(handle!.done).toBe(false)
    expect(fakeOfflineInstances.length).toBe(5)

    handle!.stop()
    expect(handle!.done).toBe(true)
    await ses.close()
    expect(live.closed).toBe(true)
  })

  it("disconnects every stage node of each export graph after rendering", async () => {
    const tone = createSineBuffer({ seconds: 0.2, freq: 440, amp: 0.5 })
    const ses = createSeslen({ sources: { tone } })

    await ses.render("tone", { durationSeconds: 0.2, pan: 0.5, fadeIn: 0.01, fadeOut: 0.02 })
    const context = fakeOfflineInstances.at(-1)!

    // Graph: destination + master gain + voice gain + stereo panner + source.
    const gains = context.nodes.filter((node) => node.constructor.name === "FakeGainNode")
    const panners = context.nodes.filter((node) => node.constructor.name === "FakeStereoPannerNode")
    expect(gains.length).toBe(2) // voice gain + master gain
    expect(panners.length).toBe(1)
    for (const node of [...gains, ...panners]) {
      expect(node.disconnected).toBe(true)
    }
    // The destination stays connected to nothing disposable; the source node
    // belongs to the discarded context and is not retained by the library.
    expect(context.destination.disconnected).toBe(false)
  })

  it("does not accumulate render state on the instance across repeated exports", async () => {
    const tone = createSineBuffer({ seconds: 0.1, freq: 880, amp: 0.4 })
    const ses = createSeslen({ sources: { tone } })

    const sizes = new Set<number>()
    for (let i = 0; i < 30; i++) {
      const blob = (await ses.render("tone", { durationSeconds: 0.1 })) as {
        size: number
      }
      sizes.add(blob.size)
    }
    // Same call params → same container size every time; no per-export cache
    // or growing registry exposed on the instance.
    expect(sizes.size).toBe(1)
    expect(fakeOfflineInstances.length).toBe(30)
    expect(typeof (ses as unknown as Record<string, unknown>).render).toBe("function")

    // The instance is still fully usable for live playback after exports.
    const handle = await ses.play("tone")
    expect(handle).not.toBeNull()
    handle!.stop()
    await ses.close()
  })
})
