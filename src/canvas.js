// Canvas — engines either call `document.createElement('canvas')` or
// `new Canvas()`. Both must return a host canvas (with getContext, width,
// height, toDataURL). migo.createCanvas() already does that, so we just
// expose a constructor wrapper for the `new Canvas()` form.

import { installPointerCapture } from "./pointer.js";
import { ClassList } from "./class-list.js";
import { removeStyleAttribute, setStyleAttribute, styleAttribute, styleDeclaration } from "./css-style.js";
import { childNodeMembers, insertAdjacentMembers, parentNodeMembers, selectorMembers, setTabIndex, tabIndexOf, treeAccessors } from "./element.js";
import { boxOf } from "./layout.js";
import { blurElement, focusElement } from "./focus.js";
import { datasetOf } from "./dataset.js";
import { NamedNodeMap, forgetAttributeNode } from "./attributes.js";
import { theScreen } from "./screen.js";
import { cascadedValue, styleSheetsChanged } from "./style-sheets.js";
import { installPageWebGLDefaults } from "./webgl-defaults.js";

export default function Canvas() {
  if (typeof migo.createCanvas !== "function") {
    throw new Error("[migo-web-adapter] migo.createCanvas is not available");
  }
  const c = migo.createCanvas();
  // A canvas element is 300 x 150 until the page sizes it (HTML). The runtime makes every canvas after the screen at
  // the screen's size, the mini-game platform's default; the screen itself -- the first, made by index.js before
  // there is a screen -- keeps the size the runtime gave it, which follows the surface until the page sizes it.
  if (theScreen() !== null) {
    c.width = 300;
    c.height = 150;
  }
  // Engines may want addEventListener on the canvas (touch input). Forward
  // those to the global touch event source set up by index.js.
  if (typeof c.addEventListener !== "function") {
    c.addEventListener = () => {};
    c.removeEventListener = () => {};
    c.dispatchEvent = () => {};
  }
  // Its WebGL contexts are a page's: antialiased unless the page says otherwise (webgl-defaults.js).
  installPageWebGLDefaults(c);
  // Pointer capture is bookkeeping here (every event goes to the one canvas) but engines call it.
  installPointerCapture(c);
  installElementMembers(c);
  // The runtime's canvas has a plain object for a style (Phaser's scale manager writes margins to it); make it a
  // CSSStyleDeclaration holding the same, so setProperty and cssText work on a canvas as on any element.
  // And assigning a string to it sets its declarations, as `[PutForwards=cssText]` does on any element (element.js).
  try {
    const declaration = styleDeclaration(c.style);
    Object.defineProperty(c, "style", {
      configurable: true,
      enumerable: true,
      get() { return declaration; },
      set(value) { declaration.cssText = value === null ? "" : String(value); },
    });
  } catch (_) {
    // a style the runtime made read-only stays as it is
  }
  return c;
}

// What a browser's <canvas> has and the runtime's host canvas does not, defined only where missing. Engines call these
// without feature detection because a DOM element always has them: Babylon.js's pointer-down handler ends with
// `canvas.focus()`, and the TypeError it threw there stopped every pointer observable of a Babylon scene. Things Migo
// cannot do (pointer lock, fullscreen) are left absent so `'requestPointerLock' in canvas` stays honest.
// The id, class and style attributes are the canvas's `id`, `className` and `style`, as an element's are. The runtime's
// canvas sizes itself by width and height and keeps any other attribute as a string of its own, so a canvas made from
// markup -- `<canvas id="game" class="full">` through innerHTML or insertAdjacentHTML -- had no id to be found by and no
// class for a selector or a style sheet to match. What the runtime keeps is kept too, for getAttribute.
function reflectAttributes(c) {
  const set = c.setAttribute;
  const get = c.getAttribute;
  const remove = c.removeAttribute;
  if (typeof set !== "function" || typeof get !== "function") return;
  // The names it was given, in order, for getAttributeNames and a copy (cloneNode): the runtime keeps their values only.
  const names = new Set();
  Object.defineProperty(c, "setAttribute", {
    configurable: true,
    writable: true,
    value(name, value) {
      const key = String(name).toLowerCase();
      const text = String(value);
      if (key === "id") this.id = text;
      else if (key === "class") this.className = text;
      else if (key === "style") setStyleAttribute(this, text);
      set.call(this, name, value);
      names.add(key);
      styleSheetsChanged();
    },
  });
  Object.defineProperty(c, "getAttribute", {
    configurable: true,
    writable: true,
    value(name) {
      const key = String(name).toLowerCase();
      if (key === "id" && this.id) return String(this.id);
      if (key === "class" && this.className) return String(this.className);
      // The declarations' serialization once they were changed through `style` (css-style.js).
      if (key === "style") return styleAttribute(this);
      return get.call(this, name);
    },
  });
  if (typeof remove === "function") {
    Object.defineProperty(c, "removeAttribute", {
      configurable: true,
      writable: true,
      value(name) {
        const key = String(name).toLowerCase();
        forgetAttributeNode(this, key, this.getAttribute(key));
        if (key === "id") this.id = "";
        else if (key === "class") this.className = "";
        else if (key === "style") removeStyleAttribute(this);
        remove.call(this, name);
        names.delete(key);
        styleSheetsChanged();
      },
    });
  }
  Object.defineProperty(c, "getAttributeNames", {
    configurable: true,
    writable: true,
    value() {
      const listed = [...names];
      for (const [name, present] of [["id", this.id], ["class", this.className]]) {
        if (present && !names.has(name)) listed.unshift(name);
      }
      // Last when only a change through `style` made it, as for an element (attributes.js).
      if (!names.has("style") && styleAttribute(this) !== null) listed.push("style");
      return listed;
    },
  });
  // Node.cloneNode (DOM 4.4): a new canvas, blank, with its attributes; its width and height are attributes in a
  // browser once the page sized it. The screen the page never sized has the size of the surface, not of an attribute, so
  // its copy is a canvas's default 300 x 150. A canvas holds no nodes, so a deep copy is the same.
  Object.defineProperty(c, "cloneNode", {
    configurable: true,
    writable: true,
    value() {
      const copy = Canvas();
      for (const name of this.getAttributeNames()) {
        if (name !== "width" && name !== "height") copy.setAttribute(name, this.getAttribute(name));
      }
      if (this !== theScreen() || this._sizedByContent) {
        copy.width = this.width;
        copy.height = this.height;
      }
      return copy;
    },
  });
}

