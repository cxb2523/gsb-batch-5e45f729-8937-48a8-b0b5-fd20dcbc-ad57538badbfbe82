import { AV_CHANNEL, idleState, normalizeDelay, captureError, errorText, withTimeout } from "./shared.js";
import { VIDEO_PRESETS, videoOptions, captureSize, queueBudget, encoderConfig, videoMime } from "./video-options.js";
import { AVEncoder } from "./av-encoder.js";
import { DelayGraph } from "./audio-graph.js";

const stopTracks = stream => stream.getTracks().forEach(track => track.stop());
const maxPresetFps = Math.max(...Object.values(VIDEO_PRESETS).map(preset => preset.fps));
function applyVideoPreset(track, size, fps) {
  return track.applyConstraints({ width: { ideal: size.width, max: size.width },
    height: { ideal: size.height, max: size.height }, frameRate: { min: fps, max: fps } });
}

// Owns capture/encoding only. The visible extension page is the sole A/V output.
export class AVEngine {
  constructor({ mediaDevices, openViewer, createContext = null, onChange = () => {} }) {
    this.mediaDevices = mediaDevices;
    this.openViewer = openViewer;
    this.createContext = createContext;
    this.onChange = onChange;
    this.state = idleState();
    this.session = null;
    this.cleanupPromise = Promise.resolve();
  }
  emit() { this.onChange(this.snapshot()); }
  snapshot() {
    const elapsed = (performance.now() - (this.session?.reportedAt || performance.now())) / 1000;
    const paused = this.state.active && this.session?.context && this.session.context.state !== "running";
    return { ...this.state, contextState: this.session?.context?.state || (this.session ? "not-used" : "closed"),
      ...(paused ? { phase: "interrupted", notice: "音画模式音频处理暂停，正在恢复。" } : {}),
      pauseRemaining: Math.max(0, (this.state.pauseRemaining || 0) - elapsed) };
  }
  async start({ streamId, tabId, tabTitle, sessionId, delay, quality, region, geometry, alignAudio = false }) {
    if (this.session) return this.snapshot();
    const session = { stream: null, encoder: null, channel: new BroadcastChannel(AV_CHANNEL(sessionId)),
      context: null, audioSource: null, audioDestination: null, shadowContext: null, shadowGraph: null, recovering: false,
      timer: null, reportedAt: performance.now(), lastHeartbeat: performance.now(), sequence: 0,
      unacknowledged: new Map(), inFlightBytes: 0, listeners: [] };
    this.session = session;
    const options = videoOptions({ quality, region });
    const preset = VIDEO_PRESETS[options.quality];
    const budget = queueBudget(preset.bitrate);
    session.budget = budget;
    this.state = { ...idleState(normalizeDelay(delay)), ...options, mode: "av", alignAudio: Boolean(alignAudio), active: true, phase: "capturing",
      tabId, tabTitle, sessionId, viewerTabId: null, startedAt: Date.now(), bufferRemaining: delay,
      actualDelay: null, bufferedSeconds: 0, contextState: "not-used" };
    const config = () => ({ type: "CONFIG", mime: this.state.mime, delay: this.state.delay, tabTitle, quality: this.state.quality,
      region: options.region, alignAudio: this.state.alignAudio, width: this.state.width, height: this.state.height, targetFps: this.state.targetFps, maxQueuedBytes: session.budget.playback });
    this.emit();
    let ready;
    const consumerReady = new Promise(resolve => { ready = resolve; });
    session.channel.onmessage = ({ data }) => {
      if (data.type === "RELEASED") { session.released?.(); return; }
      if (this.session !== session) return;
      if (data.type === "HELLO" && session.configReady) session.channel.postMessage(config());
      if (data.type === "RECEIVED" && session.unacknowledged.has(data.sequence)) {
        session.inFlightBytes -= session.unacknowledged.get(data.sequence);
        session.unacknowledged.delete(data.sequence);
      }
      if (data.type === "READY") { session.lastHeartbeat = performance.now(); ready(); }
      if (data.type === "STATUS") {
        session.lastHeartbeat = session.reportedAt = performance.now();
        const { phase, bufferRemaining, pauseRemaining, actualDelay, clockDelay, bufferedSeconds, notice, blocked, outputFps, outputWidth, outputHeight } = data;
        const changed = phase !== this.state.phase || blocked !== this.state.blocked;
        Object.assign(this.state, { phase, bufferRemaining, pauseRemaining, actualDelay, clockDelay, bufferedSeconds, notice, blocked, outputFps, outputWidth, outputHeight });
        if (changed) this.emit(); // Status transitions only; no worker heartbeat.
      }
      if (data.type === "ERROR") void this.fail(session, "error", data.error);
      if (data.type === "CLOSED") void this.fail(session, "interrupted", "[AV-001] 延迟播放页已关闭，采集已释放，网页恢复原声。");
    };
    try {
      if (options.region !== "tab" && !geometry?.rect) throw new Error("[AV-002] 播放器区域定位失败，请重新启动或手动框选。");
      const size = captureSize(preset, geometry);
      const stream = await withTimeout(this.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
        video: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId,
          maxWidth: size.width, maxHeight: size.height, minFrameRate: preset.fps, maxFrameRate: maxPresetFps } },
      }), 12000, stopTracks, "[AV-015] 等待浏览器提供音画采集流超时。").catch(error => {
        throw new Error(captureError(error, "[AV-021] 浏览器无法提供标签页采集流。"), { cause: error });
      });
      if (this.session !== session) { stopTracks(stream); return this.snapshot(); }
      session.stream = stream;
      if (!stream.getAudioTracks().length || !stream.getVideoTracks().length) throw new Error("[AV-003] 采集流缺少音轨或画面，请重新启动。");
      const viewerTabId = await this.openViewer(sessionId);
      if (this.session !== session) return this.snapshot();
      this.state.viewerTabId = viewerTabId;
      let audioTrack = stream.getAudioTracks()[0];
      let { sampleRate, channelCount } = audioTrack.getSettings();
      // Feed supported native formats straight to AAC. Use Web Audio to
      // resample/downmix unusual capture formats without a speaker connection.
      if (![44100, 48000].includes(sampleRate) || ![1, 2].includes(channelCount)) {
        const context = session.context = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
        await withTimeout(context.resume(), 4000, undefined, "[AV-016] 等待音轨转换启动超时。");
        if (this.session !== session) return this.snapshot();
        if (context.state !== "running") throw new Error("[AV-004] 音画音频处理无法启动，请重新启动。");
        session.audioSource = context.createMediaStreamSource(stream);
        session.audioDestination = context.createMediaStreamDestination();
        session.audioSource.connect(session.audioDestination);
        audioTrack = session.audioDestination.stream.getAudioTracks()[0];
        sampleRate = 48000;
        channelCount = 2;
      }
      this.state.sampleRate = sampleRate;
      if (this.state.alignAudio && this.createContext) {
        try {
          const shadowContext = this.createContext();
          session.shadowContext = shadowContext;
          // Wire the pre-warm delay line even before the context starts: the
          // session timer keeps resuming it, and the handoff adopts whatever
          // buffer has accumulated instead of dropping a late-starting graph.
          const shadowStream = globalThis.MediaStream ? new MediaStream(stream.getAudioTracks()) : stream;
          session.shadowGraph = new DelayGraph(
            shadowContext,
            shadowContext.createMediaStreamSource(shadowStream),
            this.state.delay,
            shadowContext.destination,
            { muted: true },
          );
          await withTimeout(shadowContext.resume(), 4000);
          if (this.session !== session) return this.snapshot();
        } catch {
          // Pre-warming must never fail the A/V session itself. Only release a
          // context whose graph could not be wired at all; a wired context is
          // retried by the session timer and adopted on handoff.
          if (!session.shadowGraph) {
            if (session.shadowContext) await withTimeout(session.shadowContext.close(), 2000).catch(() => {});
            session.shadowContext = null;
          }
        }
      }
      const videoTrack = stream.getVideoTracks()[0];
      // Reserve the capture source's frame-rate ceiling once. The current
      // track constraint controls delivery and can be raised without recapture.
      if (preset.fps < maxPresetFps) await applyVideoPreset(videoTrack, size, preset.fps);
      if (this.session !== session) return this.snapshot();
      const settings = videoTrack.getSettings();
      Object.assign(this.state, { captureWidth: settings.width, captureHeight: settings.height,
        sourceWidth: geometry?.sourceWidth, sourceHeight: geometry?.sourceHeight,
        frameRate: settings.frameRate, targetFps: preset.fps, videoBitrate: preset.bitrate, mime: videoMime(preset) });
      session.encoder = new AVEncoder({ preset, geometry: options.region === "tab" ? null : geometry, maxBytes: budget.pending,
        onFormat: format => Object.assign(this.state, format),
        onClock: (origin, first) => session.channel.postMessage({ type: first ? "STARTED" : "CLOCK", origin }),
        onBytes: (bytes, mime) => {
          session.lastFragment = performance.now();
          session.inFlightBytes += bytes.byteLength;
          if (session.inFlightBytes > session.budget.pending) throw new Error("[AV-005] 播放页接收编码数据过慢，请重新启动或降低画质。");
          session.unacknowledged.set(session.sequence, bytes.byteLength);
          session.encodedBytes += bytes.byteLength;
          this.state.encodedMbps = session.encodedBytes * 8 / 1_000_000 / Math.max(0.1, (performance.now() - session.recordingAt) / 1000);
          session.channel.postMessage({ type: "CHUNK", sequence: session.sequence++, bytes, mime });
        },
        onError: error => void this.fail(session, "error", errorText(error, "[AV-017] 音画编码失败。")) });
      for (const track of stream.getTracks()) {
        const ended = () => void this.fail(session, "interrupted", "[AV-006] 标签页音画采集已结束。请回到直播网页重新启动。");
        track.addEventListener("ended", ended);
        session.listeners.push(() => track.removeEventListener("ended", ended));
      }
      session.configReady = true;
      session.channel.postMessage(config());
      await withTimeout(consumerReady, 8000, undefined, "[AV-018] 等待延迟播放页确认就绪超时。");
      if (this.session !== session) return this.snapshot();
      session.lastFragment = session.recordingAt = performance.now();
      session.encodedBytes = 0;
      await session.encoder.start(videoTrack, audioTrack, sampleRate, channelCount);
      if (this.session !== session) return this.snapshot();
      session.timer = setInterval(() => {
        if (performance.now() - session.lastFragment > 15000) {
          void this.fail(session, "error", "[AV-007] 长时间未收到完整的音画分片，已停止采集。");
          return;
        }
        if (session.context && session.context.state !== "running") void this.recover(session);
        // Keep trying to start the pre-warm context; a late start still
        // preserves whatever delay buffer has accumulated for the switch back.
        if (session.shadowContext && session.shadowContext.state === "suspended") {
          void withTimeout(session.shadowContext.resume(), 2000).catch(() => {});
        }
        // Hidden silent tabs can have timers batched once per minute by Chrome.
        // Closing a viewer is handled immediately via CLOSED/tabs.onRemoved.
        if (performance.now() - session.lastHeartbeat > 120000) {
          void this.fail(session, "error", "[AV-008] 延迟播放页长时间无响应，已停止采集。请重新启动。");
        }
      }, 3000);
      return this.snapshot();
    } catch (error) { await this.fail(session, "error", errorText(error, "[AV-019] 音画采集或编码启动失败，请回到直播页重试。")); return this.snapshot(); }
  }
  setDelay(value) {
    this.state.delay = normalizeDelay(value);
    this.session?.shadowGraph?.setDelay(this.state.delay);
    this.session?.channel.postMessage({ type: "DELAY", delay: this.state.delay });
    this.emit();
    return this.snapshot();
  }
  async setQuality(quality) {
    const session = this.session;
    if (!session?.encoder || !Object.hasOwn(VIDEO_PRESETS, quality)) throw new Error("[AV-009] 当前无法切换到所选画质。");
    if (quality === this.state.quality) return;
    const preset = VIDEO_PRESETS[quality];
    if (!(await VideoEncoder.isConfigSupported(encoderConfig(preset, preset))).supported) throw new Error("[AV-010] 此设备不支持所选画质。");
    const videoTrack = session.stream.getVideoTracks()[0];
    const size = captureSize(preset, session.encoder.geometry);
    try { await applyVideoPreset(videoTrack, size, preset.fps); }
    catch (error) { throw new Error(errorText(error, "[AV-011] 当前采集不支持所选画质。")); }
    if (this.session !== session) throw new Error("[AV-012] 播放已结束。");
    session.encoder.preset = preset;
    // Older, higher-bitrate fragments can still be waiting at each stage.
    const budget = queueBudget(preset.bitrate);
    session.budget.pending = Math.max(session.budget.pending, budget.pending);
    session.budget.playback = Math.max(session.budget.playback, budget.playback);
    session.encoder.maxBytes = session.budget.pending;
    Object.assign(this.state, { quality, mime: videoMime(preset), targetFps: preset.fps, videoBitrate: preset.bitrate,
      frameRate: videoTrack.getSettings().frameRate });
    session.channel.postMessage({ type: "QUALITY", quality, maxQueuedBytes: session.budget.playback });
  }
  async setRegion({ sessionId, geometry, error }) {
    const session = this.session;
    if (!session || this.state.sessionId !== sessionId) return this.snapshot();
    if (error || !geometry?.rect) await this.fail(session, "interrupted", errorText(error, "[AV-013] 播放器区域已丢失，请重新启动。"));
    else {
      if (session.encoder) session.encoder.geometry = geometry;
      Object.assign(this.state, { sourceWidth: geometry.sourceWidth, sourceHeight: geometry.sourceHeight });
    }
    return this.snapshot();
  }
  async handoffToAudio() {
    const session = this.session;
    if (!session?.stream || !this.state.alignAudio) throw new Error("[AV-022] 当前没有可切回纯音频的音画会话。");
    const audioTracks = session.stream.getAudioTracks();
    if (!audioTracks.length || audioTracks.some(track => track.readyState === "ended")) {
      throw new Error("[AV-023] 采集音轨已结束，无法切回纯音频，请重新启动。");
    }
    const { tabId, tabTitle, sessionId, delay } = this.state;
    this.session = null;
    clearInterval(session.timer);
    session.listeners.forEach(remove => remove());
    const encoderStopped = session.encoder?.close();
    // The worker has muted the viewer. Its cleanup can proceed independently.
    session.channel.postMessage({ type: "STOP", handoff: true });
    session.channel.close();
    session.audioSource?.disconnect();
    session.audioDestination?.stream.getTracks().forEach(track => track.stop());
    // Chrome can end the entire tab capture when the original video track stops.
    // Disable it after closing the encoder and let AudioEngine release both tracks.
    session.stream.getVideoTracks().forEach(track => { track.enabled = false; });
    await withTimeout(encoderStopped, 2000).catch(() => {});
    if (session.context) await withTimeout(session.context.close(), 2000).catch(() => {});
    const handoff = {
      stream: session.stream,
      context: session.shadowContext,
      graph: session.shadowGraph,
      tabId,
      tabTitle,
      sessionId,
      delay,
    };
    session.shadowContext = null;
    session.shadowGraph = null;
    this.state = { ...idleState(delay), mode: "av", tabId, tabTitle };
    return handoff;
  }
  async release(session) {
    if (!session) return;
    clearInterval(session.timer);
    session.listeners.forEach(remove => remove());
    const encoderStopped = session.encoder?.close();
    // Silence buffered output before allowing Chrome to restore the source audio.
    const released = new Promise(resolve => { session.released = resolve; });
    session.channel.postMessage({ type: "STOP" });
    await withTimeout(released, 1000).catch(() => {});
    try { session.shadowGraph?.disconnect(); } catch { /* context may already be closed */ }
    if (session.shadowContext && session.shadowContext.state !== "closed") {
      await withTimeout(session.shadowContext.close(), 2000).catch(() => {});
    }
    session.audioSource?.disconnect();
    session.audioDestination?.stream.getTracks().forEach(track => track.stop());
    if (session.stream) stopTracks(session.stream);
    await withTimeout(encoderStopped, 2000).catch(() => {});
    if (session.context) await withTimeout(session.context.close(), 2000).catch(() => {});
    session.channel.close();
  }
  async recover(session) {
    if (this.session !== session || session.recovering) return;
    session.recovering = true;
    this.emit();
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await withTimeout(session.context.resume(), 2000, undefined, "[AV-020] 音频输出恢复超时。"); } catch (error) { lastError = error; }
      if (this.session !== session) return;
      if (session.context.state === "running") { session.recovering = false; this.emit(); return; }
    }
    await this.fail(session, "error", errorText(lastError, "[AV-014] 音画音频处理暂停后无法恢复，请重新启动。"));
  }
  async fail(session, phase, error) {
    if (!session || this.session !== session) return;
    this.session = null; // Cancel pending capture/consumer initialization too.
    this.state = { ...this.state, active: false, phase, error, notice: "", bufferRemaining: 0, pauseRemaining: 0 };
    // A viewer CLOSED event can race with the worker's STOP command. Keep the
    // release promise after clearing session so STOP still waits for tracks,
    // encoder and AudioContext cleanup before the document is destroyed.
    this.cleanupPromise = this.release(session);
    this.emit();
    await this.cleanupPromise;
  }
  async stop(reason = "") {
    const session = this.session;
    this.session = null;
    if (session) this.cleanupPromise = this.release(session);
    await this.cleanupPromise;
    this.state = { ...idleState(this.state.delay), mode: "av", tabId: this.state.tabId, tabTitle: this.state.tabTitle, notice: reason };
    this.emit();
    return this.snapshot();
  }
}
