// AudioWorklet over the runtime's ScriptProcessorNode (src/audio-worklet.js). The platform has no audioWorklet; Godot 4's
// web export loads a processor whatever its audio driver. A fake context stands in for the runtime: its
// ScriptProcessorNode records its handler, and the test hands it blocks as the audio thread would.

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
  constructor(context) { this.context = context; this.connections = []; }
  connect(destination) { this.connections.push(destination); return destination; }
  disconnect(destination) {
    if (destination === undefined) this.connections = [];
    else this.connections = this.connections.filter((d) => d !== destination);
  }
}
class ScriptProcessorNode extends AudioNode {
  constructor(context, bufferSize, inputs, outputs) {
    super(context);
    this.bufferSize = bufferSize;
    this.inputs = inputs;
    this.outputs = outputs;
    this.handlers = [];
    this.alive = true;
  }
  addEventListener(type, handler) { if (type === "audioprocess") this.handlers.push(handler); }
  // The runtime's own: a node disconnected from everything is released.
  disconnect(destination) {
    super.disconnect(destination);
    if (destination === undefined) this.alive = false;
  }
}
class GainNode extends AudioNode {
  constructor(context) { super(context); this.gain = { value: 1 }; this.alive = true; }
  disconnect(destination) {
    super.disconnect(destination);
    if (destination === undefined) this.alive = false;
  }
}
class Buffer {
  constructor(channels, length) { this.channels = Array.from({ length: channels }, () => new Float32Array(length)); this.length = length; }
  getChannelData(c) { return this.channels[c]; }
}
class BaseAudioContext {
  constructor() { this.sampleRate = 48000; this.destination = new AudioNode(this); this.nodes = []; }
  createScriptProcessor(bufferSize, inputs, outputs) {
    const node = new ScriptProcessorNode(this, bufferSize, inputs, outputs);
    this.nodes.push(node);
    return node;
  }
  createGain() {
    const node = new GainNode(this);
    this.nodes.push(node);
    return node;
  }
}
class AudioContext extends BaseAudioContext {}

const fake = { AudioContext, ScriptProcessorNode, AudioNode };
const { installAudioWorklet } = await import("../src/audio-worklet.js");
const { AudioWorkletNode } = installAudioWorklet(fake);

