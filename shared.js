export const DEFAULT_DELAY = 30;
export const STANDARD_MAX_DELAY = 60;
export const MAX_DELAY = 150;
export const CHANNEL = "live-audio-sync";
export const AV_CHANNEL = sessionId => `live-audio-sync-av-${sessionId}`;
export const normalizeMode = mode => mode === "av" ? "av" : "audio";
export const normalizeDelayRange = range => range === "extended" ? "extended" : "default";
export const delayRangeMax = range => range === "extended" ? MAX_DELAY : STANDARD_MAX_DELAY;
export const delayRangeStep = range => range === "extended" ? 0.5 : 0.1;
export const effectiveDelayRange = (range, delay) => delay > STANDARD_MAX_DELAY ? "extended" : normalizeDelayRange(range);
export const formatBadgeDelay = delay => `${delay >= 100 ? Math.round(delay) : delay}s`;
export const ACTIVE_PHASES = new Set(["capturing", "running", "interrupted"]);

export function normalizeDelay(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("[CORE-001] 延迟必须是有效数字。");
  }
  return Math.round(Math.min(MAX_DELAY, Math.max(0, value)) * 10) / 10;
}

export function idleState(delay = DEFAULT_DELAY) {
  return {
    phase: "idle", active: false, mode: "audio", delay, tabId: null, tabTitle: "",
    sessionId: null, error: "", notice: "", contextState: "closed",
    bufferRemaining: 0, transitionRemaining: 0, pauseRemaining: 0,
  };
}

// The first line is the public summary. Keep the original code and details
// when an error crosses the viewer, offscreen document and worker as a string.
export function errorText(error, summary) {
  const message = String(error?.message ?? error ?? "").trim();
  if (/^\[[A-Z][A-Z0-9]*-\d{3}\] /.test(message)) return message;
  if (!error) return summary;
  const detail = error.name ? `${error.name}: ${message}` : message;
  return detail ? `${summary}\n${detail.slice(0, 2000)}${detail.length > 2000 ? "…" : ""}` : summary;
}

export function rethrowAt(summary) {
  return error => { throw new Error(errorText(error, summary), { cause: error }); };
}

export function captureError(error, summary) {
  const hints = {
    NotAllowedError: "请回到要采集的网页，再点击扩展图标。",
    NotFoundError: "请确认直播页仍在播放，然后重新启动。",
    NotReadableError: "请停止其他采集扩展，必要时刷新网页后重试。",
    AbortError: "采集被取消，请重新启动。",
  };
  return errorText(error, summary + (hints[error?.name] || ""));
}

// Late getUserMedia results must be stopped after a timeout/cancellation.
export function withTimeout(promise, ms, onLateResolve = () => {}, timeoutMessage = "[CORE-002] 操作超时。") {
  let expired = false;
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(value => {
      if (expired) onLateResolve(value);
      return value;
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new DOMException(`${timeoutMessage}\n等待上限 ${ms} ms`, "TimeoutError"));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
