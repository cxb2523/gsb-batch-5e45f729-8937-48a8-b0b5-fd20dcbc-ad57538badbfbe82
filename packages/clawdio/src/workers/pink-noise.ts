import init, { PinkNoiseModule } from "clawdio-pink-noise";
import type {
  AudioWorkletEventMessage,
  AudioWorkletInitWasmEvent,
} from "./types";
import { fillOutputsSilence, initWasm } from "./utils";

export interface PinkNoiseEventInitModule
  extends AudioWorkletEventMessage<PinkNoiseOptions> {
  type: "init-module";
  data: PinkNoiseOptions;
}

export type PinkNoiseEvent =
  | AudioWorkletInitWasmEvent
  | PinkNoiseEventInitModule;

export type PinkNoiseOptions = {
  bufferSize: number;
};

const DEFAULT_BUFFER_SIZE = 4096;

class PinkNoiseWorklet extends AudioWorkletProcessor {
  worklet: PinkNoiseModule | null = null;
  bufferSize = DEFAULT_BUFFER_SIZE;

  constructor() {
    super();

    this.port.onmessage = (event: MessageEvent) => {
      this.onmessage(event.data as PinkNoiseEvent);
    };
  }

  onmessage = (event: PinkNoiseEvent) => {
    // Handle loading WASM module (async; replies `wasm-loaded`).
    initWasm(event as AudioWorkletInitWasmEvent, init, this.port);

    if (event.type === "init-module") {
      const bufferSize =
        typeof event.data?.bufferSize === "number" &&
        Number.isFinite(event.data.bufferSize) &&
        event.data.bufferSize > 0
          ? Math.floor(event.data.bufferSize)
          : DEFAULT_BUFFER_SIZE;
      this.bufferSize = bufferSize;
      this.worklet = PinkNoiseModule.new(bufferSize);
      this.port.postMessage({ type: "processor-ready" });
    }
  };

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    // Check if we have worklet initialized
    if (this.worklet == null) {
      fillOutputsSilence(outputs);
      return true;
    }

    let processing: Float32Array | undefined;
    try {
      // Process samples using Rust WASM module
      processing = this.worklet.process();
    } catch (e) {
      console.log("processing error", e);
    }

    if (!processing) {
      fillOutputsSilence(outputs);
      return true;
    }

    // Write the generated samples into every output plane, bounded by the
    // render quantum length (the Rust generator may produce a longer buffer).
    for (const outputBus of outputs) {
      if (!outputBus) continue;
      for (const outputPlane of outputBus) {
        if (!outputPlane || outputPlane.length === 0) continue;
        const copied = Math.min(outputPlane.length, processing.length);
        outputPlane.set(processing.subarray(0, copied), 0);
        if (outputPlane.length > copied) {
          outputPlane.fill(0, copied);
        }
      }
    }

    return true;
  }
}

registerProcessor("clawdio-pink-noise", PinkNoiseWorklet);
