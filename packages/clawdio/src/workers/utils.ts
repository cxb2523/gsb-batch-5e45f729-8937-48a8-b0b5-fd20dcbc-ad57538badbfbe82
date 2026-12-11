import { AudioWorkletInitWasmEvent } from "./types";

/**
 * Minimal shape of the wasm-bindgen `init` default export across the
 * `--target web` builds used by this library.
 */
type WasmInitializer = (
  moduleOrPath?:
    | ArrayBuffer
    | WebAssembly.Module
    | Promise<WebAssembly.Module | ArrayBuffer>
) => Promise<unknown>;

/**
 * Load the WASM module whose bytes were transferred from the main thread.
 *
 * Initialization is asynchronous and its completion is acknowledged with
 * `wasm-loaded` (the main thread then sends `init-module`). Failures are
 * reported back instead of leaving the processor silently stuck without an
 * engine.
 */
export const initWasm = (
  event: AudioWorkletInitWasmEvent,
  init: WasmInitializer,
  port: MessagePort
): void => {
  if (event.type !== "init-wasm") return;

  WebAssembly.compile(event.data)
    .then((module) => init(module))
    .then(() => {
      port.postMessage({ type: "wasm-loaded" });
    })
    .catch((error: unknown) => {
      console.error("[clawdio-worklet] Failed to initialize WASM module", error);
      port.postMessage({
        type: "wasm-error",
        data: error instanceof Error ? error.message : String(error),
      });
    });
};

/**
 * Processes one planar input channel through the effect's per-channel engine
 * state and returns the processed plane. The slot id is a stable positional
 * id assigned in deterministic input order, so each channel's DSP state
 * continues across blocks and never mixes with another channel.
 */
export type ProcessChannelFn = (
  channelSlot: number,
  input: Float32Array
) => Float32Array;

/**
 * Route an AudioWorklet `process(inputs, outputs)` block through a
 * per-channel processor.
 *
 * Guarantees (acceptance A2/A3):
 *  - Every available input plane is processed exactly once; the same input
 *    segment is never consumed twice.
 *  - Each processed plane is written to its positional output plane first;
 *    missing/short planes fall back to the same bus's first channel or to a
 *    mono source, and any unfilled output tail is zeroed.
 *  - Every output plane is filled for the block (deterministic silence when
 *    no source exists), so the graph never emits stale/garbage buffers.
 *  - Work per block is O(total samples) with no structure that grows with
 *    playback duration.
 */
export const routeChannels = (
  inputs: Float32Array[][],
  outputs: Float32Array[][],
  processChannel: ProcessChannelFn
): void => {
  // Process each input plane exactly once, keeping the processed planes in
  // the same bus/channel position as the inputs.
  const processed: Float32Array[][] = [];
  let slot = 0;
  for (let busIndex = 0; busIndex < inputs.length; busIndex += 1) {
    const inputBus = inputs[busIndex];
    const processedBus: Float32Array[] = [];
    processed.push(processedBus);
    if (!inputBus) continue;

    for (let channelIndex = 0; channelIndex < inputBus.length; channelIndex += 1) {
      const inputPlane = inputBus[channelIndex];
      if (inputPlane && inputPlane.length > 0) {
        processedBus.push(processChannel(slot, inputPlane));
        slot += 1;
      } else {
        processedBus.push(new Float32Array(0));
      }
    }
  }

  const resolveProcessed = (
    outputBusIndex: number,
    outputChannelIndex: number
  ): Float32Array | null => {
    const sameBus = processed[outputBusIndex];
    if (sameBus) {
      const exact = sameBus[outputChannelIndex];
      if (exact && exact.length > 0) return exact;
      // Up-mix fallback: a mono input plane feeds every output channel of the
      // same bus (it was processed once, never reprocessed).
      const busFallback = sameBus[0];
      if (busFallback && busFallback.length > 0) return busFallback;
    }
    const firstBus = processed[0];
    if (firstBus) {
      const channelFallback = firstBus[outputChannelIndex];
      if (channelFallback && channelFallback.length > 0) return channelFallback;
      const monoFallback = firstBus[0];
      if (monoFallback && monoFallback.length > 0) return monoFallback;
    }
    return null;
  };

  for (let outputBusIndex = 0; outputBusIndex < outputs.length; outputBusIndex += 1) {
    const outputBus = outputs[outputBusIndex];
    if (!outputBus) continue;

    for (let outputChannelIndex = 0; outputChannelIndex < outputBus.length; outputChannelIndex += 1) {
      const outputPlane = outputBus[outputChannelIndex];
      if (!outputPlane || outputPlane.length === 0) continue;

      const source = resolveProcessed(outputBusIndex, outputChannelIndex);
      if (!source) {
        outputPlane.fill(0);
        continue;
      }

      const copied = Math.min(outputPlane.length, source.length);
      if (copied > 0) {
        outputPlane.set(source.subarray(0, copied), 0);
      }
      // Defensive tail zeroing if plane lengths ever disagree.
      if (outputPlane.length > copied) {
        outputPlane.fill(0, copied);
      }
    }
  }
};

/** Fill every output plane with silence (used before the engine is ready). */
export const fillOutputsSilence = (outputs: Float32Array[][]): void => {
  for (const outputBus of outputs) {
    if (!outputBus) continue;
    for (const outputPlane of outputBus) {
      if (outputPlane) outputPlane.fill(0);
    }
  }
};
