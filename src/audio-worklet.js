// AudioWorklet over the runtime's ScriptProcessorNode.
//
// The platform's WebAudioContext has no audioWorklet: its API reference names none, and createScriptProcessor is how it
// runs script on audio. A web game that uses a worklet stops at `ctx.audioWorklet.addModule` -- Godot 4's web export
// loads its position-reporting processor whatever its audio driver, and its default driver is a worklet.
//
// Here the processors run on the game's own thread, on a ScriptProcessorNode: each of its blocks is cut into the
// 128-frame render quanta a processor's process() is called with. What content sees is the AudioWorklet API --
// addModule, registerProcessor, AudioWorkletProcessor and its port, AudioWorkletNode with its port and parameters. What
// it costs is the ScriptProcessorNode's latency (two blocks of BLOCK frames) and that a processor shares the game's
// thread, which is where a single-threaded web export's audio is mixed anyway.

import { readScript } from "./worker.js";
import DOMException from "./dom-exception.js";

const QUANTUM = 128;
// Frames per ScriptProcessorNode block: four quanta. Smaller than a game's own output buffer (Godot's is about 1024
// frames), so a block never asks for more than the processor has been given; ~21 ms of latency at 48 kHz.
const BLOCK = 512;

// --- MessagePort, in-thread -------------------------------------------------------------------------------------------

/// A copy of `value` as postMessage would deliver it: a structured clone of the kinds a game posts to its processor.
function cloneMessage(value, seen = new Map()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  let copy;
  if (ArrayBuffer.isView(value)) {
    copy = value.slice();
  } else if (value instanceof ArrayBuffer) {
    copy = value.slice(0);
  } else if (Array.isArray(value)) {
    copy = [];
    seen.set(value, copy);
    for (const item of value) copy.push(cloneMessage(item, seen));
    return copy;
  } else if (value instanceof Map) {
    copy = new Map();
    seen.set(value, copy);
    for (const [k, v] of value) copy.set(cloneMessage(k, seen), cloneMessage(v, seen));
    return copy;
  } else if (value instanceof Set) {
    copy = new Set();
    seen.set(value, copy);
    for (const v of value) copy.add(cloneMessage(v, seen));
    return copy;
  } else if (value instanceof Date) {
    copy = new Date(value.getTime());
  } else {
    copy = {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) copy[key] = cloneMessage(value[key], seen);
    return copy;
  }
  seen.set(value, copy);
  return copy;
}

class WorkletPort {
  constructor() {
    this._peer = null;
    this._listeners = [];
    this._closed = false;
    this.onmessage = null;
    this.onmessageerror = null;
  }

  /// Delivered to the other end on a later microtask, as a copy: after the caller's own code has run, before the next
  /// block -- what a message between the game and the audio thread amounts to here. A port closed before the microtask
  /// runs -- either end -- delivers nothing: closing is final, and a message in flight is lost as HTML's disentangled
  /// ports lose it.
  postMessage(message) {
    const peer = this._peer;
    if (this._closed || peer === null || peer._closed) return;
    const data = cloneMessage(message);
    queueMicrotask(() => {
      if (this._closed || peer._closed) return;
      peer._deliver(data);
    });
  }

  _deliver(data) {
    if (this._closed) return;
    const event = { type: "message", data, target: this, currentTarget: this, ports: [] };
    for (const handler of [this.onmessage, ...this._listeners]) {
      if (typeof handler !== "function") continue;
      try {
        handler.call(this, event);
      } catch (error) {
        console.error("[migo-web-adapter] an AudioWorklet message handler threw:", error);
      }
    }
  }

  addEventListener(type, listener) {
    if (type === "message" && typeof listener === "function" && !this._listeners.includes(listener)) this._listeners.push(listener);
  }

  removeEventListener(type, listener) {
    if (type !== "message") return;
    const at = this._listeners.indexOf(listener);
    if (at !== -1) this._listeners.splice(at, 1);
  }

  start() {}

  close() {
    this._closed = true;
  }
}

function portPair() {
  const a = new WorkletPort();
  const b = new WorkletPort();
  a._peer = b;
  b._peer = a;
  return [a, b];
}

// --- AudioParam for a processor's parameterDescriptors ---------------------------------------------------------------

/// A parameter as a processor sees it: one value per quantum (k-rate), taken from the events scheduled on it.
class WorkletParam {
  constructor(descriptor, initial) {
    this.defaultValue = descriptor.defaultValue ?? 0;
    this.minValue = descriptor.minValue ?? -3.4028234663852886e38;
    this.maxValue = descriptor.maxValue ?? 3.4028234663852886e38;
    this.automationRate = descriptor.automationRate ?? "a-rate";
    this._value = initial ?? this.defaultValue;
    this._events = [];
  }

