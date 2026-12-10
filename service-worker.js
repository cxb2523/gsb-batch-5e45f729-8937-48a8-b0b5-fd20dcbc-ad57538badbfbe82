import { CHANNEL, DEFAULT_DELAY, formatBadgeDelay, normalizeDelay, normalizeMode, idleState, errorText, rethrowAt, withTimeout } from "./shared.js";
import { videoOptions } from "./video-options.js";
import { cancelElementPicker, pickElement } from "./element-picker.js";
import { locatePlayer, releaseLocator } from "./player-locator.js";

const OFFSCREEN_URL = chrome.runtime.getURL("offscreen.html");
const CONTROL_URL = chrome.runtime.getURL("control.html");
const CROP_URL = chrome.runtime.getURL("crop.html");
let operations = Promise.resolve();
let startingAV = null;

// Serialize mutations; repeated action clicks cannot create parallel audio paths.
function enqueue(operation) {
  const result = operations.then(operation);
  operations = result.catch(() => {});
  return result;
}

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [OFFSCREEN_URL],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "Consume user-authorized tab audio/video, process audio delay or encode bounded delayed A/V playback.",
  });
}

async function engineMessage(type, data = {}, timeout = 4000) {
  const result = await withTimeout(chrome.runtime.sendMessage({
    channel: CHANNEL, target: "offscreen", type, ...data,
  }), timeout, undefined, `[SW-021] 后台引擎未及时响应（${type}）。`);
  if (!result?.ok) throw new Error(result?.error || "[SW-001] 音频引擎没有响应。");
  return result.state;
}

async function savedDelay() {
  const { delay = DEFAULT_DELAY } = await chrome.storage.local.get("delay");
  try { return normalizeDelay(delay); } catch { return DEFAULT_DELAY; }
}

async function savedMode() {
  return normalizeMode((await chrome.storage.local.get("mode")).mode);
}
async function savedVideoOptions() {
  return videoOptions((await chrome.storage.local.get("videoOptions")).videoOptions);
}
async function locate(tabId, sessionId, scope, manual) {
  const results = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] },
    func: locatePlayer, args: [sessionId, scope, manual] }).catch(rethrowAt("[SW-028] 无法在当前网页定位播放器。"));
  const result = results[0]?.result;
  if (!result || result.error) throw new Error(errorText(result?.error, "[SW-002] 无法定位播放器，请手动框选或选择整个标签页。"));
  return result;
}
async function removeLocator(state) {
  if (!state?.sessionId || !Number.isInteger(state.tabId) || state.mode !== "av" || state.region === "tab") return;
  await chrome.scripting.executeScript({ target: { tabId: state.tabId, frameIds: [0] },
    func: releaseLocator, args: [state.sessionId] }).catch(() => {});
}

async function remember(state) {
  await chrome.storage.session.set({ lastState: state });
  const text = state.active ? (state.phase === "capturing" ? "…" : state.phase === "interrupted" ? "~" : formatBadgeDelay(state.delay))
    : state.phase === "error" || state.phase === "interrupted" ? "!" : "";
  await Promise.all([
    chrome.action.setBadgeText({ text }),
    chrome.action.setBadgeBackgroundColor({ color: state.active ? "#2769d3" : "#b95032" }),
    chrome.action.setTitle({ title: state.active ? `Live Audio Sync · ${state.delay.toFixed(1)} 秒 · ${state.tabTitle}` : "Live Audio Sync · 调整直播音画延迟" }),
  ]);
  void chrome.runtime.sendMessage({ channel: CHANNEL, target: "control", type: "STATE_CHANGED", state }).catch(() => {});
  return state;
}

async function readState() {
  const options = await savedVideoOptions();
  if (await hasOffscreen()) return { ...options, ...await engineMessage("STATE") };
  const { lastState } = await chrome.storage.session.get("lastState");
  if (lastState?.active) {
    return {
      ...options, ...lastState, active: false, phase: "interrupted", contextState: "closed",
      bufferRemaining: 0, transitionRemaining: 0, pauseRemaining: 0,
      error: "[SW-003] 后台音频引擎已关闭，采集已释放。请回到网页点击扩展图标重新启动。",
    };
  }
  return { ...options, ...(lastState || { ...idleState(await savedDelay()), mode: await savedMode() }) };
}

