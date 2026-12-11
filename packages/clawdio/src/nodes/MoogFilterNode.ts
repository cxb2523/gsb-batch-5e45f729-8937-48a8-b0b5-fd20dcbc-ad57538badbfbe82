import MoogWorklet from "@/workers/moog.ts?worker&url";
import "clawdio-moog/clawdio_moog_bg.wasm?no-inline";
import MoogWasmPath from "clawdio-moog/clawdio_moog_bg.wasm?url&no-inline";
import { CustomAudioWorkletNode } from "./types";
import { assertNode, createWorkletNode } from "./utils";

export type MoogNode = CustomAudioWorkletNode & {
  setResonance: (resonance: number) => void;
  setCutoff: (cutoff: number) => void;
  /** Clear the worklet's filter state without rebuilding the node. */
  reset: () => void;
};

/**
 * Creates a Moog audio worklet node and initializes it's WASM module.
 * Returns the AudioWorkletNode and helpful setter functions for parameters
 * @returns MoogNode
 */
const createMoogNode = async (
  audioCtx: AudioContext,
  cutoff = 0.065,
  resonance = 3.5
) => {
  let nodeRef: AudioWorkletNode | null = null;

  // Setter functions to communicate with worklet params
  const setResonance = (newResonance: number) => {
    if (!nodeRef) return;
    nodeRef.port.postMessage({ type: "set-resonance", data: newResonance });
  };

  const setCutoff = (newCutoff: number) => {
    if (!nodeRef) return;
    nodeRef.port.postMessage({ type: "set-cutoff", data: newCutoff });
  };

  // Explicitly clear all per-channel ladder state. Node recreation also gives
  // a fresh processor + WASM instance; this covers in-place resets.
  const reset = () => {
    if (!nodeRef) return;
    nodeRef.port.postMessage({ type: "reset" });
  };

  // Create the node and wait for its WASM engine to be ready.
  nodeRef = await createWorkletNode(
    audioCtx,
    MoogWasmPath,
    MoogWorklet,
    "clawdio-moog",
    {
      resonance,
      cutoff,
    }
  );

  assertNode(nodeRef, "Moog");

  return {
    node: nodeRef,
    setResonance,
    setCutoff,
    reset,
  } as MoogNode;
};

export default createMoogNode;
