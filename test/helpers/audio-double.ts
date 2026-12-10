/**
 * Deterministic, zero-dependency Web Audio subset for render tests.
 *
 * The fakes implement just enough of the Web Audio graph to actually render
 * samples — `FakeOfflineAudioContext.startRendering()` walks the connected
 * graph frame by frame and evaluates gain automation, equal-power panning,
 * oscillator / buffer sources and a simple low-pass — so tests can assert
 * loudness, stereo position, fade envelopes and looping from the produced
 * WAV without a browser or a native audio engine.
 *
 * The live-context fake (`FakeLiveAudioContext`) is a minimal wiring double
 * used only to boot `createSeslen` buses/master in jsdom tests; rendering
 * always goes through `FakeOfflineAudioContext`.
 */

/* ------------------------------------------------------------------ WAV io */

export interface ParsedWav {
  readonly channels: number
  readonly sampleRate: number
  readonly frames: number
  readonly data: Float32Array[]
  readonly byteLength: number
}

export function parseWavArrayBuffer(ab: ArrayBuffer): ParsedWav {
  const view = new DataView(ab)
  const tag = (offset: number, length = 4): string =>
    String.fromCharCode(...Array.from({ length }, (_, i) => view.getUint8(offset + i)))
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("expected a RIFF/WAVE file")
  const channels = view.getUint16(22, true)
  const sampleRate = view.getUint32(24, true)
  const dataSize = view.getUint32(40, true)
  const frames = Math.floor(dataSize / (channels * 2))
  const data: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(frames))
  let offset = 44
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const s = view.getInt16(offset, true)
      offset += 2
      data[c]![i] = s < 0 ? s / 0x8000 : s / 0x7fff
    }
  }
  return { channels, sampleRate, frames, data, byteLength: ab.byteLength }
}

export async function parseBlobWav(blob: unknown): Promise<ParsedWav> {
  const maybeBlob = blob as { arrayBuffer(): Promise<ArrayBuffer> }
  return parseWavArrayBuffer(await maybeBlob.arrayBuffer())
}

export function peakOf(channel: Float32Array, from = 0, to = channel.length): number {
  let peak = 0
  for (let i = Math.max(0, from); i < Math.min(channel.length, to); i++) {
    const v = Math.abs(channel[i] ?? 0)
    if (v > peak) peak = v
  }
  return peak
}

export function rmsOf(channel: Float32Array, from = 0, to = channel.length): number {
  let sum = 0
  const start = Math.max(0, from)
  const end = Math.min(channel.length, to)
  for (let i = start; i < end; i++) {
    const v = channel[i] ?? 0
    sum += v * v
  }
  return Math.sqrt(sum / Math.max(1, end - start))
}

/* ------------------------------------------------------------- audio buffers */

export interface FakeAudioBufferLike {
  readonly length: number
  readonly numberOfChannels: number
  readonly sampleRate: number
  readonly duration: number
  getChannelData(channel: number): Float32Array
  // Present so the fake is structurally assignable to the DOM `AudioBuffer`
  // type merged with the minimal ambient declaration in src/env.d.ts.
  copyFromChannel(destination: Float32Array, channelNumber: number, startInChannel?: number): void
  copyToChannel(source: Float32Array, channelNumber: number, startInChannel?: number): void
}

export interface SineBufferOptions {
  seconds: number
  freq?: number
  amp?: number
  channels?: number
  sampleRate?: number
  noise?: boolean
}

export function createSineBuffer(opts: SineBufferOptions): AudioBuffer {
  const sampleRate = opts.sampleRate ?? 44100
  const channels = opts.channels ?? 1
  const length = Math.max(1, Math.floor(opts.seconds * sampleRate))
  const data = Array.from({ length: channels }, () => new Float32Array(length))
  const freq = opts.freq ?? 440
  const amp = opts.amp ?? 0.5
  for (let c = 0; c < channels; c++) {
    const channel = data[c]!
    for (let i = 0; i < length; i++) {
      channel[i] = opts.noise
        ? Math.random() * 2 - 1
        : amp * Math.sin((2 * Math.PI * freq * i) / sampleRate)
    }
  }
  const buffer: FakeAudioBufferLike = {
    length,
    numberOfChannels: channels,
    sampleRate,
    duration: length / sampleRate,
    getChannelData: (channel: number) => data[Math.min(channel, channels - 1)]!,
    copyFromChannel(destination: Float32Array, channelNumber: number, startInChannel = 0): void {
      const source = data[Math.min(channelNumber, channels - 1)]!
      destination.set(source.subarray(startInChannel, startInChannel + destination.length))
    },
    copyToChannel(source: Float32Array, channelNumber: number, startInChannel = 0): void {
      const target = data[Math.min(channelNumber, channels - 1)]!
      target.set(source, startInChannel)
    },
  }
  // The library's `SoundSource` accepts the DOM `AudioBuffer`; the fake only
  // implements the subset the renderer touches, so cast at this boundary.
  return buffer as unknown as AudioBuffer
}

