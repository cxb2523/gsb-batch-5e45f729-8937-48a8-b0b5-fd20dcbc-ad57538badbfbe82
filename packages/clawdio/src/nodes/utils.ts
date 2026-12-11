import { AudioWorkletEventMessage } from "@/workers/types";

/**
 * Maximum time to wait for the worklet processor to confirm its Rust engine
 * is ready. The handshake is only an ordering optimization: if it does not
 * arrive (e.g. a cached older worklet), node creation still resolves and the
 * processor keeps the latest parameter mirror and applies it at init.
 */
const PROCESSOR_READY_TIMEOUT_MS = 10_000;

const handleNodeMessage =
  (nodeRef: AudioWorkletNode, config: unknown) => (e: MessageEvent) => {
    const event = e.data as AudioWorkletEventMessage<unknown> | null;
    // WASM was compiled/instantiated inside the worklet - now create the
    // Rust effect instance with the initial configuration.
    if (event?.type === "wasm-loaded") {
      nodeRef.port.postMessage({
        type: "init-module",
        data: config,
      });
    }
  };

export const createWorkletNode = async (
  audioCtx: AudioContext,
  wasmPath: string,
  worklet: string,
  workletName: string,
  config?: unknown
): Promise<AudioWorkletNode> => {
  // Fetch the WASM module bytes (bundled as an asset URL by the library).
  const response = await fetch(wasmPath);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch WASM module from ${wasmPath}: ${response.status} ${response.statusText}`
    );
  }
  const wasmData = await response.arrayBuffer();

  // Create the worklet module (resolved URL provided by the Vite worker URL
  // import).
  try {
    await audioCtx.audioWorklet.addModule(worklet);
  } catch (e) {
    throw new Error(`Failed to add audio worklet module: ${e}`);
  }

  let nodeRef: AudioWorkletNode;
  try {
    nodeRef = new AudioWorkletNode(audioCtx, workletName);
  } catch (e) {
    throw new Error(`Failed to create audio worklet node: ${e}`);
  }

  // Wait for the processor to finish constructing its WASM engine. This
  // guarantees that any setter called after `await createXNode(...)` reaches
  // a live engine (and that rapid post-creation parameter bursts are not
  // lost in the init window).
  const ready = new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      // Resolve anyway: the processor mirrors parameters before init and
      // applies the newest values when the engine is constructed.
      resolve();
    }, PROCESSOR_READY_TIMEOUT_MS);

    nodeRef.port.addEventListener("message", (event: MessageEvent) => {
      const data = event.data as { type?: string; data?: unknown } | null;
      if (!data || typeof data.type !== "string") return;

      if (data.type === "processor-ready") {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        resolve();
      } else if (data.type === "wasm-error") {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        reject(
          new Error(
            `Audio worklet ${workletName} failed to initialize WASM: ${String(
              data.data ?? "unknown error"
            )}`
          )
        );
      }
    });
  });

  // Main-thread message handler drives the wasm-loaded -> init-module step.
  // Both `onmessage` and the `addEventListener` listener above receive the
  // port's messages.
  nodeRef.port.onmessage = handleNodeMessage(nodeRef, config);

  // Send the WASM payload to the Audio processor.
  nodeRef.port.postMessage({ type: "init-wasm", data: wasmData });

  nodeRef.addEventListener("processorerror", (e) =>
    console.error("Audio Worklet processing error", e)
  );

  await ready;

  return nodeRef;
};

export const assertNode = (nodeRef: AudioWorkletNode | null, nodeName: string) => {
  if (!nodeRef) {
    throw new Error(`Failed to create ${nodeName} node`);
  }
};
