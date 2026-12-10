// Stress: create / connect / disconnect / abandon worklet nodes for many rounds, with --expose-gc, and report the
// heap, the native nodes still in the graph and the process calls per round. Not part of the suite; run with:
//   node --expose-gc tests/audio-worklet-stress.mjs
//
// The fake context models a runtime's: a native node is in the graph while it is connected (to something, or to a gain
// that reaches the destination), and is released when its last connection goes.
import assert from "node:assert/strict";

const files = new Map();
globalThis.migo = {
  getFileSystemManager: () => ({
    readFileSync(path) {
      if (!files.has(path)) throw new Error(`readFileSync:fail no such file or directory ${path}`);
      return files.get(path);
    },
  }),
};

class AudioNode {
  constructor(context) { this.context = context; this.connections = []; this.live = true; }
  connect(destination) { this.connections.push(destination); return destination; }
  disconnect(destination) {
    if (destination === undefined) { this.connections = []; this.live = false; this.context._release(this); }
    else { this.connections = this.connections.filter((d) => d !== destination); if (this.connections.length === 0) { this.live = false; this.context._release(this); } }
  }
}
class ScriptProcessorNode extends AudioNode {
  constructor(context, bufferSize, inputs, outputs) {
    super(context);
    this.bufferSize = bufferSize;
    this.inputs = inputs;
    this.outputs = outputs;
    this.handlers = [];
  }
  addEventListener(type, handler) { if (type === "audioprocess") this.handlers.push(handler); }
}
class GainNode extends AudioNode {
  constructor(context) { super(context); this.gain = { value: 1 }; }
}
class Buffer {
  constructor(channels, length) { this.channels = Array.from({ length: channels }, () => new Float32Array(length)); this.length = length; }
  getChannelData(c) { return this.channels[c]; }
}
class BaseAudioContext {
  constructor() {
    this.sampleRate = 48000;
    this.destination = new AudioNode(this);
    this.destination.live = true;
    // The graph's live nodes, as a runtime's audio thread holds them: a node leaves when its last connection does.
    this.liveNodes = new Set();
  }
  _release(node) {
    if (node !== this.destination) this.liveNodes.delete(node);
  }
  _keep(node) { if (node !== this.destination) this.liveNodes.add(node); }
  createScriptProcessor(bufferSize, inputs, outputs) {
    const node = new ScriptProcessorNode(this, bufferSize, inputs, outputs);
    this._keep(node);
    return node;
  }
  createGain() {
    const node = new GainNode(this);
    this._keep(node);
    return node;
  }
}
class AudioContext extends BaseAudioContext {}

const { installAudioWorklet } = await import("../src/audio-worklet.js");
const { AudioWorkletNode } = installAudioWorklet({ AudioContext, ScriptProcessorNode, AudioNode });

function block(node, playbackTime) {
  const input = new Buffer(Math.max(1, node.inputs), node.bufferSize);
  const output = new Buffer(Math.max(1, node.outputs), node.bufferSize);
  for (const handler of node.handlers) handler({ type: "audioprocess", playbackTime, inputBuffer: input, outputBuffer: output });
  return output;
}

const ctx = new AudioContext();
files.set("w.js", `
  registerProcessor("voice", class extends AudioWorkletProcessor {
    constructor() { super(); this.port.onmessage = () => {}; }
    process(inputs, outputs) { globalThis.__processed++; if (outputs[0].length) for (const c of outputs[0]) c.fill(0.1); return true; }
  });
`);
await ctx.audioWorklet.addModule("w.js");

// The heap measurement needs a synchronous GC. Without --expose-gc the counters still tell the story (live nodes,
// per-round calls), but the heap figure would be a product of lazy collection rather than growth, so the run stops
// with a note instead of a false result.
const gc = globalThis.gc;
if (typeof gc !== "function") {
  console.log("audio-worklet stress: skipped (run with `node --expose-gc tests/audio-worklet-stress.mjs` for the heap figure)");
  process.exit(0);
}

function measure() {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

const ROUNDS = 20000;
const BATCH = 200;
const heapAt = [];
const liveAt = [];
const callsAt = [];
for (let round = 1; round <= ROUNDS; round++) {
  const feed = new AudioNode(ctx);
  const node = new AudioWorkletNode(ctx, "voice", { outputChannelCount: [1] });
  feed.connect(node);
  node.connect(ctx.destination);
  globalThis.__processed = 0;
  block(node, 0);
  assert.equal(globalThis.__processed, 4, `round ${round} processes four quanta, not one more or fewer`);
  // The loop's own nodes are dropped here: disconnect, then abandon the JS references.
  node.disconnect();
  if (round % BATCH === 0) {
    // Let the loop turn: a node the page dropped is collected (its finalizer registered) only once a GC has run and
    // the registry has had a task to deliver it -- the same order a game's frames give it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    heapAt.push(measure());
    liveAt.push(ctx.liveNodes.size);
    callsAt.push(globalThis.__processed);
  }
}

console.log("heap samples (MB):", heapAt.map((h) => Math.round(h / (1024 * 1024))).join(" "));
console.log("live native nodes:", liveAt.join(" "));
console.log("process calls in the last round:", callsAt.join(" "));
assert.ok(Math.max(...liveAt) < BATCH, `live native nodes stayed bounded (${Math.max(...liveAt)})`);
assert.ok(new Set(callsAt).size === 1, "the last round of each batch processes the same number of quanta");
const growth = heapAt.at(-1) - heapAt[0];
console.log("heap growth over", ROUNDS, "rounds:", Math.round(growth / 1024), "KB");
assert.ok(growth < 8 * 1024 * 1024, `heap grew ${Math.round(growth / 1024)} KB`);
console.log("STRESS OK");