  get value() {
    return this._value;
  }

  set value(v) {
    this._events.length = 0;
    this._value = Number(v);
  }

  setValueAtTime(value, time) {
    this._events.push({ time: Number(time), value: Number(value) });
    this._events.sort((x, y) => x.time - y.time);
    return this;
  }

  // Ramps arrive at their value at their end time: a k-rate approximation.
  linearRampToValueAtTime(value, time) {
    return this.setValueAtTime(value, time);
  }

  exponentialRampToValueAtTime(value, time) {
    return this.setValueAtTime(value, time);
  }

  setTargetAtTime(value, time) {
    return this.setValueAtTime(value, time);
  }

  cancelScheduledValues(time) {
    this._events = this._events.filter((event) => event.time < Number(time));
    return this;
  }

  _at(time) {
    while (this._events.length > 0 && this._events[0].time <= time) this._value = this._events.shift().value;
    return Math.min(this.maxValue, Math.max(this.minValue, this._value));
  }
}

// --- AudioWorklet, one per context ----------------------------------------------------------------------------------

let constructingPort = null;

/// The base of the processors content registers. Its port is the one the node being constructed holds the other end of.
class AudioWorkletProcessor {
  constructor() {
    if (constructingPort === null) throw new TypeError("AudioWorkletProcessor is constructed by an AudioWorkletNode");
    this.port = constructingPort;
  }
}

class AudioWorklet {
  constructor(context) {
    this._context = context;
    // name -> { processor, descriptors }. A name registered again by a later addModule takes the latest definition --
    // a module a game reloads (or a second module of the same name, which browser games use to hot-swap a processor) --
    // while nodes already built keep the definition they were built from (each node holds its processor instance), so
    // reloading never changes the behaviour of a node that is already playing.
    this._processors = new Map();
    // The names one module has registered so far, so the same name twice within one script is still the error it is in
    // a browser. null outside an addModule evaluation.
    this._registering = null;
    const worklet = this;
    // AudioWorkletGlobalScope: what a processor script sees before the game's globals.
    this._scope = {
      AudioWorkletProcessor,
      registerProcessor(name, processor) {
        name = String(name);
        if (name === "") throw new DOMException("a processor needs a name", "NotSupportedError");
        if (worklet._registering !== null && worklet._registering.has(name)) {
          throw new DOMException(`a processor "${name}" is already registered`, "NotSupportedError");
        }
        if (typeof processor !== "function" || !(processor.prototype instanceof AudioWorkletProcessor || processor === AudioWorkletProcessor)) {
          throw new TypeError("registerProcessor takes a class extending AudioWorkletProcessor");
        }
        const descriptors = processor.parameterDescriptors;
        if (worklet._registering !== null) worklet._registering.add(name);
        worklet._processors.set(name, { processor, descriptors: Array.isArray(descriptors) ? descriptors : [] });
      },
      sampleRate: context.sampleRate,
      currentFrame: 0,
      currentTime: 0,
    };
  }

