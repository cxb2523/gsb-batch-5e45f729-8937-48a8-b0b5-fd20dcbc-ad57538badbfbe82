/**
 * Live-remixing stress tests for the deck processor: rapid tempo, key-shift,
 * keylock and vocal-route (autotune) changes during playback must stay
 * click-free, keep the reported position glued to the emitted audio, and
 * converge to the latest settings. Run with `npm test`.
 */
import { registered } from './worklet-test-env'
import './deck-processor'

let checks = 0
function check(ok: boolean, what: string): void {
  checks += 1
  if (!ok) throw new Error(`check ${checks} failed: ${what}`)
}

const SR = 44100
const LEAD = 4000 // autotune latency compensation, in samples

interface Rendered {
  left: Float32Array
  vocal: Float32Array
  /** reportPos from every posted position message, in order. */
  positions: number[]
  ended: boolean
}

/** Play `stems` for `frames` output frames, applying `steps` at given output
 *  frames (block-aligned). Captures the vocal channel and position posts. */
async function render(
  stems: Float32Array[],
  frames: number,
  settings: Record<string, unknown>[],
  steps: { at: number; msgs: Record<string, unknown>[] }[] = []
): Promise<Rendered> {
  const proc = new registered.processor!()
  await proc.ready
  const positions: number[] = []
  let ended = false
  const port = proc.port as unknown as {
    postMessage: (msg: { type: string; frames?: number }) => void
  }
  port.postMessage = (msg) => {
    if (msg.type === 'position') positions.push(msg.frames!)
    if (msg.type === 'ended') ended = true
  }
  const send = (data: unknown) => proc.port.onmessage!({ data })
  send({ type: 'load', stems: stems.map((s) => ({ l: s, r: s })) })
  settings.forEach(send)
  send({ type: 'play' })
  const left = new Float32Array(frames)
  const vocal = new Float32Array(frames)
  const o = [
    [new Float32Array(128), new Float32Array(128)],
    [new Float32Array(128), new Float32Array(128)]
  ]
  for (let f = 0; f < frames; f += 128) {
    for (const step of steps) if (step.at === f) step.msgs.forEach(send)
    proc.process([], o)
    const n = Math.min(128, frames - f)
    left.set(o[0][0].subarray(0, n), f)
    vocal.set(o[1][0].subarray(0, n), f)
  }
  return { left, vocal, positions, ended }
}

function maxStep(out: Float32Array): number {
  let worst = 0
  for (let i = 1; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - out[i - 1]))
  return worst
}

const at = (s: number) => Math.round((s * SR) / 128) * 128

function sine(hz: number, amp: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.floor(SR * seconds))
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR)
  return out
}

/** Click train: a 32-sample half-sine ping every `every` samples. */
function clickTrain(length: number, every: number, amp = 0.8): Float32Array {
  const out = new Float32Array(length)
  for (let k = 1; k * every < length; k++) {
    for (let j = 0; j < 32; j++) out[k * every + j] = amp * Math.sin((Math.PI * j) / 32)
  }
  return out
}

/** Locate click peaks above `level`, returning their frame indices. */
function findClicks(out: Float32Array, level: number): number[] {
  const found: number[] = []
  let i = 0
  while (i < out.length) {
    if (Math.abs(out[i]) > level) {
      let peak = i
      while (i < out.length && Math.abs(out[i]) > level * 0.3) {
        if (Math.abs(out[i]) > Math.abs(out[peak])) peak = i
        i++
      }
      found.push(peak)
      i += 64
    } else i++
  }
  return found
}

// ---------- Vocal route (autotune) toggles must not click ----------

// Two stems: a 220 Hz "vocal" and a 330 Hz "rest". Toggling the vocal route
// mid-play moves the vocal between the main mix and the autotune channel.
const vocal = sine(220, 0.3, 4)
const rest = sine(330, 0.2, 4)
const sourceStep = Math.max(maxStep(vocal), maxStep(rest))

// Direct path (keylock off): the vocal must not be cut mid-waveform.
{
  const out = await render([vocal, rest], SR * 3, [], [
    { at: at(1.0), msgs: [{ type: 'vocalRoute', enabled: true, leadSamples: LEAD }] },
    { at: at(2.0), msgs: [{ type: 'vocalRoute', enabled: false, leadSamples: LEAD }] }
  ])
  const worst = maxStep(out.left)
  check(out.left.every(Number.isFinite), 'direct route toggle: output is finite')
  check(worst < sourceStep * 4, `direct route toggle: largest step ${worst.toFixed(4)} (source ${sourceStep.toFixed(4)})`)
}

// Stretched path (keylock with tempo): re-priming for the new routing must be
// crossfaded, not hard-reset.
{
  const out = await render(
    [vocal, rest],
    SR * 3,
    [
      { type: 'keylock', enabled: true },
      { type: 'tempo', value: 1.06 }
    ],
    [
      { at: at(1.0), msgs: [{ type: 'vocalRoute', enabled: true, leadSamples: LEAD }] },
      { at: at(2.0), msgs: [{ type: 'vocalRoute', enabled: false, leadSamples: LEAD }] }
    ]
  )
  const worst = maxStep(out.left)
  check(out.left.every(Number.isFinite), 'stretched route toggle: output is finite')
  check(worst < sourceStep * 4, `stretched route toggle: largest step ${worst.toFixed(4)} (source ${sourceStep.toFixed(4)})`)
}