/// Hand the node one block, as the audio thread would, and return the event's output.
function block(node, playbackTime, fill = () => 0) {
  const input = new Buffer(Math.max(1, node.inputs), node.bufferSize);
  input.channels.forEach((data, c) => data.forEach((_, i) => { data[i] = fill(c, i); }));
  const output = new Buffer(Math.max(1, node.outputs), node.bufferSize);
  for (const handler of node.handlers) handler({ type: "audioprocess", playbackTime, inputBuffer: input, outputBuffer: output });
  return output;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const ctx = new AudioContext();
assert.equal(typeof ctx.audioWorklet.addModule, "function", "contexts have an audioWorklet");
assert.equal(ctx.audioWorklet, ctx.audioWorklet, "one per context");

// 1. addModule evaluates the script in the worklet's scope: registerProcessor, AudioWorkletProcessor, sampleRate.
files.set("worklets/tone.js", `
  class Tone extends AudioWorkletProcessor {
    static get parameterDescriptors() { return [{ name: "gain", defaultValue: 0.5, minValue: 0, maxValue: 1, automationRate: "k-rate" }]; }
    constructor(options) {
      super();
      this.calls = [];
      this.rate = sampleRate;
      this.options = options.processorOptions;
      this.port.onmessage = (event) => { this.port.postMessage({ echo: event.data }); };
    }
    process(inputs, outputs, parameters) {
      this.calls.push([inputs.length, inputs[0].length, outputs[0][0].length, currentFrame]);
      for (const channel of outputs[0]) channel.fill(parameters.gain[0]);
      globalThis.__lastTone = this;
      return true;
    }
  }
  registerProcessor("tone", Tone);
`);
await ctx.audioWorklet.addModule("worklets/tone.js");
await assert.rejects(ctx.audioWorklet.addModule("worklets/missing.js"), /no such file/, "a missing module rejects");
assert.throws(() => new AudioWorkletNode(ctx, "nope"), { name: "InvalidStateError" }, "an unregistered processor is refused");

// 2. A node runs its processor on a ScriptProcessorNode: each block is four quanta of 128 frames.
const node = new AudioWorkletNode(ctx, "tone", { outputChannelCount: [2], processorOptions: { voice: "a" } });
assert.ok(node instanceof AudioWorkletNode && node instanceof ScriptProcessorNode && node instanceof AudioNode);
assert.equal(node.bufferSize, 512);
assert.equal(node.outputs, 2);
assert.equal(node.connections[0] instanceof GainNode && node.connections[0].gain.value, 0, "kept in the graph by a silent path");
const out = block(node, 2.0);
const tone = globalThis.__lastTone;
assert.equal(tone.rate, 48000);
assert.deepEqual(tone.options, { voice: "a" });
assert.equal(tone.calls.length, 4);
assert.deepEqual(tone.calls.map((c) => c.slice(0, 3)), Array(4).fill([1, 0, 128]), "nothing connected in: an input of no channels");
assert.deepEqual(tone.calls.map((c) => c[3]), [96000, 96128, 96256, 96384], "currentFrame advances a quantum at a time");
assert.ok(out.channels.every((data) => data.every((s) => s === 0.5)), "the processor's output is the block's output");

// 3. Parameters: setValueAtTime takes effect at the quantum it falls in.
node.parameters.get("gain").setValueAtTime(0.25, 3.0 + 256 / 48000);
const later = block(node, 3.0);
assert.equal(later.channels[0][0], 0.5);
assert.equal(later.channels[0][256], 0.25);

// 4. Ports: messages cross as copies, after the sender's code has run.
const received = [];
node.port.onmessage = (event) => received.push(event.data);
const payload = { cmd: "chunk", data: new Float32Array([1, 2]) };
node.port.postMessage(payload);
payload.data[0] = 9;
assert.deepEqual(received, [], "not delivered synchronously");
await settle();
assert.equal(received.length, 1);
assert.deepEqual([...received[0].echo.data], [1, 2], "a copy: the sender's later write is not seen");

// 5. An input with channels once something is connected into the node.
const source = new AudioNode(ctx);
source.connect(node);
block(node, 4.0, (c, i) => i);
assert.equal(tone.calls.at(-1)[1], 2, "two input channels");

// 6. process() returning false ends it; a throw ends it and reports processorerror.
files.set("worklets/once.js", `
  registerProcessor("once", class extends AudioWorkletProcessor { process() { globalThis.__once = (globalThis.__once || 0) + 1; return false; } });
  registerProcessor("broken", class extends AudioWorkletProcessor { process() { throw new Error("boom"); } });
`);
await ctx.audioWorklet.addModule("worklets/once.js");
const once = new AudioWorkletNode(ctx, "once");
block(once, 0);
block(once, 0);
assert.equal(globalThis.__once, 1, "not called again after returning false");
const broken = new AudioWorkletNode(ctx, "broken");
let reported = null;
broken.onprocessorerror = (event) => { reported = event.type; };
const originalError = console.error;
console.error = () => {};
block(broken, 0);
console.error = originalError;
assert.equal(reported, "processorerror");

// 7. What this cannot be is refused, not half-done.
assert.throws(() => new AudioWorkletNode(ctx, "tone", { numberOfOutputs: 2 }), { name: "NotSupportedError" });
assert.throws(() => new AudioWorkletNode(ctx, "tone", { numberOfInputs: 0, numberOfOutputs: 0 }), { name: "NotSupportedError" });
files.set("worklets/dup.js", 'registerProcessor("tone", class extends AudioWorkletProcessor {}); registerProcessor("tone", class extends AudioWorkletProcessor {});');
await assert.rejects(ctx.audioWorklet.addModule("worklets/dup.js"), { name: "NotSupportedError" }, "a name is registered once in a module");

// 8. Installing twice changes nothing; a runtime without ScriptProcessorNode gets no worklet.
assert.deepEqual(installAudioWorklet(fake), {});
assert.deepEqual(installAudioWorklet({ AudioContext: class {} }), {});

// 9. A node leaves the graph when it is disconnected: its processor is not called again, its output is silence, and a
// connect brings it back.
globalThis.__calls = 0;
files.set("worklets/counted.js", `
  registerProcessor("counted", class extends AudioWorkletProcessor {
    process(inputs, outputs) { globalThis.__calls++; for (const c of outputs[0]) c.fill(0.75); return true; }
  });
`);
await ctx.audioWorklet.addModule("worklets/counted.js");
const counted = new AudioWorkletNode(ctx, "counted", { outputChannelCount: [2] });
block(counted, 0);
const processedBefore = globalThis.__calls;
assert.ok(processedBefore > 0);
counted.disconnect();
for (let i = 0; i < 50; i++) block(counted, i * 0.01);
assert.equal(globalThis.__calls, processedBefore, "not called after a disconnect");
const silent = block(counted, 100);
assert.ok(silent.channels.every((data) => data.every((s) => s === 0)), "silence while disconnected");
counted.connect(ctx.destination);
block(counted, 101);
assert.equal(globalThis.__calls, processedBefore + 4, "a connect resumes it");

// 9b. Disconnecting one destination of several keeps the node processing; disconnecting a target it never had leaves
// it as it was; disconnecting all stops it.
const multi = new AudioWorkletNode(ctx, "counted", { outputChannelCount: [1] });
const firstTarget = new GainNode(ctx);
const secondTarget = new GainNode(ctx);
multi.connect(firstTarget);
multi.connect(secondTarget);
block(multi, 0);
let mark = globalThis.__calls;
multi.disconnect(firstTarget);
block(multi, 0);
assert.equal(globalThis.__calls, mark + 4, "one destination dropped, still processing through the other");
multi.disconnect(firstTarget);
mark = globalThis.__calls;
block(multi, 0);
assert.equal(globalThis.__calls, mark + 4, "a target it no longer has is not held against it");
multi.disconnect();
mark = globalThis.__calls;
block(multi, 0);
assert.equal(globalThis.__calls, mark, "disconnecting all stops it");

// 10. Reloading a processor's name: the new nodes are built from the latest definition, and an old node keeps the one
// it was built from (a browser never changes a processor already running).
files.set("worklets/version1.js", 'registerProcessor("versioned", class extends AudioWorkletProcessor { process(i, o) { for (const c of o[0]) c.fill(0.25); return true; } });');
await ctx.audioWorklet.addModule("worklets/version1.js");
const oldNode = new AudioWorkletNode(ctx, "versioned", { outputChannelCount: [1] });
assert.equal(block(oldNode, 0).channels[0][0], 0.25);
files.set("worklets/version2.js", 'registerProcessor("versioned", class extends AudioWorkletProcessor { process(i, o) { for (const c of o[0]) c.fill(0.75); return true; } });');
await ctx.audioWorklet.addModule("worklets/version2.js");
const newNode = new AudioWorkletNode(ctx, "versioned", { outputChannelCount: [1] });
assert.equal(block(newNode, 0).channels[0][0], 0.75, "the new node uses the latest definition");
assert.equal(block(oldNode, 0).channels[0][0], 0.25, "the old node keeps its own");

// 11. A processor port closed before a message's microtask runs delivers nothing, in either direction.
globalThis.__heard = 0;
files.set("worklets/portclosed.js", `
  registerProcessor("portclosed", class extends AudioWorkletProcessor {
    constructor() { super(); this.port.onmessage = () => { globalThis.__heard++; }; }
    process() { return true; }
  });
`);
await ctx.audioWorklet.addModule("worklets/portclosed.js");
const portNode = new AudioWorkletNode(ctx, "portclosed", { outputChannelCount: [1] });
portNode.port.postMessage("in flight");
portNode.port.close();
await settle();
assert.equal(globalThis.__heard, 0, "a message in flight is not delivered after the port is closed");
const closedHeard = [];
const closing = new AudioWorkletNode(ctx, "tone", { outputChannelCount: [1] });
closing.port.onmessage = (event) => closedHeard.push(event.data);
closing.port.postMessage("lost");
closing.port.close();
await settle();
assert.deepEqual(closedHeard, [], "nor on the page's end");

// 12. A processor that returned false or threw is never called again, and its error is reported once.
files.set("worklets/stop.js", `
  registerProcessor("stops", class extends AudioWorkletProcessor { process() { globalThis.__stops = (globalThis.__stops || 0) + 1; return false; } });
  registerProcessor("throws", class extends AudioWorkletProcessor { process() { globalThis.__throws = (globalThis.__throws || 0) + 1; throw new Error("boom"); } });
`);
await ctx.audioWorklet.addModule("worklets/stop.js");
globalThis.__stops = 0;
const stops = new AudioWorkletNode(ctx, "stops", { outputChannelCount: [1] });
for (let i = 0; i < 20; i++) block(stops, i * 0.01);
assert.equal(globalThis.__stops, 1, "a false-returning processor is called once");
globalThis.__throws = 0;
let errorEvents = 0;
const throws = new AudioWorkletNode(ctx, "throws", { outputChannelCount: [1] });
throws.onprocessorerror = () => errorEvents++;
console.error = () => {};
for (let i = 0; i < 20; i++) block(throws, i * 0.01);
console.error = originalError;
assert.equal(globalThis.__throws, 1, "a throwing processor is called once");
assert.equal(errorEvents, 1, "its error is reported once");

// 12b. What a stopped processor leaves behind: the quanta it wrote before returning are kept, the rest of its block
// and every block after it is silence of the same size and channels -- no dropped or re-rendered frames.
files.set("worklets/stops-abruptly.js", `
  registerProcessor("stops-abruptly", class extends AudioWorkletProcessor {
    constructor() { super(); this.n = 0; }
    process(inputs, outputs) {
      this.n++;
      for (const c of outputs[0]) c.fill(0.5);
      return this.n < 6;
    }
  });
`);
await ctx.audioWorklet.addModule("worklets/stops-abruptly.js");
const abrupt = new AudioWorkletNode(ctx, "stops-abruptly", { outputChannelCount: [2] });
const abruptFirst = block(abrupt, 0);
assert.deepEqual([abruptFirst.channels.length, abruptFirst.channels[0].length], [2, 512]);
const abruptSecond = block(abrupt, 0.02);
assert.deepEqual([abruptSecond.channels.length, abruptSecond.channels[0].length], [2, 512], "the size stays");
assert.equal(abruptSecond.channels[0][128], 0.5, "the quantum whose call returned false keeps its output");
assert.equal(abruptSecond.channels[0][256], 0, "the quanta after it are silence");
for (let i = 0; i < 5; i++) {
  const out = block(abrupt, 0.1 + i * 0.01);
  assert.equal(out.channels.length, 2);
  assert.ok(out.channels.every((data) => data.length === 512 && data.every((s) => s === 0)), "silence, same size");
}

// 12c. A node with no input still runs: a generator (numberOfInputs: 0) is what output-only processors are for.
files.set("worklets/generator.js", 'registerProcessor("generator", class extends AudioWorkletProcessor { process(inputs, outputs) { for (const c of outputs[0]) c.fill(1); return true; } });');
await ctx.audioWorklet.addModule("worklets/generator.js");
const generator = new AudioWorkletNode(ctx, "generator", { numberOfInputs: 0, outputChannelCount: [1] });
const generated = block(generator, 0);
assert.equal(generated.channels[0][0], 1, "a generator runs with no input");

// 13. Long-running create / connect / disconnect / drop: live native nodes and per-round calls stay bounded.
files.set("worklets/bounded.js", 'registerProcessor("bounded", class extends AudioWorkletProcessor { process() { globalThis.__live++; return true; } });');
await ctx.audioWorklet.addModule("worklets/bounded.js");
const rounds = [];
for (let round = 0; round < 500; round++) {
  const feed = new AudioNode(ctx);
  const node2 = new AudioWorkletNode(ctx, "bounded", { outputChannelCount: [1] });
  feed.connect(node2);
  node2.connect(ctx.destination);
  globalThis.__live = 0;
  block(node2, 0);
  rounds.push(globalThis.__live);
  node2.disconnect();
}
assert.ok(rounds.every((count) => count === rounds[0]), "each round processes the same number of quanta");
const liveNative = ctx.nodes.filter((native) => native.alive !== false).length;
assert.ok(liveNative < 50, `live native nodes (${liveNative}) do not grow with the 500 rounds`);

console.log("AUDIO WORKLET TEST PASSED");
