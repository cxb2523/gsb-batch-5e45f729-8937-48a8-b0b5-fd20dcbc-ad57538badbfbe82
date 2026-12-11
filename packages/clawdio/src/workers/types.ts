export type AudioWorkletEventMessage<T> = {
  type: string;
  data: T;
};

export type AudioWorkletClientEvent<T> = {
  data: T;
};

export interface AudioWorkletInitWasmEvent
  extends AudioWorkletEventMessage<ArrayBuffer> {
  type: "init-wasm";
  data: ArrayBuffer;
}

/**
 * Asks the processor to drop all persistent DSP state and start clean.
 * Node recreation also yields a fresh processor and a fresh WASM instance;
 * this event supports an explicit reset without recreating the node.
 */
export interface AudioWorkletResetEvent {
  type: "reset";
  data?: undefined;
}

/** Posted by the processor once its Rust engine has been constructed. */
export interface AudioWorkletProcessorReadyEvent {
  type: "processor-ready";
}

/** Posted by the processor when WASM initialization fails. */
export interface AudioWorkletWasmErrorEvent {
  type: "wasm-error";
  data: string;
}