async function closeOffscreen() {
  if (await hasOffscreen()) await chrome.offscreen.closeDocument();
}

async function sessionViewer(state) {
  if (!Number.isInteger(state?.viewerTabId)) return null;
  const tab = await chrome.tabs.get(state.viewerTabId).catch(() => null);
  if (!tab) return null;
  const documentUrl = chrome.runtime.getURL(`viewer.html#${state.sessionId}`);
  if (tab.url) return tab.url === documentUrl ? tab : null;
  // Edge can omit tabs.Tab.url without the broad tabs permission.
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["TAB"], tabIds: [tab.id], frameIds: [0], documentUrls: [documentUrl],
  });
  return contexts.length ? tab : null;
}

async function closeViewer(state) {
  try {
    const tab = await sessionViewer(state);
    if (tab) await chrome.tabs.remove(tab.id);
  } catch { /* already closed */ }
}

async function createPlaybackTab(startup) {
  const { state, windowId, muted } = startup;
  const url = chrome.runtime.getURL(`viewer.html#${state.sessionId}`);
  const viewer = await chrome.tabs.create({ url, windowId, active: true })
    .catch(rethrowAt("[SW-025] 无法创建延迟播放标签页。"));
  state.viewerTabId = viewer.id;
  if (startingAV !== startup) {
    await closeViewer(state);
    throw new Error("[SW-031] 采集启动已结束，已关闭延迟播放页。");
  }
  // Apply site/tab mute before the engine sends media to the new player.
  if (muted) await chrome.tabs.update(viewer.id, { muted: true });
  return { viewerTabId: viewer.id };
}

async function openStartingViewer(sessionId) {
  const startup = startingAV;
  if (!startup || startup.state.sessionId !== sessionId) throw new Error("[SW-032] 此次音画采集启动已结束，请回到直播页重试。");
  return startup.opening ??= createPlaybackTab(startup);
}

async function start(tab, requestedMode) {
  const current = await readState();
  if (current.active) return current;
  const delay = await savedDelay();
  const mode = normalizeMode(requestedMode ?? await savedMode());
  await chrome.storage.local.set({ mode });
  if (!Number.isInteger(tab?.id) || !/^(https?|file):/.test(tab.url || "")) {
    return remember({ ...idleState(delay), phase: "error", error: "[SW-004] 请在正在播放音频的普通网页上点击扩展图标（不支持 Chrome 设置页等内部页面）。" });
  }
  const target = { id: tab.id, title: tab.title || "当前标签页" };
  const options = await savedVideoOptions();
  const starting = { ...idleState(delay), ...options, mode, active: true, phase: "capturing", tabId: target.id, tabTitle: target.title,
    sessionId: crypto.randomUUID(), viewerTabId: null };
  await remember(starting);
  try {
    let geometry = null;
    if (mode === "av" && options.region !== "tab") {
      let manual = null;
      if (options.region === "manual") {
        manual = (await chrome.storage.session.get("manualCrop")).manualCrop;
        if (manual?.tabId !== tab.id || manual.url !== tab.url) throw new Error("[SW-005] 请先为当前直播页框选播放器区域。");
      }
      geometry = await locate(tab.id, starting.sessionId, options.region, manual);
    }
    await ensureOffscreen().catch(rethrowAt("[SW-024] 无法启动后台采集页面。"));
    // Drain any previous terminal cleanup before obtaining a fresh short-lived
    // stream ID; never race a new capture against a closing native encoder.
    await engineMessage("CLEANUP", {}, 7000);
    // The offscreen document consumes the single-use ID immediately while the
    // source tab is still selected. It requests the foreground viewer once it
    // has the stream, before the engine begins waiting for MediaSource.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: target.id })
      .catch(rethrowAt("[SW-026] 无法取得采集授权，请回到直播页点击扩展图标。"));
    if (mode === "av") startingAV = { state: starting, windowId: tab.windowId, muted: tab.mutedInfo?.muted };
    const result = await engineMessage("START", { data: {
      streamId, tabId: target.id, tabTitle: target.title,
      sessionId: starting.sessionId, delay, mode, ...options, geometry,
    } }, 25000).finally(() => { startingAV = null; });
    if (!result.active) { await removeLocator(starting); await closeViewer(starting); await closeOffscreen(); }
    return remember(result);
  } catch (error) {
    // Closing the document also stops tracks if a START reply was lost.
    await removeLocator(starting);
    await closeViewer(starting);
    await closeOffscreen();
    return remember({ ...starting, active: false, phase: "error", error: errorText(error, "[SW-022] 启动失败，请回到目标网页重试。") });
  }
}

