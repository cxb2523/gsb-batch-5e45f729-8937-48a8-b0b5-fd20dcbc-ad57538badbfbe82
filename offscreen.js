import { AudioEngine } from "./audio-engine.js";
import { AVEngine } from "./av-engine.js";
import { CHANNEL, errorText } from "./shared.js";

const notify = () => {
  void chrome.runtime.sendMessage({ channel: CHANNEL, target: "worker", type: "ENGINE_CHANGED" }).catch(() => {});
};
const audioEngine = new AudioEngine({
  mediaDevices: navigator.mediaDevices,
  createContext: () => new AudioContext({ latencyHint: "playback" }),
  onChange: notify,
});
const avEngine = new AVEngine({
  mediaDevices: navigator.mediaDevices,
  createContext: () => new AudioContext({ latencyHint: "playback" }),
  onChange: notify,
  openViewer: async sessionId => {
    const reply = await chrome.runtime.sendMessage({ channel: CHANNEL, target: "worker", type: "OPEN_STARTING_VIEWER", sessionId });
    if (!reply?.ok || !Number.isInteger(reply.state?.viewerTabId)) throw new Error(reply?.error || "[OFF-004] 延迟播放页没有成功打开。");
    return reply.state.viewerTabId;
  },
});
let engine = audioEngine;

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.channel !== CHANNEL || message.target !== "offscreen") return;
  let operation;
  try {
    if (["DELAY", "QUALITY", "SWITCH_TO_AUDIO"].includes(message.type) && message.sessionId &&
        (engine !== avEngine || !engine.session || engine.state.sessionId !== message.sessionId)) throw new Error("[OFF-001] 播放已结束。");
    switch (message.type) {
      case "STATE": operation = engine.snapshot(); break;
      case "CLEANUP": operation = engine.cleanupPromise || Promise.resolve(); break;
      case "START":
        if (!engine.snapshot().active) engine = message.data.mode === "av" ? avEngine : audioEngine;
        operation = engine.start(message.data); break;
      case "SWITCH_TO_AUDIO":
        operation = (async () => {
          if (engine !== avEngine || !avEngine.session) throw new Error("[OFF-005] 当前未在音画模式运行，无法切回纯音频。");
          const handoff = await avEngine.handoffToAudio();
          engine = audioEngine;
          await audioEngine.adopt(handoff);
        })();
        break;
      case "STOP": operation = engine.stop(message.reason); break;
      case "DELAY": operation = engine.setDelay(message.delay); break;
      case "QUALITY": operation = avEngine.setQuality(message.quality); break;
      case "REGION": operation = engine instanceof AVEngine ? engine.setRegion(message) : engine.snapshot(); break;
      case "INTERRUPT": operation = engine.fail(engine.session, "interrupted", message.reason); break;
      default: return;
    }
    Promise.resolve(operation).then(() => respond({ ok: true, state: engine.snapshot() }), error => respond({ ok: false, error: errorText(error, `[OFF-002] 引擎操作失败（${message.type}）。`) }));
  } catch (error) { respond({ ok: false, error: errorText(error, `[OFF-003] 无法执行引擎指令（${message.type}）。`) }); }
  return true;
});

// Cleanup fallback if the document is explicitly closed or extension reloaded.
window.addEventListener("pagehide", () => { void engine.stop(); });