/* ------------------------------------------------------------------- params */

type ParamEvent =
  | { kind: "set"; time: number; value: number }
  | { kind: "linear"; time: number; value: number }
  | { kind: "exponential"; time: number; value: number }

export class FakeAudioParam {
  value: number
  private events: ParamEvent[] = []

  constructor(value = 0) {
    this.value = value
  }

  setValueAtTime(value: number, time: number): void {
    this.events.push({ kind: "set", value, time })
  }

  linearRampToValueAtTime(value: number, time: number): void {
    this.events.push({ kind: "linear", value, time })
  }

  exponentialRampToValueAtTime(value: number, time: number): void {
    this.events.push({ kind: "exponential", value, time })
  }

  cancelScheduledValues(time: number): void {
    this.events = this.events.filter((event) => event.time < time)
  }

  /** Evaluate the automated value at timeline time `t`. */
  valueAt(t: number): number {
    let current = this.value
    let previousTime = 0
    let previousValue = this.value
    for (const event of this.events) {
      if (t < event.time) {
        const span = event.time - previousTime
        if (event.kind === "linear" && span > 0) {
          const k = (t - previousTime) / span
          return previousValue + (event.value - previousValue) * k
        }
        if (event.kind === "exponential" && previousValue > 0 && event.value > 0 && span > 0) {
          const k = (t - previousTime) / span
          return previousValue * Math.pow(event.value / previousValue, k)
        }
        return current
      }
      current = event.value
      previousValue = event.value
      previousTime = event.time
    }
    return current
  }
}

/* --------------------------------------------------------------------- nodes */

export class FakeAudioNode {
  readonly context: FakeOfflineAudioContext
  readonly frame: Float32Array
  outgoing: FakeAudioNode[] = []
  inputs: FakeAudioNode[] = []
  disconnected = false

  constructor(context: FakeOfflineAudioContext, channels: number) {
    this.context = context
    this.frame = new Float32Array(channels)
  }

  connect(destination: FakeAudioNode): FakeAudioNode {
    this.outgoing.push(destination)
    destination.inputs.push(this)
    return destination
  }

  disconnect(): void {
    for (const destination of this.outgoing) {
      destination.inputs = destination.inputs.filter((node) => node !== this)
    }
    for (const source of this.inputs) {
      source.outgoing = source.outgoing.filter((node) => node !== this)
    }
    this.outgoing = []
    this.inputs = []
    this.disconnected = true
  }

  /** Render one output frame into `this.frame`. Input frames are already
   *  rendered because the context walks nodes in topological order. */
  renderFrame(_index: number, _time: number, _sampleRate: number): void {
    // Base node has no processing.
  }
}

export class FakeGainNode extends FakeAudioNode {
  gain = new FakeAudioParam(1)

  override renderFrame(): void {
    this.frame.fill(0)
    const level = this.gain.valueAt(this.context.currentTime)
    for (const input of this.inputs) {
      for (let c = 0; c < this.frame.length; c++) {
        this.frame[c] += input.frame[c] * level
      }
    }
  }
}

export class FakeStereoPannerNode extends FakeAudioNode {
  pan = new FakeAudioParam(0)

  override renderFrame(): void {
    this.frame.fill(0)
    const p = Math.max(-1, Math.min(1, this.pan.valueAt(this.context.currentTime)))
    // Equal-power pan law (matches the Web Audio StereoPanner spec and the
    // real engine probe): angle = (pan + 1) * PI / 4.
    const angle = ((p + 1) * Math.PI) / 4
    const leftGain = Math.cos(angle)
    const rightGain = Math.sin(angle)
    const mono = this.inputs[0]?.frame[0] ?? 0
    if (this.frame.length >= 2) {
      this.frame[0] = mono * leftGain
      this.frame[1] = mono * rightGain
    } else {
      this.frame[0] = (mono * (leftGain + rightGain)) / 2
    }
    for (let c = 2; c < this.frame.length; c++) this.frame[c] = mono
  }
}

