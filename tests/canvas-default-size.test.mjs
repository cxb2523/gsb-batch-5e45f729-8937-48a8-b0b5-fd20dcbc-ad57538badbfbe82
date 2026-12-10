// A <canvas> the page makes is 300 x 150 until it is sized, as HTML's is. The runtime's `migo.createCanvas()` makes
// every canvas after the screen at the screen's size (the platform's canvases start at the screen's size); a page
// reading the size of a canvas it has not sized reads HTML's default, and the screen itself is left as the runtime
// made it.
import assert from "node:assert/strict";

const made = [];
globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  getSystemInfoSync: () => ({ platform: "android", system: "Android 14", language: "en", version: "1.0.0", screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  onWindowResize: () => {},
  createImage: () => ({}),
  createCanvas: () => {
    // As web/03_canvas.js: the screen first, then offscreen canvases at the screen's size; a width or height the
    // content sets is recorded.
    const canvas = {
      n: made.length, _w: 1170, _h: 2532, _sizedByContent: false,
      get width() { return this._w; }, set width(v) { this._w = v; this._sizedByContent = true; },
      get height() { return this._h; }, set height(v) { this._h = v; this._sizedByContent = true; },
      getContext() { this._context = {}; return this._context; }, toDataURL: () => "data:,",
    };
    made.push(canvas);
    return canvas;
  },
  onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
};

await import("../src/index.js");
const screen = globalThis.canvas;
assert.equal(screen.width, 1170, "the screen keeps the size the runtime gave it");
assert.equal(screen.height, 2532);
assert.equal(screen._sizedByContent, false, "and is not taken for a canvas the page sized");

// Made before the document is ready, so it is not the one canvas handed the screen (document.js).
const element = globalThis.document.createElement("canvas");
assert.notEqual(element, screen);
assert.equal(element.width, 300, "a canvas element is 300 wide until it is sized");
assert.equal(element.height, 150, "and 150 high");
element.width = 64;
assert.equal(element.width, 64, "and the page's size replaces it");
console.log("canvas-default-size: ok");
