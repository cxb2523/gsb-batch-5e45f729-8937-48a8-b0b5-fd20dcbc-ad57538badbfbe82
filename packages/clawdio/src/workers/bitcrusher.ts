import init, { BitcrusherModule } from "clawdio-bitcrusher";
import type {
  AudioWorkletEventMessage,
  AudioWorkletInitWasmEvent,
  AudioWorkletResetEvent,
} from "./types";
import { fillOutputsSilence, initWasm, routeChannels } from "./utils";

export interface BitcrusherEventInitModule
  extends AudioWorkletEventMessage<BitcrusherOptions> {
  type: "init-module";
  data: BitcrusherOptions;
}

export interface BitcrusherEventSetBits
  extends AudioWorkletEventMessage<number> {
  type: "set-bits";
  data: number;
}
export interface BitcrusherEventSetNormfreq
  extends AudioWorkletEventMessage<number> {
  type: "set-normfreq";
  data: number;
}

export type BitcrusherEvent =
  | AudioWorkletInitWasmEvent
  | BitcrusherEventInitModule
  | BitcrusherEventSetBits
  | BitcrusherEventSetNormfreq
  | AudioWorkletResetEvent;

export type BitcrusherOptions = {
  bits: number;
  /** Normalized sample-and-hold frequency (0..1). Defaults to 0.1. */
  normfreq?: number;
};

const DEFAULT_BITS = 4;
const DEFAULT_NORMFREQ = 0.1;

class BitcrusherWorklet extends AudioWorkletProcessor {
  engine: BitcrusherModule | null = null;

  // Latest parameter mirror. Message events are dispatched on the worklet
  // thread between audio quanta, so a rapid burst simply overwrites the
  // newest value; each processed block snapshots the engine state once.
  private latestBits = DEFAULT_BITS;
  private latestNormfreq = DEFAULT_NORMFREQ;

  constructor() {
    super();

    this.port.onmessage = (event: MessageEvent) => {
      this.handleMessage(event.data as BitcrusherEvent);
    };
  }

  private handleMessage(event: BitcrusherEvent): void {
    // Handle loading WASM module (async; replies `wasm-loaded`).
    initWasm(event as AudioWorkletInitWasmEvent, init, this.port);

    switch (event.type) {
      case "init-module": {
        const bits =
          typeof event.data?.bits === "number" && Number.isFinite(event.data.bits)
            ? event.data.bits
            : this.latestBits;
        const normfreq =
          typeof event.data?.normfreq === "number" &&
          Number.isFinite(event.data.normfreq)
            ? event.data.normfreq
            : this.latestNormfreq;

        this.latestBits = bits;
        this.latestNormfreq = normfreq;

        // Construct a brand-new Rust engine. The previous instance is
        // replaced (and dropped) here; node recreation creates a brand-new
        // processor as well, so no sample/hold state can survive into the new
        // performance.
        this.engine = BitcrusherModule.new(bits);
        this.engine.set_normfreq(normfreq);

        this.port.postMessage({ type: "processor-ready" });
        break;
      }

      case "set-bits": {
        this.latestBits = event.data;
        // Push the value into the WASM engine immediately. The next audio
        // block reads it; the block currently being rendered is never
        // interrupted because messages are handled between quanta.
        this.engine?.set_bits(event.data);
        break;
      }

      case "set-normfreq": {
        this.latestNormfreq = event.data;
        this.engine?.set_normfreq(event.data);
        break;
      }

      case "reset": {
        this.engine?.reset();
        break;
      }

      default:
        break;
    }
  }

  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][]
  ): boolean {
    const engine = this.engine;

    // WASM is still loading/initializing: emit deterministic silence so the
    // graph never receives uninitialized host buffers.
    if (engine === null) {
      fillOutputsSilence(outputs);
      return true;
    }

    // Route each planar channel through its own persistent Rust state slot
    // and write the result into the matching output plane.
    routeChannels(inputs, outputs, (channelSlot, inputSamples) =>
      engine.process_channel(channelSlot, inputSamples)
    );

    // Keep the processor alive for the lifetime of the node.
    return true;
  }
}

registerProcessor("clawdio-bitcrusher", BitcrusherWorklet);
