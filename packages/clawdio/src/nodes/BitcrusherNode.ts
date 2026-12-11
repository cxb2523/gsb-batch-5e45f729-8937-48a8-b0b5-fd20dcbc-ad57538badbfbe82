import BitcrusherWorklet from "@/workers/bitcrusher.ts?worker&url";
import "clawdio-bitcrusher/clawdio_bitcrusher_bg.wasm?no-inline";
import BitcrusherWasmPath from "clawdio-bitcrusher/clawdio_bitcrusher_bg.wasm?url&no-inline";
import { CustomAudioWorkletNode } from "./types";
import { assertNode, createWorkletNode } from "./utils";

export type BitcrusherNode = CustomAudioWorkletNode & {
  setBits: (newBits: number) => void;
  setNormfreq: (newFreq: number) => void;
  /** Clear the worklet's persistent sample/hold state without rebuilding. */
  reset: () => void;
};

/**
 * Creates a Bitcrusher audio worklet node and initializes it's WASM module.
 * Returns the AudioWorkletNode and helpful setter functions for parameters
 * @returns BitcrusherNode
 */
const createBitcrusherNode = async (
  audioCtx: AudioContext,
  bits = 4,
  normfreq = 0.1
) => {
  let nodeRef: AudioWorkletNode | null = null;

  // Setter functions to communicate with worklet params
  const setBits = (newBits: number) => {
    if (!nodeRef) return;
    nodeRef.port.postMessage({ type: "set-bits", data: newBits });
  };

  const setNormfreq = (newFreq: number) => {
    if (!nodeRef) return;
    nodeRef.port.postMessage({ type: "set-normfreq", data: newFreq });
  };

  // Explicitly clear all per-channel sample/hold state. Node recreation also
  // gives a fresh processor + WASM instance; this covers in-place resets.
  const reset = () => {
    if (!nodeRef) return;
    nodeRef.port.postMessage({ type: "reset" });
  };

  // Create the node and wait for its WASM engine to be ready.
  nodeRef = await createWorkletNode(
    audioCtx,
    BitcrusherWasmPath,
    BitcrusherWorklet,
    "clawdio-bitcrusher",
    {
      bits,
      normfreq,
    }
  );

  assertNode(nodeRef, "Bitcrusher");

  return {
    node: nodeRef,
    setBits,
    setNormfreq,
    reset,
  } as BitcrusherNode;
};

export default createBitcrusherNode;