// ---------- Vocal/rest alignment across route toggles ----------

// Direct path: while routed, the main mix carries only the rest stem and the
// vocal channel carries only the vocal, read ahead by exactly the lead. After
// the route closes, the vocal is back in the main mix — aligned, not doubled.
{
  // Vocal clicks on the half beats, rest clicks on the quarter offsets, so a
  // vocal click in the main mix is unmistakable.
  const vClicks = clickTrain(SR * 4, SR / 2)
  const rClicks = new Float32Array(SR * 4)
  rClicks.set(clickTrain(SR * 4 - SR / 4, SR / 2), SR / 4)
  const out = await render([vClicks, rClicks], SR * 3, [], [
    { at: at(0.4), msgs: [{ type: 'vocalRoute', enabled: true, leadSamples: LEAD }] },
    { at: at(2.4), msgs: [{ type: 'vocalRoute', enabled: false, leadSamples: LEAD }] }
  ])
  // While routed, no vocal click (1.5 s) leaks into the main mix, while the
  // rest click (1.75 s) is still there.
  let leak = 0
  for (let i = at(1.5) - 64; i < at(1.5) + 64; i++) leak = Math.max(leak, Math.abs(out.left[i]))
  check(leak < 0.01, `routed main mix carries no vocal (leak ${leak.toFixed(3)})`)
  let restThere = 0
  for (let i = at(1.75) - 64; i < at(1.75) + 64; i++) restThere = Math.max(restThere, Math.abs(out.left[i]))
  check(restThere > 0.5, `routed main mix keeps the rest stems (peak ${restThere.toFixed(2)})`)
  // The vocal channel carries the vocal clicks, ahead by the lead.
  const vocalClicks = findClicks(out.vocal.subarray(at(0.4), at(2.2)), 0.3)
  check(vocalClicks.length >= 2, `vocal channel carries clicks while routed (got ${vocalClicks.length})`)
  if (vocalClicks.length >= 1) {
    // First vocal click: source 0.5s, read ahead by LEAD -> output frame 0.5*SR - LEAD.
    const expected = 0.5 * SR - LEAD - at(0.4)
    check(Math.abs(vocalClicks[0] - expected) < 128, `vocal read-ahead is the lead (got ${vocalClicks[0]}, expected ${expected})`)
  }
  // After the route closes (2.4s), the vocal click at 2.5 s is back in the
  // main mix, and nothing is left playing on the vocal channel.
  let back = 0
  for (let i = at(2.5) - 64; i < at(2.5) + 64; i++) back = Math.max(back, Math.abs(out.left[i]))
  check(back > 0.5, `vocal returns to the main mix after route-off (peak ${back.toFixed(2)})`)
  const afterVocal = findClicks(out.vocal.subarray(at(2.6)), 0.05)
  check(afterVocal.length === 0, `no vocal left on the vocal channel after route-off (got ${afterVocal.length})`)
}

// ---------- Rapid fire: clicks stay on the grid, position stays glued ----------