function installElementMembers(c) {
  const define = (name, descriptor) => {
    if (!(name in c)) Object.defineProperty(c, name, { configurable: true, ...descriptor });
  };
  define("nodeType", { value: 1, writable: true });
  // What `Object.prototype.toString` calls it: Two.js takes a canvas as a texture's image only when it is an
  // "[object HTMLCanvasElement]", and drew its sprites black.
  define(Symbol.toStringTag, { value: "HTMLCanvasElement" });
  define("tagName", { value: "CANVAS", writable: true });
  define("nodeName", { value: "CANVAS", writable: true });
  // The `tabindex` attribute, -1 without one (element.js): Babylon.js gives the canvas its own unless it has one.
  define("tabIndex", { get() { return tabIndexOf(this); }, set(value) { setTabIndex(this, value); } });
  // Its attributes as Attr nodes (attributes.js), as any element's.
  define("attributes", { get() { return this._attributeMap || (this._attributeMap = new NamedNodeMap(this)); } });
  define("offsetLeft", { value: 0, writable: true });
  define("offsetTop", { value: 0, writable: true });
  define("offsetParent", { value: null, writable: true });
  define("ownerDocument", { get() { return globalThis.document; } });
  define("parentElement", { get() { return this.parentNode || null; } });
  define("isConnected", {
    get() {
      const root = globalThis.document;
      for (let node = this.parentNode; node; node = node.parentNode) {
        if (node === root || node === root.body || node === root.documentElement) return true;
      }
      return false;
    },
  });
  define("getRootNode", {
    value() {
      let node = this;
      while (node.parentNode) node = node.parentNode;
      return node;
    },
    writable: true,
  });
  define("dataset", { get() { return this._dataset || (this._dataset = datasetOf(this)); } });
  define("className", { value: "", writable: true });
  define("classList", { get() { return this._classList || (this._classList = new ClassList(this)); } });
  define("contains", { value(other) { return other === this; }, writable: true });
  for (const [name, value] of Object.entries({ ...insertAdjacentMembers, ...parentNodeMembers, ...childNodeMembers, ...selectorMembers })) {
    define(name, { value, writable: true });
  }
  for (const [name, descriptor] of Object.entries(treeAccessors)) define(name, descriptor);
  define("hasAttribute", { value(name) { return typeof this.getAttribute === "function" && this.getAttribute(name) != null; }, writable: true });
  reflectAttributes(c);
  // Its layout: the CSS box a browser lays it out in, not its drawing buffer. The runtime's getters answered the buffer's
  // size, which a page that sizes its buffer from its box then multiplies by devicePixelRatio -- a Unity WebGL build
  // does each frame (its canvas's getBoundingClientRect() times the ratio), and on a phone at a ratio of 3 the buffer
  // grew threefold a frame until the runtime refused it. And the box is what pointer positions are mapped through: an
  // engine that draws at a resolution of its own (Pixi's autoDensity: a buffer of the CSS size times the resolution)
  // divides by box / buffer, which the buffer's size made 1. The box is the canvas's `style` size as the composite lays
  // it out (layout.js) when it has one; the screen without one fills the window, as Migo shows it; any other canvas is
  // its intrinsic size, its buffer's in CSS pixels.
  const box = (canvas) => {
    const innerWidth = +globalThis.innerWidth || canvas.width;
    const innerHeight = +globalThis.innerHeight || canvas.height;
    const styled = cascadedValue(canvas, "width") !== "" || cascadedValue(canvas, "height") !== "";
    if (!styled && canvas === theScreen()) return { left: 0, top: 0, width: innerWidth, height: innerHeight };
    return boxOf(canvas, innerWidth, innerHeight);
  };
  const layout = (name, descriptor) => Object.defineProperty(c, name, { configurable: true, ...descriptor });
  layout("clientWidth", { get() { return Math.round(box(this).width); } });
  layout("clientHeight", { get() { return Math.round(box(this).height); } });
  layout("offsetWidth", { get() { return Math.round(box(this).width); } });
  layout("offsetHeight", { get() { return Math.round(box(this).height); } });
  layout("getBoundingClientRect", {
    value() {
      const { left, top, width, height } = box(this);
      return { x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON() { return { ...this }; } };
    },
    writable: true,
  });
  define("focus", { value() { focusElement(this); }, writable: true });
  define("blur", { value() { blurElement(this); }, writable: true });
}