export class FakeOscillatorNode extends FakeAudioNode {
  type = "sine"
  frequency = new FakeAudioParam(440)
  detune = new FakeAudioParam(0)
  onended: (() => void) | null = null

  private startWhen = 0
  private stopWhen = Number.POSITIVE_INFINITY
  private phase = 0

  start(when = 0): void {
    this.startWhen = Number.isFinite(when) ? when : 0
  }

  stop(when?: number): void {
    this.stopWhen = typeof when === "number" ? when : this.context.currentTime
  }

  override renderFrame(_index: number, time: number, sampleRate: number): void {
    this.frame.fill(0)
    if (time < this.startWhen || time >= this.stopWhen) return
    const freq = this.frequency.valueAt(time) * Math.pow(2, this.detune.valueAt(time) / 1200)
    this.phase = (this.phase + (2 * Math.PI * freq) / sampleRate) % (2 * Math.PI)
    const phase = this.phase
    let sample: number
    switch (this.type) {
      case "square":
        sample = phase < Math.PI ? 1 : -1
        break
      case "sawtooth":
        sample = phase / Math.PI - 1
        break
      case "triangle":
        sample = (2 / Math.PI) * Math.asin(Math.sin(phase))
        break
      default:
        sample = Math.sin(phase)
    }
    for (let c = 0; c < this.frame.length; c++) this.frame[c] = sample
  }
}

export class FakeBufferSourceNode extends FakeAudioNode {
  buffer: FakeAudioBufferLike | null = null
  loop = false
  playbackRate = new FakeAudioParam(1)
  detune = new FakeAudioParam(0)
  onended: (() => void) | null = null

  private startWhen = 0
  private stopWhen = Number.POSITIVE_INFINITY
  private offsetFrames = 0
  private spriteDuration: number | null = null
  private position = 0

  start(when?: number, offset?: number, duration?: number): void {
    this.startWhen = when ?? 0
    if (typeof offset === "number" && this.buffer) {
      this.offsetFrames = offset * this.buffer.sampleRate
    }
    if (typeof duration === "number") this.spriteDuration = duration
    this.position = this.offsetFrames
  }

  stop(when?: number): void {
    this.stopWhen = typeof when === "number" ? when : this.context.currentTime
  }

  override renderFrame(_index: number, time: number, sampleRate: number): void {
    this.frame.fill(0)
    const buffer = this.buffer
    if (!buffer) return
    const endWhen = Math.min(
      this.stopWhen,
      this.startWhen + (this.spriteDuration ?? Number.POSITIVE_INFINITY),
    )
    if (time < this.startWhen || time >= endWhen) return

    const rate = this.playbackRate.valueAt(time) * Math.pow(2, this.detune.valueAt(time) / 1200)
    const index = Math.floor(this.position)
    const fraction = this.position - index
    const read = (channel: number): number => {
      const data = buffer.getChannelData(Math.min(channel, buffer.numberOfChannels - 1))
      let a = index
      let b = index + 1
      if (this.loop) {
        a = ((a % buffer.length) + buffer.length) % buffer.length
        b = (a + 1) % buffer.length
      } else if (a >= buffer.length) {
        return 0
      }
      const va = data[a] ?? 0
      const vb = this.loop ? (data[b] ?? 0) : (data[b] ?? va)
      return va + (vb - va) * fraction
    }
    for (let c = 0; c < this.frame.length; c++) this.frame[c] = read(c)
    this.position += rate
    if (this.loop && this.position >= buffer.length) this.position %= buffer.length
    // `sampleRate` is unused here because position is tracked in buffer frames
    // and the output clock is the context sample rate.
    void sampleRate
  }
}

export class FakeBiquadFilterNode extends FakeAudioNode {
  type = "lowpass"
  frequency = new FakeAudioParam(350)
  Q = new FakeAudioParam(1)
  gain = new FakeAudioParam(0)
  private lowpassState: Float32Array[] = []

