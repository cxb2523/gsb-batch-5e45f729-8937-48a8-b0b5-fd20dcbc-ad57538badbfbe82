// The attributes a page's WebGL context is made with when the page leaves them out: a browser's. WebGL's
// WebGLContextAttributes dictionary defaults `antialias` and `alpha` to true (WebGL 1.0 5.2), and a browser grants
// them. The mini-game platform's getContext defaults both false, and the runtime's is the platform's: a scene a page drew
// with smoothed edges in a browser was stair-stepped here wherever it did not ask, and a drawing buffer it left
// transparent would be opaque. A page's canvas, an element or an OffscreenCanvas, asks for both unless the page says
// otherwise.

const WEBGL = /^(webgl|webgl2|experimental-webgl)$/;

// WebGLContextAttributes' members (WebGL 1.0 5.2, with WebGL 2.0's and the WebXR and desynchronized additions).
const MEMBERS = ["alpha", "antialias", "depth", "desynchronized", "failIfMajorPerformanceCaveat", "powerPreference",
  "premultipliedAlpha", "preserveDrawingBuffer", "stencil", "xrCompatible"];

// The dictionary the page's `options` is, with the page's defaults: each member read once, as WebIDL converts a
// dictionary (an inherited or accessor member counts), and `antialias` and `alpha` true when absent. What is not an
// object is passed on as it is, for the runtime to refuse as a browser does.
function withPageDefaults(options) {
  if (options === undefined || options === null) return { alpha: true, antialias: true };
  if (typeof options !== "object" && typeof options !== "function") return options;
  const attributes = {};
  for (const member of MEMBERS) {
    const value = options[member];
    if (value !== undefined) attributes[member] = value;
  }
  if (attributes.alpha === undefined) attributes.alpha = true;
  if (attributes.antialias === undefined) attributes.antialias = true;
  return attributes;
}

// Make `canvas`'s WebGL contexts with a browser's defaults.
export function installPageWebGLDefaults(canvas) {
  const hostGetContext = canvas.getContext;
  if (typeof hostGetContext !== "function") return;
  canvas.getContext = function getContext(type, ...rest) {
    if (WEBGL.test(String(type))) rest[0] = withPageDefaults(rest[0]);
    return hostGetContext.call(this, type, ...rest);
  };
}