async function stop() {
  const current = await readState().catch(() => idleState());
  try {
    await closeViewer(current); // Remove A/V output before restoring source audio.
    if (await hasOffscreen()) await engineMessage("STOP", {}, current.mode === "av" ? 7000 : 5000);
  } catch {
    // Closing the offscreen document below is an independent release path.
  } finally {
    await removeLocator(current);
    // Last-resort cleanup if messaging/context.close failed.
    await closeOffscreen();
  }
  return remember({ ...idleState(await savedDelay()), ...await savedVideoOptions(), mode: await savedMode(), tabId: current.tabId, tabTitle: current.tabTitle, notice: "已停止延迟，网页恢复原始声音。" });
}

async function openCropPicker(tabId) {
  const state = await readState();
  if (state.active) throw new Error("[SW-006] 请先停止延迟，再框选区域。");
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active || !/^(https?|file):/.test(tab.url || "")) throw new Error("[SW-007] 请在直播网页上点击图标并框选区域。");
  const geometry = await locate(tabId, null, "viewport", null);
  const current = () => chrome.tabs.query({ active: true, windowId: tab.windowId });
  if ((await current())[0]?.id !== tabId) throw new Error("[SW-008] 当前网页已切换，请回到直播页重新框选。");
  const image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 85 }).catch(rethrowAt("[SW-029] 无法截取当前网页用于框选。"));
  if ((await current())[0]?.id !== tabId) throw new Error("[SW-009] 预览期间网页已切换，请回到直播页重新框选。");
  const key = crypto.randomUUID();
  const picker = { key, image, tabId, url: tab.url, title: tab.title, viewport: geometry.viewport, createdAt: Date.now() };
  await chrome.storage.session.set({ cropPicker: picker });
  const page = await chrome.tabs.create({ url: `${CROP_URL}#${key}`, active: true });
  await chrome.storage.session.set({ cropPicker: { ...picker, pickerTabId: page.id } });
  return state;
}

async function cropPicker(message) {
  const { cropPicker: picker } = await chrome.storage.session.get("cropPicker");
  if (!picker || picker.key !== message.key || Date.now() - picker.createdAt > 300000) {
    if (picker && Date.now() - picker.createdAt > 300000) await chrome.storage.session.remove("cropPicker");
    throw new Error("[SW-010] 框选已过期，请回到直播页重新框选。");
  }
  if (message.type === "CROP_DATA") return picker;
  const rect = message.rect;
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
    rect.x < 0 || rect.y < 0 || rect.width < 0.03 || rect.height < 0.03 || rect.x + rect.width > 1.001 || rect.y + rect.height > 1.001) throw new Error("[SW-011] 请框选有效的视频区域。");
  await chrome.storage.session.set({ manualCrop: { tabId: picker.tabId, url: picker.url, viewport: picker.viewport, rect } });
  await chrome.storage.session.remove("cropPicker");
  await chrome.tabs.update(picker.tabId, { active: true });
  // The page closes itself after receiving this reply, so the reply is not lost.
  return { saved: true };
}

