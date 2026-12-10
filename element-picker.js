// Injected on demand into the source document's isolated world. The selection
// lives with that document, independently of the popup and service worker.
export function pickElement() {
  globalThis.__liveAudioSyncPicker?.();
  const host = document.createElement("div");
  host.popover = "manual";
  host.tabIndex = -1;
  host.style.cssText = `
    all: initial !important; position: fixed !important; inset: 0 !important;
    width: auto !important; height: auto !important; margin: 0 !important;
    padding: 0 !important; border: 0 !important; background: transparent !important;
    cursor: crosshair !important; overflow: hidden !important; pointer-events: auto !important;
  `;
  const root = host.attachShadow({ mode: "closed" });
  const outline = document.createElement("div");
  outline.style.cssText = "position:fixed;pointer-events:none;box-sizing:border-box;border:2px solid #337af0;background:rgba(60,140,255,.18)";
  const hint = document.createElement("div");
  hint.style.cssText = `
    position: fixed; pointer-events: none; left: 12px; top: 12px; max-width: calc(100% - 24px);
    box-sizing: border-box; padding: 7px 12px; border-radius: 6px;
    background: #182538; color: white; font: 13px/1.5 system-ui,sans-serif;
  `;
  const instructions = "点击保存选区 · ↑ 外层 · ↓ 内层 · Esc 取消";
  hint.textContent = instructions;
  outline.hidden = true;
  root.append(outline, hint);
  let previousFocus = document.activeElement;
  (document.fullscreenElement || document.documentElement).append(host);
  host.showPopover();
  host.focus({ preventScroll: true });

  function parentOf(node) {
    return node.assignedSlot || node.parentElement || node.getRootNode().host;
  }

  // Use the same visible rectangle for highlighting and for subsequent crops.
  function visibleBounds(element) {
    if (!element?.isConnected || element.ownerDocument !== document ||
        getComputedStyle(element).visibility !== "visible") return null;
    const box = element.getBoundingClientRect();
    let left = Math.max(0, box.left), top = Math.max(0, box.top);
    let right = Math.min(innerWidth, box.right), bottom = Math.min(innerHeight, box.bottom);
    for (let parent = parentOf(element); parent; parent = parentOf(parent)) {
      if (parent === document.scrollingElement) continue;
      const css = getComputedStyle(parent);
      if (css.overflowX === "visible" && css.overflowY === "visible") continue;
      if (!parent.offsetWidth || !parent.offsetHeight) continue;
      const bounds = parent.getBoundingClientRect();
      const sx = bounds.width / parent.offsetWidth, sy = bounds.height / parent.offsetHeight;
      const x = bounds.left + parent.clientLeft * sx, y = bounds.top + parent.clientTop * sy;
      if (css.overflowX !== "visible") {
        left = Math.max(left, x);
        right = Math.min(right, x + parent.clientWidth * sx);
      }
      if (css.overflowY !== "visible") {
        top = Math.max(top, y);
        bottom = Math.min(bottom, y + parent.clientHeight * sy);
      }
    }
    return right - left >= 2 && bottom - top >= 2 ? { left, top, width: right - left, height: bottom - top } : null;
  }

  function hit(x, y) {
    // The shield receives the real click, including over embedded frames.
    // Temporarily exclude it when hit-testing the page below it.
    host.style.setProperty("pointer-events", "none", "important");
    try {
      let node = document.elementFromPoint(x, y);
      while (node?.shadowRoot) {
        const child = node.shadowRoot.elementFromPoint(x, y);
        if (!child || child === node || child.getRootNode() !== node.shadowRoot) break;
        node = child;
      }
      return node;
    } finally { host.style.setProperty("pointer-events", "auto", "important"); }
  }

  const controller = new AbortController();
  const listen = (target, type, handler) => target.addEventListener(type, handler, { capture: true, signal: controller.signal });
  let leaf, path = [], depth = 0, pointer, frame;
  function update(step = 0) {
    if (!pointer) return;
    const node = hit(pointer.x, pointer.y);
    if (leaf !== node) { leaf = node; depth = 0; }
    path = [];
    for (let target = leaf; target; target = parentOf(target)) {
      const box = target.getBoundingClientRect();
      if (box.width >= 2 && box.height >= 2) path.push(target);
    }
    depth = Math.max(0, Math.min(depth + step, path.length - 1));
    const target = path[depth];
    const box = visibleBounds(target);
    outline.hidden = !box;
    hint.textContent = instructions;
    if (!box) return;
    Object.assign(outline.style, { left: box.left + "px", top: box.top + "px", width: box.width + "px", height: box.height + "px" });
    hint.textContent = `${target.localName} · ${Math.round(box.width)} × ${Math.round(box.height)}　${instructions}`;
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; update(); });
  }
  function close() {
    controller.abort();
    cancelAnimationFrame(frame);
    const restoreFocus = document.activeElement === host;
    host.remove();
    if (restoreFocus && previousFocus?.isConnected) previousFocus.focus?.({ preventScroll: true });
    previousFocus = leaf = pointer = null;
    path = [];
    delete globalThis.__liveAudioSyncPicker;
  }
  globalThis.__liveAudioSyncPicker = close;
  listen(window, "pointermove", event => {
    pointer = { x: event.clientX, y: event.clientY };
    schedule();
  });
  listen(window, "resize", schedule);
  listen(window, "scroll", schedule);
  listen(window, "keydown", event => {
    if (!event.isTrusted || !["Escape", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === "Escape") return close();
    update(event.key === "ArrowUp" ? 1 : -1);
  });
  function suppress(event) { event.preventDefault(); event.stopImmediatePropagation(); }
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "auxclick", "contextmenu"]) listen(window, type, suppress);
  listen(window, "click", event => {
    suppress(event);
    if (!event.isTrusted || event.button !== 0) return;
    pointer = { x: event.clientX, y: event.clientY };
    update();
    const element = path[depth];
    if (!visibleBounds(element)) return;
    globalThis.__liveAudioSyncElement = { bounds: visibleBounds.bind(null, element) };
    close();
  });
  listen(window, "pagehide", close);
  listen(document, "visibilitychange", () => { if (document.hidden) close(); });
}

export function cancelElementPicker() {
  globalThis.__liveAudioSyncPicker?.();
}

export function elementPickerStatus() {
  return {
    picking: Boolean(globalThis.__liveAudioSyncPicker),
    selected: Boolean(globalThis.__liveAudioSyncElement?.bounds()),
  };
}