// Deterministic pseudo-random op stream over a click track: tempo, key shift,
// keylock and vocal route all change every ~0.1 s. Afterwards the deck must
// settle at the final settings with clicks exactly where the tempo
// trajectory puts them — no drift, no early end, no position jumps.
{
  const length = SR * 16
  // The source must outlast the render: at tempo > 1 the playhead consumes
  // more than one source second per output second.
  const clicks = clickTrain(SR * 24, SR / 4)
  let seed = 12345
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  const tempos = [0.9, 1, 1.07, 1.13]
  const steps: { at: number; msgs: Record<string, unknown>[] }[] = []
  // Per-block tempo trajectory for the expected click positions.
  const blockTempo: number[] = []
  let tempo = 1
  let keylock = true
  let routed = false
  for (let f = 0; f < at(8); f += 128) {
    if (f % at(0.1) === 0 && f > 0) {
      const msgs: Record<string, unknown>[] = []
      const roll = rand()
      if (roll < 0.45) {
        tempo = tempos[Math.floor(rand() * tempos.length)]
        msgs.push({ type: 'tempo', value: tempo })
      } else if (roll < 0.65) {
        msgs.push({ type: 'pitch', semitones: Math.floor(rand() * 5) - 2 })
      } else if (roll < 0.85) {
        keylock = !keylock
        msgs.push({ type: 'keylock', enabled: keylock })
      } else {
        routed = !routed
        msgs.push({ type: 'vocalRoute', enabled: routed, leadSamples: LEAD })
      }
      if (rand() < 0.3) {
        tempo = tempos[Math.floor(rand() * tempos.length)]
        msgs.push({ type: 'tempo', value: tempo })
      }
      steps.push({ at: f, msgs })
    }
    blockTempo.push(tempo)
  }
  // Final settings the output must converge to.
  tempo = 1.05
  steps.push({
    at: at(8),
    msgs: [
      { type: 'keylock', enabled: true },
      { type: 'pitch', semitones: 0 },
      { type: 'vocalRoute', enabled: false, leadSamples: LEAD },
      { type: 'tempo', value: tempo }
    ]
  })
  for (let f = at(8); f < length; f += 128) blockTempo.push(tempo)

  const out = await render([clicks], length, [{ type: 'keylock', enabled: true }], steps)
  check(out.left.every(Number.isFinite), 'rapid fire: output is finite')
  check(!out.ended, 'rapid fire: track did not end early')

  // Position posts never jump backward and never leap ahead.
  let prev = 0
  let monotone = true
  let maxLeap = 0
  for (const p of out.positions) {
    if (p < prev - 1) monotone = false
    maxLeap = Math.max(maxLeap, p - prev)
    prev = p
  }
  check(monotone, 'rapid fire: reported position never jumps backward')
  check(maxLeap < 8 * 128 * 1.13 + 256, `rapid fire: position leaps bounded (max ${maxLeap.toFixed(0)} frames)`)

  // Clicks after the settings settle land where the tempo trajectory puts them.
  const sourceAt: number[] = [0]
  for (let b = 0; b < blockTempo.length; b++) sourceAt.push(sourceAt[b] + 128 * blockTempo[b])
  const expectedFrame = (sourcePos: number): number => {
    let b = 0
    while (b < blockTempo.length && sourceAt[b + 1] < sourcePos) b++
    const into = (sourcePos - sourceAt[b]) / blockTempo[b]
    return b * 128 + into
  }
  const found = findClicks(out.left.subarray(at(9)), 0.2)
  check(found.length >= 8, `rapid fire: clicks still come out after settling (got ${found.length})`)
  let checkedClicks = 0
  // First source click that lands inside the verified window (output >= 9 s).
  const sourceAtNine = sourceAt[at(9) / 128]
  const sourceEnd = sourceAt[sourceAt.length - 1]
  for (let k = Math.ceil(sourceAtNine / (SR / 4)) + 1; k * (SR / 4) < sourceEnd - SR / 2; k++) {
    const expected = expectedFrame(k * (SR / 4)) - at(9)
    if (expected >= out.left.length - at(9)) break
    let best = Infinity
    for (const f of found) best = Math.min(best, Math.abs(f - expected))
    check(best < SR * 0.04, `click ${k} lands within 40 ms of the trajectory (off by ${(best / SR).toFixed(3)} s)`)
    checkedClicks++
  }
  check(checkedClicks >= 10, `rapid fire: verified ${checkedClicks} settled clicks`)
}

// ---------- Keylock toggles must not replay already-played audio ----------

// Off-and-on under tempo: every source click must come out exactly once.
// (A stale stretcher used to crossfade from its old position on re-prime,
// replaying a slice of audio the listener had already heard.)
{
  const clicks = clickTrain(SR * 6, SR / 4)
  const out = await render(
    [clicks],
    SR * 3,
    [
      { type: 'keylock', enabled: true },
      { type: 'tempo', value: 1.2 }
    ],
    [
      { at: at(1), msgs: [{ type: 'keylock', enabled: false }] },
      { at: at(1.5), msgs: [{ type: 'keylock', enabled: true }] }
    ]
  )
  // 3 s of output at 1.2 consumes 3.6 s of source: clicks at 0.25 … 3.50 s.
  const found = findClicks(out.left, 0.3)
  check(found.length === 14, `keylock toggle: each click plays exactly once (got ${found.length} of 14)`)
}

// ---------- Vocal/rest alignment holds while stretched ----------

// Keylock with tempo: the routed vocal channel must lead the main mix by
// exactly the autotune latency (in source samples), so the engine-side
// correction lands back in time with the rest of the stems.
{
  const vClicks = clickTrain(SR * 6, SR / 2)
  const rClicks = clickTrain(SR * 6, SR / 2)
  const tempo = 1.1
  const out = await render(
    [vClicks, rClicks],
    SR * 3,
    [
      { type: 'keylock', enabled: true },
      { type: 'tempo', value: tempo },
      { type: 'vocalRoute', enabled: true, leadSamples: LEAD }
    ],
    []
  )
  const mainClicks = findClicks(out.left, 0.3)
  const vocalClicks = findClicks(out.vocal, 0.3)
  check(mainClicks.length >= 4 && vocalClicks.length >= 4, 'stretched route: both channels carry clicks')
  if (mainClicks.length >= 2 && vocalClicks.length >= 2) {
    // The vocal channel runs the lead ahead of the main mix: lead*tempo
    // source frames, which is exactly `lead` output frames at this tempo.
    const drift = Math.abs(mainClicks[2] - vocalClicks[2] - LEAD)
    check(drift < 128, `stretched route: vocal leads the mix by the latency (off by ${drift.toFixed(0)} frames)`)
  }
}

console.log(`deck-processor live: ${checks} checks passed`)