async function setDelay(value, sessionId) {
  const delay = normalizeDelay(value);
  const useEngine = sessionId || await hasOffscreen();
  const next = useEngine ? await engineMessage("DELAY", { delay, sessionId }) : { ...await readState(), delay };
  await chrome.storage.local.set({ delay });
  return remember(next);
}

async function alignInViewer(tabId) {
  const current = await readState();
  if (!current.active || current.mode !== "audio" || !(await hasOffscreen())) {
    throw new Error("[SW-035] 请先在纯音频模式下开始延迟，再前往音画页对齐。");
  }
  if (!Number.isInteger(tabId) || tabId !== current.tabId) {
    throw new Error("[SW-036] 请先回到源直播标签页打开面板，再点击「去音画延迟页对齐」。");
  }
  const tab = await chrome.tabs.get(tabId)
    .catch(rethrowAt("[SW-037] 源标签页已关闭或无法访问，无法打开音画对齐页。"));
  const delay = current.delay;
  const options = await savedVideoOptions();
  const sessionId = crypto.randomUUID();
  let region = options.region;
  let geometry = null;
  if (region !== "tab") {
    try {
      let manual = null;
      if (region === "manual") {
        manual = (await chrome.storage.session.get("manualCrop")).manualCrop;
        if (manual?.tabId !== tab.id || manual.url !== tab.url) manual = null;
      }
      const scope = region === "manual" && !manual ? "player" : region;
      geometry = await locate(tab.id, sessionId, scope, manual);
      region = scope;
    } catch {
      region = "tab";
      geometry = null;
    }
  }
  const starting = {
    ...idleState(delay), ...options, region, mode: "av", alignAudio: true,
    active: true, phase: "capturing", tabId: tab.id, tabTitle: tab.title || current.tabTitle,
    sessionId, viewerTabId: null,
  };
  try {
    await engineMessage("STOP", {}, 5000);
    await engineMessage("CLEANUP", {}, 7000);
    await remember(starting);
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id })
      .catch(rethrowAt("[SW-038] 无法取得音画采集授权，请回到源直播页重试。"));
    startingAV = { state: starting, windowId: tab.windowId, muted: tab.mutedInfo?.muted };
    const result = await engineMessage("START", { data: {
      streamId, tabId: tab.id, tabTitle: starting.tabTitle,
      sessionId, delay, mode: "av", alignAudio: true, ...options, region, geometry,
    } }, 25000).finally(() => { startingAV = null; });
    if (!result.active) { await removeLocator(starting); await closeViewer(starting); await closeOffscreen(); }
    return remember(result);
  } catch (error) {
    await removeLocator(starting);
    await closeViewer(starting);
    await closeOffscreen();
    return remember({ ...starting, active: false, phase: "error", error: errorText(error, "[SW-039] 无法打开音画对齐页，请回到直播页重试。") });
  }
}

async function switchToAudio(sessionId) {
  const current = await readState();
  if (!current.active || current.mode !== "av" || !current.alignAudio || !(await hasOffscreen())) {
    throw new Error("[SW-033] 当前未在音画对齐模式运行，无法切回纯音频。");
  }
  if (sessionId && current.sessionId !== sessionId) {
    throw new Error("[SW-034] 此播放页的采集已结束。");
  }
  const viewer = await sessionViewer(current);
  const muteViewer = viewer && !viewer.mutedInfo?.muted;
  if (muteViewer) {
    // Browser-level muting also covers a viewer that cannot process STOP yet.
    await chrome.tabs.update(viewer.id, { muted: true })
      .catch(rethrowAt("[SW-040] 无法静音延迟播放页，请重试切回纯音频。"));
  }
  let next;
  try {
    next = await engineMessage("SWITCH_TO_AUDIO", { sessionId: current.sessionId }, 10000);
  } catch (error) {
    if (muteViewer && await sessionViewer(current).catch(() => null)) {
      await chrome.tabs.update(viewer.id, { muted: false }).catch(() => {});
    }
    throw error;
  }
  await removeLocator(current);
  await closeViewer(current);
  await chrome.storage.local.set({ mode: "audio", delay: next.delay });
  return remember(next);
}

