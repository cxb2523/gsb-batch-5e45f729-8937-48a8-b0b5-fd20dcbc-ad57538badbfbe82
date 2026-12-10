// A page's WebGL context is made with a browser's defaults where the page leaves an attribute out: WebGL's
// WebGLContextAttributes default `antialias` and `alpha` to true, and the mini-game platform's getContext, which the
// runtime's follows, defaults both false. Every canvas a page has -- the screen, an element, an OffscreenCanvas -- asks
// for both unless the page says otherwise, and the attributes it does give reach the runtime as given.
import assert from "node:assert/strict";

const asked = [];
globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  getSystemInfoSync: () => ({ platform: "android", system: "Android 14", language: "en", version: "1.0.0", screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  onWindowResize: () => {},
  createImage: () => ({}),
  createCanvas: () => ({
    width: 300, height: 150,
    // What the runtime is asked for: the type and the attributes as they reach it.
    getContext(type, options) { asked.push([type, options]); return { type }; },
    toDataURL: () => "data:,",
  }),
  onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
};

await import("../src/index.js");
const last = () => asked[asked.length - 1];

const screen = globalThis.canvas;
screen.getContext("webgl");
assert.deepEqual(last(), ["webgl", { alpha: true, antialias: true }], "the screen's WebGL context is antialiased when the page does not say");

const element = globalThis.document.createElement("canvas");
element.getContext("webgl2", { antialias: false });
assert.deepEqual(last(), ["webgl2", { alpha: true, antialias: false }], "a page that declines antialiasing does not get it");
element.getContext("experimental-webgl", { alpha: false, stencil: true });
assert.deepEqual(last(), ["experimental-webgl", { alpha: false, stencil: true, antialias: true }],
  "the attributes the page gives reach the runtime, with the default it leaves out");
element.getContext("webgl", null);
assert.deepEqual(last(), ["webgl", { alpha: true, antialias: true }], "null is the dictionary's defaults");

// Read as WebIDL reads a dictionary: an inherited member counts, an accessor is read once.
let reads = 0;
const inherited = Object.create({ depth: false }, { preserveDrawingBuffer: { get() { reads++; return true; } } });
element.getContext("webgl", inherited);
assert.deepEqual(last(), ["webgl", { alpha: true, antialias: true, depth: false, preserveDrawingBuffer: true }]);
assert.equal(reads, 1, "each member is read once");

// Not WebGL: passed on as it is.
element.getContext("2d");
assert.deepEqual(last(), ["2d", undefined], "a 2D context's options are the page's");
const willRead = { willReadFrequently: true };
element.getContext("2d", willRead);
assert.equal(last()[1], willRead);
// Not a dictionary: passed on for the runtime to refuse, as a browser does.
element.getContext("webgl", 7);
assert.deepEqual(last(), ["webgl", 7]);

const offscreen = new globalThis.OffscreenCanvas(16, 16);
offscreen.getContext("webgl2");
assert.deepEqual(last(), ["webgl2", { alpha: true, antialias: true }], "an OffscreenCanvas's WebGL context is a page's too");

assert.equal(element.getContext.name, "getContext");
assert.equal(element.getContext.length, 1, "getContext(contextId, ...arguments), as HTML has it");
console.log("webgl-defaults: ok");
