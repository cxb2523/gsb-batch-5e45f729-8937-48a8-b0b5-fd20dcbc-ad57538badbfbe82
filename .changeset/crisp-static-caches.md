---
"@canvas-tile-engine/renderer-canvas": patch
"@canvas-tile-engine/renderer-server": patch
"@canvas-tile-engine/renderer-webgl": patch
"@canvas-tile-engine/core": patch
---

Keep static layers as sharp as dynamic ones through every pixel-density change, and stop offscreen-bitmap memory from accumulating.

- Browser renderers now own an unconditional DPR watcher. Browser zoom and moving the window onto a display with another density are detected with a `(resolution: Xdppx)` media query (with the `resize` event as fallback), so the canvas is re-backed and the Canvas2D static caches re-record at the new ratio on one frame even when the window size does not change. Previously the re-record could be skipped entirely when neither responsive mode nor `eventHandlers.resize` was enabled, which left only the static layer blurry until an unrelated frame happened to re-run it.
- High-ratio image exports no longer stretch the screen's static bitmap. Each export records a one-off bitmap at the export ratio, confined to the exported world rectangle, so a map-wide cache that the size caps force to a lower ratio on screen still exports at full resolution for the visible region. Export bitmaps are reused for repeat exports of the same frame and bounded by a small per-layer LRU; replaced, evicted and cleared bitmaps are released through the platform's dispose hook when one exists.
- Repeated zooms, density flips and exports now return to a memory level that matches the current scene instead of retaining every offscreen ever allocated.