async function viewerCommand(message, tabId) {
  const state = await readState();
  if (!state.active || state.mode !== "av" || state.viewerTabId !== tabId || state.sessionId !== message.sessionId) {
    throw new Error("[SW-012] 此播放页的采集已结束。");
  }
  if (message.type === "SWITCH_TO_AUDIO") return switchToAudio(state.sessionId);
  if (message.type === "DELAY") {
    if (message.step === undefined) return setDelay(message.delay, state.sessionId);
    if (![-0.5, -0.1, 0.1, 0.5].includes(message.step)) throw new Error("[SW-013] 无效的微调步进。");
    return setDelay(state.delay + message.step, state.sessionId);
  }
  const next = await engineMessage("QUALITY", { sessionId: state.sessionId, quality: message.quality });
  await chrome.storage.local.set({ videoOptions: videoOptions(next) });
  return remember(next);
}

// Capture is commanded by the toolbar popup's Start button. There is no
// action.onClicked handler, since Chrome suppresses it when default_popup is set.

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.channel !== CHANNEL || message.target !== "worker") return;
  // Only our own packaged pages can command the worker.
  const fromOffscreen = sender.url === OFFSCREEN_URL;
  const fromControl = sender.url === CONTROL_URL;
  const fromCrop = sender.url === CROP_URL || sender.url?.startsWith(`${CROP_URL}#`);
  let operation;
  if (message.type === "OPEN_STARTING_VIEWER" && fromOffscreen) {
    // START already holds the command queue and is waiting for this reply.
    operation = openStartingViewer(message.sessionId);
  } else if (message.type === "ENGINE_CHANGED" && fromOffscreen) {
    operation = enqueue(async () => {
      if (!(await hasOffscreen())) return;
      const state = await engineMessage("STATE");
      await remember(state);
      if (!state.active && (state.phase === "error" || state.phase === "interrupted")) {
        await removeLocator(state);
        await closeViewer(state);
        await engineMessage("CLEANUP", {}, 7000).catch(() => {});
        await closeOffscreen();
      }
      return state;
    });
  } else if (message.type === "REGION_CHANGED" && sender.tab) {
    operation = enqueue(async () => {
      const state = await readState();
      if (!state.active || state.mode !== "av" || state.sessionId !== message.sessionId || state.tabId !== sender.tab.id || state.region === "tab") return state;
      return engineMessage("REGION", { sessionId: state.sessionId, geometry: message.geometry, error: message.error });
    });
  } else if (fromCrop && ["CROP_DATA", "CROP_SAVE"].includes(message.type)) {
    operation = enqueue(() => cropPicker(message));
  } else if (["DELAY", "QUALITY", "SWITCH_TO_AUDIO"].includes(message.type) && Number.isInteger(sender.tab?.id)
      && message.sessionId && sender.url === chrome.runtime.getURL(`viewer.html#${message.sessionId}`)) {
    operation = enqueue(() => viewerCommand(message, sender.tab.id));
  } else if (fromControl) {
    switch (message.type) {
      case "STATE": operation = readState(); break; // Do not block the UI behind a pending capture.
      case "STOP": operation = enqueue(stop); break;
      case "ALIGN_IN_VIEWER": operation = enqueue(() => alignInViewer(message.tabId)); break;
      case "SWITCH_TO_AUDIO": operation = enqueue(() => switchToAudio()); break;
      case "DELAY": operation = enqueue(() => setDelay(message.delay)); break;
      case "VIDEO_OPTIONS": operation = enqueue(async () => {
        const state = await readState();
        if (state.active) throw new Error("[SW-014] 请先停止延迟，再切换区域或画质。");
        const options = videoOptions(message.options);
        await chrome.storage.local.set({ videoOptions: options });
        return remember({ ...state, ...options });
      }); break;
      case "CANCEL_ELEMENT_PICKER":
      case "ELEMENT_PICKER": operation = enqueue(async () => {
        const state = await readState();
        if (state.active) throw new Error("[SW-015] 请先停止延迟，再选择组件。");
        const tab = await chrome.tabs.get(message.tabId);
        if (!tab.active || !/^(https?|file):/.test(tab.url || "")) throw new Error("[SW-016] 请在目标网页上点击扩展图标，再选择组件。");
        await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] },
          func: message.type === "CANCEL_ELEMENT_PICKER" ? cancelElementPicker : pickElement });
        return state;
      }); break;
      case "CROP_PICKER": operation = enqueue(() => openCropPicker(message.tabId)); break;
      case "MODE": operation = enqueue(async () => {
        const state = await readState();
        if (state.active) throw new Error("[SW-017] 请先停止延迟，再切换模式。");
        const mode = normalizeMode(message.mode);
        await chrome.storage.local.set({ mode });
        return remember({ ...state, mode });
      }); break;
      case "OPEN_VIEWER": operation = enqueue(async () => {
        const state = await readState();
        if (state.active && state.mode === "av" && Number.isInteger(state.viewerTabId)) {
          await chrome.tabs.update(state.viewerTabId, { active: true })
            .catch(rethrowAt("[SW-027] 无法激活延迟播放标签页。"));
        }
        return state;
      }); break;
      case "START": operation = enqueue(async () => {
        if (!Number.isInteger(message.tabId)) throw new Error("[SW-018] 请在目标网页点击扩展图标，再点击开始延迟。");
        // Opening the toolbar popup grants activeTab. Pin its tab ID so focus
        // changes cannot accidentally select another capture target.
        const tab = await chrome.tabs.get(message.tabId)
          .catch(rethrowAt("[SW-030] 原标签页已关闭或无法访问，请回到直播页重试。"));
        return start(tab, message.mode);
      }); break;
      default: return;
    }
  } else { return; }
  Promise.resolve(operation).then(state => respond({ ok: true, state }), error => respond({ ok: false, error: errorText(error, `[SW-023] 后台无法完成操作（${message.type}）。`) }));
  return true;
});