  /// Evaluates the processor script at `url` (a path in the game's package, a blob: or data: URL) in the worklet's
  /// scope. Rejects with what stopped it. A definition the script registers again replaces the old one for nodes built
  /// from now on; nodes already built are untouched.
  addModule(url) {
    try {
      const source = readScript(url);
      const run = new Function("__migoWorkletScope", "with (__migoWorkletScope) {\n" + source + "\n}");
      const previous = this._registering;
      this._registering = new Set();
      try {
        run.call(this._scope, this._scope);
      } finally {
        this._registering = previous;
      }
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
  }
}

const worklets = new WeakMap();
function workletOf(context) {
  let worklet = worklets.get(context);
  if (worklet === undefined) {
    worklet = new AudioWorklet(context);
    worklets.set(context, worklet);
  }
  return worklet;
}

// --- AudioWorkletNode -----------------------------------------------------------------------------------------------

const nodeState = new WeakMap();
// The worklet nodes something is connected into: only those hand their processor an input with channels, as a node
// with nothing connected gets an input of none.
const fed = new WeakSet();

// A node dropped without ever being disconnected still holds its native ScriptProcessorNode and its silent gain:
// release the underlying audio resources when the node is collected, as audio.js releases an Audio element's context.
// The silent gain's path to the destination is what keeps the native node in the graph; letting it go frees both, and
// the ports close so a message already in flight is not delivered to a node that is gone. Best-effort, as audio.js's
// Audio finalizer is: a runtime without FinalizationRegistry keeps them until the context goes.
const nodeFinalizer = typeof FinalizationRegistry === "function"
  ? new FinalizationRegistry((resources) => {
      try {
        if (resources.silentPath && typeof resources.silentPath.disconnect === "function") resources.silentPath.disconnect();
      } catch (_) {
        /* ignore */
      }
      try {
        resources.nodePort.close();
        resources.processorPort.close();
      } catch (_) {
        /* ignore */
      }
    })
  : null;

/// The output the runtime reads for a node that is not processing: zeros, whatever the buffer held.
function silence(event, channels, from = 0) {
  for (let c = 0; c < channels; c++) {
    try {
      const data = event.outputBuffer.getChannelData(c);
      data.fill(0, from);
    } catch (_) {
      return;
    }
  }
}

function runBlock(node, event) {
  const state = nodeState.get(node);
  if (!state || !state.active || state.suspended) {
    // A node out of the graph, or one whose processor has ended, contributes silence while its native block still
    // runs -- and its processor is not called.
    if (state && state.outputChannels > 0) silence(event, state.outputChannels);
    return;
  }
  const { worklet, processor, parameters, inputChannels, outputChannels } = state;
  const scope = worklet._scope;
  const rate = scope.sampleRate;
  const inputData = [];
  for (let c = 0; c < inputChannels; c++) inputData.push(event.inputBuffer.getChannelData(c));
  const outputData = [];
  for (let c = 0; c < outputChannels; c++) outputData.push(event.outputBuffer.getChannelData(c));
  const values = {};
  for (let at = 0; at + QUANTUM <= event.outputBuffer.length; at += QUANTUM) {
    scope.currentTime = event.playbackTime + at / rate;
    scope.currentFrame = Math.round(scope.currentTime * rate);
    const inputs = state.numberOfInputs === 0 ? [] : [fed.has(node) ? inputData.map((d) => d.subarray(at, at + QUANTUM)) : []];
    const outputs = state.numberOfOutputs === 0 ? [] : [outputData.map((d) => d.subarray(at, at + QUANTUM))];
    for (const [name, param] of parameters) {
      const block = values[name] || (values[name] = new Float32Array(1));
      block[0] = param._at(scope.currentTime);
    }
    let keepGoing;
    try {
      keepGoing = processor.process(inputs, outputs, values);
    } catch (error) {
      // Stopped before the handler runs, so a block that arrives while it does -- or a second one -- does nothing:
      // the error is reported once. The rest of this block is silence, as the stopped processor would have written.
      state.active = false;
      stopProcessing(node, state);
      silence(event, outputChannels, at + QUANTUM);
      console.error("[migo-web-adapter] AudioWorkletProcessor.process threw:", error);
      const handler = node.onprocessorerror;
      if (typeof handler === "function") {
        try {
          handler.call(node, { type: "processorerror", error, target: node, currentTarget: node });
        } catch (e) {
          console.error("[migo-web-adapter] onprocessorerror threw:", e);
        }
      }
      return;
    }
    if (!keepGoing) {
      // The processor has ended: it is never called again, and the node stops pulling itself through the graph. What
      // it wrote before returning -- this quantum included -- is kept; the quanta after it are silence.
      state.active = false;
      stopProcessing(node, state);
      silence(event, outputChannels, at + QUANTUM);
      return;
    }
  }
}

/// Takes a node out of processing without closing it for good: a disconnect. Its silent path is let go so nothing
/// pulls it through the graph, and its processor is not called again until something is connected again -- to it or
/// from it. The page's own connections were taken down by the disconnect that came here.
function suspend(node, state) {
  if (state.suspended) return;
  state.suspended = true;
  state.destinations.clear();
  detachSilentPath(node, state);
}

/// Puts a suspended node back in the graph: the silent path again, so a node connected to nothing downstream (a
/// position reporter) is still processed, as it was before the disconnect. A processor that has ended stays ended.
function resume(node, state) {
  if (!state.suspended || !state.active) return;
  state.suspended = false;
  attachSilentPath(node, state);
}

/// A processor that returned false or threw is done for good; the silent path that kept it pulled is let go. Its own
/// connections are the page's to keep, and are left as they are.
function stopProcessing(node, state) {
  detachSilentPath(node, state);
}

function attachSilentPath(node, state) {
  if (state.silentAttached) return;
  if (typeof state.nativeConnect !== "function") return;
  const silent = state.silentPath;
  state.silentAttached = true;
  try {
    state.nativeConnect.call(node, silent);
  } catch (error) {
    state.silentAttached = false;
    return;
  }
  if (silent && typeof silent.connect === "function") {
    try {
      silent.connect(state.context.destination);
    } catch (_) {
      /* the destination is gone with the context */
    }
  }
}

function detachSilentPath(node, state) {
  const silent = state.silentPath;
  if (state.silentAttached) {
    state.silentAttached = false;
    if (silent && state.nativeDisconnect) {
      try {
        state.nativeDisconnect.call(node, silent);
      } catch (_) {
        /* already disconnected */
      }
    }
  }
  if (silent && typeof silent.disconnect === "function") {
    try {
      silent.disconnect();
    } catch (_) {
      /* already gone */
    }
  }
}

export function installAudioWorklet(global) {
  const AudioContextClass = global.AudioContext;
  const ScriptProcessorNode = global.ScriptProcessorNode;
  const AudioNode = global.AudioNode;
  if (typeof AudioContextClass !== "function" || typeof ScriptProcessorNode !== "function") return {};
  const base = Object.getPrototypeOf(AudioContextClass.prototype) && "createScriptProcessor" in Object.getPrototypeOf(AudioContextClass.prototype)
    ? Object.getPrototypeOf(AudioContextClass.prototype)
    : AudioContextClass.prototype;
  if ("audioWorklet" in base) return {};

  Object.defineProperty(base, "audioWorklet", {
    get() {
      return workletOf(this);
    },
    enumerable: true,
    configurable: true,
  });

  const scriptProcessorPrototype = ScriptProcessorNode.prototype;

  // The graph's own connect and disconnect: the most derived implementation on a ScriptProcessorNode's chain,
  // captured before the observation wrapper below -- including a runtime's own override that releases its audio
  // resources -- so the node's own plumbing never re-enters it.
  function graphMethod(name) {
    for (let o = scriptProcessorPrototype; o; o = Object.getPrototypeOf(o)) {
      const descriptor = Object.getOwnPropertyDescriptor(o, name);
      if (descriptor && typeof descriptor.value === "function") return descriptor.value;
    }
    return null;
  }
  const nativeConnect = graphMethod("connect");
  const nativeDisconnect = graphMethod("disconnect");

  // A separate observation step, used by the worklet node's own connect: what was connected into a worklet node gives
  // its processor an input, and brings a suspended one back.
  function observeConnect(destination) {
    if (destination && nodeState.has(destination)) {
      fed.add(destination);
      const target = nodeState.get(destination);
      if (target) resume(destination, target);
    }
  }

  // A connection into a worklet node is what gives its processor an input, and brings a disconnected one back. The
  // wrapper only observes -- the page's own connect is the graph's own -- so it is harmless for every node. It is put
  // on both the base prototype and the runtime's own ScriptProcessorNode prototype when they differ, so a source of
  // either kind feeding a worklet node is seen; observing twice is safe.
  const connectPrototypes = new Set();
  for (const proto of [AudioNode && AudioNode.prototype, scriptProcessorPrototype]) {
    if (!proto) continue;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "connect");
    if (descriptor && typeof descriptor.value === "function" && !descriptor.value._migoWorkletAware) connectPrototypes.add(proto);
  }
  for (const proto of connectPrototypes) {
    const pageConnect = proto.connect;
    const wrapped = function (destination, ...rest) {
      const result = pageConnect.call(this, destination, ...rest);
      observeConnect(destination);
      return result;
    };
    wrapped._migoWorkletAware = true;
    proto.connect = wrapped;
  }