  override renderFrame(_index: number, time: number, sampleRate: number): void {
    this.frame.fill(0)
    const input = this.inputs[0]
    if (!input) return
    if (this.lowpassState.length !== this.frame.length) {
      this.lowpassState = Array.from({ length: this.frame.length }, () => new Float32Array(1))
    }
    const cutoff = Math.max(20, Math.min(sampleRate / 2 - 1, this.frequency.valueAt(time)))
    const coefficient = 1 - Math.exp((-2 * Math.PI * cutoff) / sampleRate)
    for (let c = 0; c < this.frame.length; c++) {
      const x = input.frame[c]
      if (this.type === "lowpass") {
        const state = this.lowpassState[c]!
        state[0] += coefficient * (x - state[0])
        this.frame[c] = state[0]
      } else {
        // Band-pass / high-pass recipes only need to stay finite and audible
        // in the smoke tests; pass the signal through unchanged.
        this.frame[c] = x
      }
    }
  }
}

export class FakeDestinationNode extends FakeAudioNode {
  override renderFrame(): void {
    this.frame.fill(0)
    for (const input of this.inputs) {
      for (let c = 0; c < this.frame.length; c++) {
        this.frame[c] += input.frame[c]
      }
    }
  }
}

/* ----------------------------------------------------- offline context fake */

export interface FakeOfflineContextOptions {
  renderError?: Error
}

/** Every context created by the tests is retained here (the test itself owns
 *  the references; production code keeps none). Reset between tests. */
export const fakeOfflineInstances: FakeOfflineAudioContext[] = []

/** Live context doubles created during a test (for A3 coexistence checks). */
export const fakeLiveInstances: FakeLiveAudioContext[] = []

export class FakeOfflineAudioContext {
  readonly numberOfChannels: number
  readonly length: number
  readonly sampleRate: number
  readonly destination: FakeDestinationNode
  currentTime = 0
  readonly nodes: FakeAudioNode[] = []
  renderError?: Error

  constructor(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
    options?: FakeOfflineContextOptions,
  ) {
    this.numberOfChannels = numberOfChannels
    this.length = length
    this.sampleRate = sampleRate
    this.destination = new FakeDestinationNode(this, numberOfChannels)
    this.nodes.push(this.destination)
    this.renderError = options?.renderError
    fakeOfflineInstances.push(this)
  }

  createGain(): FakeGainNode {
    const node = new FakeGainNode(this, this.numberOfChannels)
    this.nodes.push(node)
    return node
  }

  createStereoPanner(): FakeStereoPannerNode {
    const node = new FakeStereoPannerNode(this, this.numberOfChannels)
    this.nodes.push(node)
    return node
  }

  createOscillator(): FakeOscillatorNode {
    const node = new FakeOscillatorNode(this, this.numberOfChannels)
    this.nodes.push(node)
    return node
  }

  createBufferSource(): FakeBufferSourceNode {
    const node = new FakeBufferSourceNode(this, this.numberOfChannels)
    this.nodes.push(node)
    return node
  }

  createBiquadFilter(): FakeBiquadFilterNode {
    const node = new FakeBiquadFilterNode(this, this.numberOfChannels)
    this.nodes.push(node)
    return node
  }

  createBuffer(channels: number, length: number, sampleRate: number): FakeAudioBufferLike {
    return createSineBuffer({ seconds: length / sampleRate, channels, sampleRate, amp: 1 })
  }

  async decodeAudioData(bytes: ArrayBuffer): Promise<FakeAudioBufferLike> {
    // Tests that exercise the URL branch mock fetch; the decoded payload is a
    // deterministic tone regardless of the (fake) bytes.
    void bytes
    return createSineBuffer({ seconds: 0.2, freq: 440, amp: 0.5, sampleRate: this.sampleRate })
  }

  startRendering(): Promise<FakeAudioBufferLike> {
    if (this.renderError) return Promise.reject(this.renderError)
    return Promise.resolve(this.render())
  }

  private render(): FakeAudioBufferLike {
    const channels = this.numberOfChannels
    const length = this.length
    const sampleRate = this.sampleRate
    const output: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(length))
    const order = topologicalOrder(this.nodes)
    for (let i = 0; i < length; i++) {
      const time = i / sampleRate
      this.currentTime = time
      for (const node of order) node.renderFrame(i, time, sampleRate)
      for (let c = 0; c < channels; c++) {
        output[c]![i] = this.destination.frame[c] ?? 0
      }
    }
    return {
      length,
      numberOfChannels: channels,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (channel: number) => output[Math.min(channel, channels - 1)]!,
      copyFromChannel() {},
      copyToChannel() {},
    }
  }
}