async function interruptTab(tabId, reason) {
  const state = await readState();
  if (!state.active || (state.tabId !== tabId && state.viewerTabId !== tabId) || !(await hasOffscreen())) return;
  await removeLocator(state);
  await closeViewer(state);
  const final = await engineMessage("INTERRUPT", { reason }, state.mode === "av" ? 7000 : 5000);
  await remember(final);
  await closeOffscreen();
}

chrome.tabs.onRemoved.addListener(tabId => {
  void chrome.storage.session.get("cropPicker").then(({ cropPicker: picker }) => {
    if (picker?.pickerTabId === tabId || picker?.tabId === tabId) return chrome.storage.session.remove("cropPicker");
  }).catch(() => {});
  void enqueue(() => interruptTab(tabId, "[SW-019] 采集标签页或延迟播放页已关闭，资源已释放，网页恢复原声。请重新启动。" )).catch(console.error);
});

chrome.tabCapture.onStatusChanged.addListener(info => {
  if (info.status !== "stopped" && info.status !== "error") return;
  void enqueue(async () => {
    // A late 'stopped' event from the previous session must not kill a new one.
    const captures = await chrome.tabCapture.getCapturedTabs();
    if (captures.some(capture => capture.tabId === info.tabId && ["active", "pending"].includes(capture.status))) return;
    await interruptTab(info.tabId, "[SW-020] Chrome 已结束标签页音频采集，已恢复网页原声。请回到网页点击扩展图标重新启动。");
  }).catch(console.error);
});

chrome.runtime.onInstalled.addListener(() => {
  void enqueue(async () => {
    // Installation/update is deliberately idle; capture always needs user intent.
    await closeOffscreen();
    await remember({ ...idleState(await savedDelay()), ...await savedVideoOptions(), mode: await savedMode() });
  }).catch(console.error);
});

chrome.runtime.onStartup.addListener(() => {
  void enqueue(async () => remember({ ...idleState(await savedDelay()), ...await savedVideoOptions(), mode: await savedMode() })).catch(console.error);
});