  function AudioWorkletNode(context, name, options = {}) {
    if (!new.target) throw new TypeError("AudioWorkletNode must be constructed with new");
    const worklet = workletOf(context);
    // The definition in the registry now: a module loaded later that registers the same name replaces it for the
    // nodes built after it, never for this one -- the processor instance below keeps the class it was built from.
    const definition = worklet._processors.get(String(name));
    if (!definition) throw new DOMException(`no processor "${name}" is registered: addModule first`, "InvalidStateError");
    const numberOfInputs = options.numberOfInputs ?? 1;
    const numberOfOutputs = options.numberOfOutputs ?? 1;
    if (numberOfInputs > 1 || numberOfOutputs > 1) {
      throw new DOMException("an AudioWorkletNode here has at most one input and one output", "NotSupportedError");
    }
    if (numberOfInputs === 0 && numberOfOutputs === 0) {
      throw new DOMException("an AudioWorkletNode needs an input or an output", "NotSupportedError");
    }
    const inputChannels = numberOfInputs === 0 ? 0 : (options.channelCount ?? 2);
    const outputChannels = numberOfOutputs === 0
      ? 0
      : (Array.isArray(options.outputChannelCount) && options.outputChannelCount.length > 0 ? options.outputChannelCount[0] : inputChannels || 1);

    const node = context.createScriptProcessor(BLOCK, inputChannels, outputChannels);
    Object.setPrototypeOf(node, new.target.prototype);

    const [nodePort, processorPort] = portPair();
    const parameters = new Map();
    const initial = options.parameterData || {};
    for (const descriptor of definition.descriptors) {
      parameters.set(descriptor.name, new WorkletParam(descriptor, initial[descriptor.name]));
    }
    constructingPort = processorPort;
    let processor;
    try {
      processor = new definition.processor({
        numberOfInputs,
        numberOfOutputs,
        outputChannelCount: [outputChannels],
        parameterData: initial,
        processorOptions: cloneMessage(options.processorOptions),
      });
    } finally {
      constructingPort = null;
    }
    // An AudioWorkletNode is processed whether or not anything downstream reads it (a node that only reports, like
    // Godot's position processor, is connected to nothing): a silent path to the destination keeps it in the graph
    // until the page disconnects it.
    const silentPath = context.createGain();
    silentPath.gain.value = 0;
    const state = {
      worklet, processor, parameters, inputChannels, outputChannels, numberOfInputs, numberOfOutputs,
      port: nodePort, active: true, suspended: false, onprocessorerror: null,
      context, silentPath, silentAttached: false, destinations: new Set(),
      nativeConnect, nativeDisconnect,
    };
    nodeState.set(node, state);
    // The listener holds the node weakly: a node the page has dropped must not be kept alive by the audio engine's own
    // listener (a browser's node is collected when unreachable, and its processor with it).
    const ref = typeof WeakRef === "function" ? new WeakRef(node) : { deref: () => node };
    node.addEventListener("audioprocess", (event) => {
      const target = ref.deref();
      if (target) runBlock(target, event);
    });
    attachSilentPath(node, state);
    if (nodeFinalizer) nodeFinalizer.register(node, { silentPath, nodePort, processorPort }, ref);
    return node;
  }
  AudioWorkletNode.prototype = Object.create(ScriptProcessorNode.prototype, {
    constructor: { value: AudioWorkletNode, writable: true, configurable: true },
    port: { get() { return nodeState.get(this)?.port; }, enumerable: true, configurable: true },
    parameters: { get() { return nodeState.get(this)?.parameters; }, enumerable: true, configurable: true },
    onprocessorerror: {
      get() { return nodeState.get(this)?.onprocessorerror ?? null; },
      set(handler) { const state = nodeState.get(this); if (state) state.onprocessorerror = typeof handler === "function" ? handler : null; },
      enumerable: true,
      configurable: true,
    },
    // A worklet node's connect is the graph's own, then the page's connection is recorded: an output connection is
    // what keeps it processing, and any connection (into it too, as a position reporter's source makes) brings a
    // suspended node back.
    connect: {
      value: function (destination, ...rest) {
        const state = nodeState.get(this);
        const result = nativeConnect ? nativeConnect.call(this, destination, ...rest) : undefined;
        observeConnect(destination);
        if (state && destination && typeof destination === "object" && destination !== state.silentPath) {
          state.destinations.add(destination);
          resume(this, state);
        }
        return result;
      },
      writable: true,
      configurable: true,
    },
    // A disconnect takes the node out of processing (and lets its silent path go with it). Naming one destination
    // drops only that one, and the node leaves the graph when it has none left; naming none drops them all. What the
    // node was never connected to is not held against it: a page may disconnect a destination it never gave it, and
    // that neither throws nor takes a working node out of the graph.
    disconnect: {
      value: function (...args) {
        const state = nodeState.get(this);
        const destination = args[0];
        // A destination this node does not know is the graph's to refuse (or ignore); the worklet state follows only
        // what the page actually gave it.
        let known = true;
        if (state && args.length > 0 && destination !== undefined && typeof destination === "object") {
          known = state.destinations.has(destination) || destination === state.silentPath;
        }
        const result = nativeDisconnect ? nativeDisconnect.apply(this, args) : undefined;
        if (state && known) {
          if (args.length === 0 || destination === undefined || typeof destination === "number") {
            suspend(this, state);
          } else if (destination && destination !== state.silentPath) {
            state.destinations.delete(destination);
            if (state.destinations.size === 0) suspend(this, state);
          }
        }
        return result;
      },
      writable: true,
      configurable: true,
    },
  });

  return { AudioWorkletNode, AudioWorkletProcessor };
}

export { AudioWorkletProcessor };