function topologicalOrder(nodes: FakeAudioNode[]): FakeAudioNode[] {
  const indegree = new Map<FakeAudioNode, number>()
  for (const node of nodes) indegree.set(node, 0)
  for (const node of nodes) {
    for (const destination of node.outgoing) {
      indegree.set(destination, (indegree.get(destination) ?? 0) + 1)
    }
  }
  const queue = nodes.filter((node) => (indegree.get(node) ?? 0) === 0)
  const order: FakeAudioNode[] = []
  while (queue.length > 0) {
    const node = queue.shift()!
    order.push(node)
    for (const destination of node.outgoing) {
      const next = (indegree.get(destination) ?? 0) - 1
      indegree.set(destination, next)
      if (next === 0) queue.push(destination)
    }
  }
  // Our graphs are DAGs; append anything unexpected rather than dropping it.
  for (const node of nodes) if (!order.includes(node)) order.push(node)
  return order
}

/* -------------------------------------------------------------- live context */

/** Minimal live `AudioContext` wiring double for jsdom coexistence tests.
 *  It records every node it creates so a test can prove rendering does not
 *  touch the live graph. */
export class FakeLiveAudioContext {
  state: "suspended" | "running" | "closed" = "running"
  currentTime = 0
  sampleRate = 44100
  readonly destination: FakeLiveNode = new FakeLiveNode("destination")
  readonly createdNodes: FakeLiveNode[] = []
  closed = false

  constructor() {
    fakeLiveInstances.push(this)
  }

  createGain(): FakeLiveNode {
    const node = new FakeLiveNode("gain")
    this.createdNodes.push(node)
    return node
  }

  createBufferSource(): FakeLiveSourceNode {
    const node = new FakeLiveSourceNode()
    this.createdNodes.push(node)
    return node
  }

  createOscillator(): FakeLiveOscillatorNode {
    const node = new FakeLiveOscillatorNode()
    this.createdNodes.push(node)
    return node
  }

  createStereoPanner(): FakeLiveNode {
    const node = new FakeLiveNode("panner")
    this.createdNodes.push(node)
    return node
  }

  createBiquadFilter(): FakeLiveNode {
    const node = new FakeLiveNode("filter")
    this.createdNodes.push(node)
    return node
  }

  async resume(): Promise<void> {
    this.state = "running"
  }

  async suspend(): Promise<void> {
    this.state = "suspended"
  }

  async close(): Promise<void> {
    this.state = "closed"
    this.closed = true
  }
}

export class FakeLiveNode {
  readonly kind: string
  gain: FakeAudioParam = new FakeAudioParam(1)
  pan: FakeAudioParam = new FakeAudioParam(0)
  connectedTo: FakeLiveNode[] = []

  constructor(kind: string) {
    this.kind = kind
  }

  connect(destination: FakeLiveNode): FakeLiveNode {
    this.connectedTo.push(destination)
    return destination
  }

  disconnect(): void {}
}

export class FakeLiveSourceNode extends FakeLiveNode {
  buffer: unknown = null
  loop = false
  playbackRate = new FakeAudioParam(1)
  detune = new FakeAudioParam(0)
  onended: (() => void) | null = null
  startCalls: unknown[] = []
  stopCalls: number[] = []

  constructor() {
    super("buffer-source")
  }

  start(...args: unknown[]): void {
    this.startCalls.push(args)
  }

  stop(when?: number): void {
    this.stopCalls.push(when ?? 0)
  }
}

export class FakeLiveOscillatorNode extends FakeLiveNode {
  type = "sine"
  frequency = new FakeAudioParam(440)
  detune = new FakeAudioParam(0)
  onended: (() => void) | null = null

  constructor() {
    super("oscillator")
  }

  start(): void {}
  stop(): void {}
}

/** Install the DSP offline double (and optionally the live double) on
 *  `globalThis`, returning a restore function. */
export function installAudioDoubles(options: { live?: boolean } = {}): () => void {
  const globals = globalThis as Record<string, unknown>
  const savedOffline = globals.OfflineAudioContext
  const savedAudio = globals.AudioContext
  globals.OfflineAudioContext = FakeOfflineAudioContext
  if (options.live) globals.AudioContext = FakeLiveAudioContext
  return () => {
    if (savedOffline === undefined) delete globals.OfflineAudioContext
    else globals.OfflineAudioContext = savedOffline
    if (savedAudio === undefined) delete globals.AudioContext
    else globals.AudioContext = savedAudio
    fakeOfflineInstances.length = 0
    fakeLiveInstances.length = 0
  }
}
