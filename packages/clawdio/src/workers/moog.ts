import init, { MoogModule } from "clawdio-moog";
import type {
  AudioWorkletEventMessage,
  AudioWorkletInitWasmEvent,
  AudioWorkletResetEvent,
} from "./types";
import { fillOutputsSilence, initWasm, routeChannels } from "./utils";

export interface MoogEventInitModule
  extends AudioWorkletEventMessage<MoogOptions> {
  type: "init-module";
  data: MoogOptions;
}

export interface MoogEventSetCutoff extends AudioWorkletEventMessage<number> {
  type: "set-cutoff";
  data: number;
}
export interface MoogEventSetResonance
  extends AudioWorkletEventMessage<number> {
  type: "set-resonance";
  data: number;
}

export type MoogEvent =
  | AudioWorkletInitWasmEvent
  | MoogEventInitModule
  | MoogEventSetCutoff
  | MoogEventSetResonance
  | AudioWorkletResetEvent;

export type MoogOptions = {
  cutoff: number;
  resonance: number;
};

const DEFAULT_CUTOFF = 0.065;
const DEFAULT_RESONANCE = 3.5;

class MoogWorklet extends AudioWorkletProcessor {
  engine: MoogModule | null = null;

  // Latest parameter mirror. Rapid messages overwrite the newest value and
  // the next block consumes exactly that latest snapshot.
  private latestCutoff = DEFAULT_CUTOFF;
  private latestResonance = DEFAULT_RESONANCE;

  constructor() {
    super();

    this.port.onmessage = (event: MessageEvent) => {
      this.handleMessage(event.data as MoogEvent);
    };
  }

  private handleMessage(event: MoogEvent): void {
    // Handle loading WASM module (async; replies `wasm-loaded`).
    initWasm(event as AudioWorkletInitWasmEvent, init, this.port);

    switch (event.type) {
      case "init-module": {
        const cutoff =
          typeof event.data?.cutoff === "number" &&
          Number.isFinite(event.data.cutoff)
            ? event.data.cutoff
            : this.latestCutoff;
        const resonance =
          typeof event.data?.resonance === "number" &&
          Number.isFinite(event.data.resonance)
            ? event.data.resonance
            : this.latestResonance;

        this.latestCutoff = cutoff;
        this.latestResonance = resonance;

        // Fresh engine => all ladder state starts at zero. Replacing the
        // previous instance guarantees a rebuilt node cannot inherit old
        // filter memory.
        this.engine = MoogModule.new(cutoff, resonance);

        this.port.postMessage({ type: "processor-ready" });
        break;
      }

      case "set-cutoff": {
        this.latestCutoff = event.data;
        // Live update into WASM; the Rust side smooths the coefficient per
        // sample so dragging stays click-free and the next block hears it.
        this.engine?.set_cutoff(event.data);
        break;
      }

      case "set-resonance": {
        this.latestResonance = event.data;
        this.engine?.set_resonance(event.data);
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

    // WASM is still loading/initializing: emit deterministic silence.
    if (engine === null) {
      fillOutputsSilence(outputs);
      return true;
    }

    // Independent per-channel ladder state, written back to the matching
    // output planes; each input plane is processed exactly once.
    routeChannels(inputs, outputs, (channelSlot, inputSamples) =>
      engine.process_channel(channelSlot, inputSamples)
    );

    return true;
  }
}

registerProcessor("clawdio-moog", MoogWorklet);
