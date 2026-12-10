// Serialized by chrome.scripting into the activeTab's isolated world. This is
// read-only: no DOM/style writes, media control calls or network access.
export function locatePlayer(sessionId, scope = "player", manual = null) {
  globalThis.__liveAudioSyncLocator?.close();
  const viewport = () => ({ width: innerWidth, height: innerHeight, scrollX, scrollY, devicePixelRatio });
  const host = document.location.hostname;
  const onSite = domain => host === domain || host.endsWith("." + domain);
  const tencent = onSite("sports.qq.com");
  const tencentFrame = () => document.querySelector("#live-box #liveIframe");
  let observedVideo, resize, observedFrame, frameDocument, frameMutations;

  function watchFrame(frame) {
    if (frame !== observedFrame) {
      if (observedFrame) {
        observedFrame.removeEventListener("load", schedule);
        resize?.unobserve(observedFrame);
      }
      observedFrame = frame;
      if (frame) {
        frame.addEventListener("load", schedule);
        resize.observe(frame);
      }
    }
    const doc = frame?.contentDocument;
    if (doc === frameDocument) return;
    frameMutations?.disconnect();
    frameDocument?.removeEventListener("resize", schedule, true);
    frameDocument?.removeEventListener("scroll", schedule, true);
    frameDocument = doc;
    if (doc) {
      frameMutations ??= new MutationObserver(schedule);
      frameMutations.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
      doc.addEventListener("resize", schedule, true);
      doc.addEventListener("scroll", schedule, true);
    }
  }

  // object-position percentages refer to the space left AFTER fitting the video.
  function positionOffset(value, space) {
    if (value === "center") return space / 2;
    if (value === "left" || value === "top") return 0;
    if (value === "right" || value === "bottom") return space;
    if (/^-?[\d.]+%$/.test(value)) return space * parseFloat(value) / 100;
    if (/^-?[\d.]+px$/.test(value)) return parseFloat(value);
    const calc = /^calc\(([-\d.]+)% ([+-]) ([\d.]+)px\)$/.exec(value);
    if (calc) return space * Number(calc[1]) / 100 + (calc[2] === "+" ? 1 : -1) * Number(calc[3]);
    throw new Error("[LOC-001] 无法确定视频画面的对齐位置，请手动框选。");
  }

  function pictureBox(video, box) {
    if (!video.videoWidth || !video.videoHeight) throw new Error("[LOC-002] 视频画面尚未就绪，请在直播开始播放后重试。");
    const style = getComputedStyle(video);
    const px = value => parseFloat(value) || 0;
    const left = px(style.borderLeftWidth) + px(style.paddingLeft);
    const top = px(style.borderTopWidth) + px(style.paddingTop);
    const insetX = left + px(style.paddingRight) + px(style.borderRightWidth);
    const insetY = top + px(style.paddingBottom) + px(style.borderBottomWidth);
    // Resolve object-fit in layout coordinates, then map to viewport coordinates.
    const borderBox = style.boxSizing === "border-box";
    const width = px(style.width) - (borderBox ? insetX : 0);
    const height = px(style.height) - (borderBox ? insetY : 0);
    if (width <= 0 || height <= 0) throw new Error("[LOC-003] 视频画面尚未显示，请在直播开始播放后重试。");
    const scaleX = box.width / (width + insetX), scaleY = box.height / (height + insetY);
    let w = width, h = height;
    if (style.objectFit !== "fill") {
      const contain = Math.min(width / video.videoWidth, height / video.videoHeight);
      const scales = { contain, cover: Math.max(width / video.videoWidth, height / video.videoHeight),
        none: 1, "scale-down": Math.min(1, contain) };
      w = video.videoWidth * scales[style.objectFit];
      h = video.videoHeight * scales[style.objectFit];
    }
    const positions = style.objectPosition.match(/calc\([^)]*\)|\S+/g);
    if (positions.length !== 2) throw new Error("[LOC-004] 无法确定视频画面的对齐位置，请手动框选。");
    const [posX, posY] = positions;
    const x = positionOffset(posX, width - w), y = positionOffset(posY, height - h);
    const x1 = Math.max(0, x), y1 = Math.max(0, y);
    const x2 = Math.min(width, x + w), y2 = Math.min(height, y + h);
    if (!(x2 > x1 && y2 > y1)) throw new Error("[LOC-005] 未找到可见的视频画面，请检查播放器或手动框选。");
    return { left: box.left + (left + x1) * scaleX, top: box.top + (top + y1) * scaleY,
      width: (x2 - x1) * scaleX, height: (y2 - y1) * scaleY };
  }

  function read() {
    const vp = viewport();
    if (scope === "viewport") return { viewport: vp };
    if (scope === "element") {
      const box = globalThis.__liveAudioSyncElement?.bounds();
      if (!box) throw new Error("[LOC-006] 请先选择当前网页中可见的组件。已移除或移出画面的组件需要重新选择。");
      return { viewport: vp, rect: { x: box.left / vp.width, y: box.top / vp.height,
        width: box.width / vp.width, height: box.height / vp.height }, label: "网页组件" };
    }
    if (scope === "manual") {
      if (!manual || Math.abs(manual.viewport.width - vp.width) > 2 || Math.abs(manual.viewport.height - vp.height) > 2 ||
        Math.abs((manual.viewport.scrollX ?? vp.scrollX) - vp.scrollX) > 2 || Math.abs((manual.viewport.scrollY ?? vp.scrollY) - vp.scrollY) > 2) {
        throw new Error("[LOC-007] 手动区域尚未设置，或网页滚动/窗口尺寸已改变，请重新框选播放器区域。");
      }
      return { viewport: vp, rect: manual.rect, label: "手动区域" };
    }
    let liveSelector;
    if (onSite("yangshipin.cn")) liveSelector = ".live-main-l-player";
    if (onSite("qie.tv")) liveSelector = "#live-room-player";
    const frame = tencent ? tencentFrame() : null;
    if (resize && tencent) watchFrame(frame);
    if (frame && !frame.contentDocument) throw new Error("[LOC-008] 无法读取腾讯体育播放器，请选择「手动框选」。");
    const root = frame?.contentDocument || document.querySelector(tencent ? "#live-box" : liveSelector || "#live-player") || document;
    const videos = [...root.querySelectorAll("video")].map(video => ({ video, box: video.getBoundingClientRect() }))
      .filter(({ video, box }) => box.width >= 120 && box.height >= 80 && getComputedStyle(video).visibility !== "hidden")
      .sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
    const selected = videos[0];
    if (!selected) throw new Error("[LOC-009] 未找到可见播放器。请先正常播放直播，或选择「手动框选」。");
    const { video } = selected;
    if (video !== observedVideo) {
      if (observedVideo) resize?.unobserve(observedVideo);
      observedVideo = video;
      resize?.observe(video);
    }
    let { left, top, width, height } = liveSelector || tencent ? pictureBox(video, selected.box) : selected.box;
    if (frame) {
      const bounds = frame.getBoundingClientRect();
      const scaleX = bounds.width / frame.offsetWidth, scaleY = bounds.height / frame.offsetHeight;
      if (!(scaleX > 0 && scaleY > 0) || left < -2 || top < -2 ||
        left + width > frame.clientWidth + 2 || top + height > frame.clientHeight + 2) {
        throw new Error("[LOC-010] 视频未完整显示在腾讯体育播放器内，请手动框选可见区域。");
      }
      left = bounds.left + (frame.clientLeft + left) * scaleX;
      top = bounds.top + (frame.clientTop + top) * scaleY;
      width *= scaleX;
      height *= scaleY;
    }
    if (left < -2 || top < -2 || left + width > vp.width + 2 || top + height > vp.height + 2) {
      throw new Error("[LOC-011] 播放器未完整显示在网页内。请滚动到完整画面后重新启动，或手动框选可见区域。");
    }
    const x = Math.max(0, left), y = Math.max(0, top);
    return { viewport: vp, rect: { x: x / vp.width, y: y / vp.height,
      width: (Math.min(left + width, vp.width) - x) / vp.width,
      height: (Math.min(top + height, vp.height) - y) / vp.height },
      sourceWidth: video.videoWidth, sourceHeight: video.videoHeight, label: "播放器区域" };
  }
  let initial;
  try { initial = read(); } catch (error) { return { error: error.message }; }
  if (!sessionId || scope === "viewport") return initial;
  let last = JSON.stringify(initial), timer, closed = false;
  const report = () => {
    if (closed) return;
    let geometry, error;
    try { geometry = read(); } catch (e) { error = e.message; }
    const next = JSON.stringify(geometry || { error });
    if (next === last) return;
    last = next;
    try {
      void chrome.runtime.sendMessage({ channel: "live-audio-sync", target: "worker", type: "REGION_CHANGED",
        sessionId, geometry, error }).catch(close);
    } catch { close(); } // Extension reload can synchronously invalidate runtime.
  };
  const schedule = () => { if (!timer && !closed) timer = setTimeout(() => { timer = null; report(); }, 200); };
  let interval, mutations;
  if (scope === "element") {
    // Transforms and layout shifts can move the selected box without resizing it.
    interval = setInterval(report, 200);
  } else {
    resize = new ResizeObserver(schedule);
    resize.observe(document.documentElement);
    if (observedVideo) resize.observe(observedVideo);
    if (scope === "player" && tencent) watchFrame(tencentFrame());
    mutations = new MutationObserver(schedule);
    mutations.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    addEventListener("scroll", schedule, true);
    addEventListener("resize", schedule);
    document.addEventListener("resize", schedule, true); // Intrinsic video dimensions changed.
  }
  function leave() {
    close();
    if (scope === "element") {
      try {
        void chrome.runtime.sendMessage({ channel: "live-audio-sync", target: "worker", type: "REGION_CHANGED",
          sessionId, error: "[LOC-012] 源网页已离开，请重新选择组件。" }).catch(() => {});
      } catch { /* Extension already unloaded. */ }
    }
  }
  function close() {
    closed = true; clearTimeout(timer); clearInterval(interval); watchFrame(null); resize?.disconnect(); mutations?.disconnect();
    removeEventListener("scroll", schedule, true); removeEventListener("resize", schedule);
    document.removeEventListener("resize", schedule, true);
    removeEventListener("pagehide", leave);
    if (globalThis.__liveAudioSyncLocator?.sessionId === sessionId) delete globalThis.__liveAudioSyncLocator;
  }
  addEventListener("pagehide", leave, { once: true });
  globalThis.__liveAudioSyncLocator = { sessionId, close };
  return initial;
}
export function releaseLocator(sessionId) {
  if (globalThis.__liveAudioSyncLocator?.sessionId === sessionId) globalThis.__liveAudioSyncLocator.close();
}
