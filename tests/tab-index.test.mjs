// `tabIndex` reflects the `tabindex` attribute (HTML 6.6.3), on every element and on the runtime's canvas. It was
// undefined on an element and a plain -1 on the canvas that setting did not write to the attribute. Every expected value
// is what Chromium 153 answers for the same page.

import assert from "node:assert/strict";

const hostCanvas = () => ({
  width: 300, height: 150, style: {}, getContext: () => ({}), toDataURL: () => "data:,",
  setAttribute(name, value) { this["_attr_" + String(name).toLowerCase()] = String(value); },
  getAttribute(name) { const v = this["_attr_" + String(name).toLowerCase()]; return v === undefined ? null : v; },
  removeAttribute(name) { delete this["_attr_" + String(name).toLowerCase()]; },
});
globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  getSystemInfoSync: () => ({ platform: "android", system: "Android 14", language: "en", version: "1.0.0", screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  onWindowResize: () => {},
  createImage: () => ({}),
  createCanvas: hostCanvas,
  onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
};
await import("../src/index.js");
const { document } = globalThis;

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log("ok   " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n  " + ((e && e.stack) || e)); }
};
const make = (tag, attributes = {}) => {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
};

test("without the attribute: 0 for the kinds a browser focuses, -1 for any other", () => {
  const defaults = {};
  for (const [label, element] of [["div", make("div")], ["span", make("span")], ["a", make("a")], ["a[href]", make("a", { href: "#" })],
    ["area", make("area")], ["button", make("button")], ["input", make("input")], ["input[hidden]", make("input", { type: "hidden" })],
    ["select", make("select")], ["textarea", make("textarea")], ["iframe", make("iframe")], ["object", make("object")], ["embed", make("embed")],
    ["frame", make("frame")], ["canvas", make("canvas")], ["img", make("img")], ["summary", make("summary")], ["option", make("option")],
    ["button[disabled]", make("button", { disabled: "" })], ["div[contenteditable]", make("div", { contenteditable: "true" })]]) {
    defaults[label] = element.tabIndex;
  }
  assert.deepEqual(defaults, {
    div: -1, span: -1, a: 0, "a[href]": 0, area: 0, button: 0, input: 0, "input[hidden]": 0, select: 0, textarea: 0, iframe: 0,
    object: 0, embed: -1, frame: 0, canvas: -1, img: -1, summary: -1, option: -1, "button[disabled]": 0, "div[contenteditable]": -1,
  });
});

test("a <summary> is focused by default when it is its <details>'s summary, the first", () => {
  const details = document.createElement("details");
  const first = details.appendChild(document.createElement("summary"));
  const second = details.appendChild(document.createElement("summary"));
  assert.deepEqual([first.tabIndex, second.tabIndex], [0, -1]);
});

test("the attribute, by the rules for parsing integers; one that does not parse to a long is the default", () => {
  const read = {};
  for (const text of ["3", "  3", "\t\n7", "+4", "3px", "-0", "-5", "x", "", " ", "99999999999", "2147483647", "2147483648",
    "-2147483648", "-2147483649", "1e2", "0x10", " 5", "++1", "-+1", "007"]) {
    read[text] = [make("div", { tabindex: text }).tabIndex, make("button", { tabindex: text }).tabIndex];
  }
  assert.deepEqual(read, {
    "3": [3, 3], "  3": [3, 3], "\t\n7": [7, 7], "+4": [4, 4], "3px": [3, 3], "-0": [0, 0], "-5": [-5, -5], x: [-1, 0], "": [-1, 0],
    " ": [-1, 0], "99999999999": [-1, 0], "2147483647": [2147483647, 2147483647], "2147483648": [-1, 0],
    "-2147483648": [-2147483648, -2147483648], "-2147483649": [-1, 0], "1e2": [1, 1], "0x10": [0, 0], " 5": [-1, 0],
    "++1": [-1, 0], "-+1": [-1, 0], "007": [7, 7],
  });
  assert.ok(Object.is(make("div", { tabindex: "-0" }).tabIndex, 0), "-0 reads 0");
});

test("setting it writes the attribute, the value converted as a WebIDL long", () => {
  const written = {};
  for (const [label, value] of [["2.7", 2.7], ["-2.7", -2.7], ["'5'", "5"], ["NaN", NaN], ["2**32+3", 2 ** 32 + 3], ["Infinity", Infinity],
    ["null", null], ["true", true], ["2**31", 2 ** 31], ["'abc'", "abc"]]) {
    const element = make("div");
    element.tabIndex = value;
    written[label] = [element.getAttribute("tabindex"), element.tabIndex];
  }
  assert.deepEqual(written, {
    "2.7": ["2", 2], "-2.7": ["-2", -2], "'5'": ["5", 5], NaN: ["0", 0], "2**32+3": ["3", 3], Infinity: ["0", 0], null: ["0", 0],
    true: ["1", 1], "2**31": ["-2147483648", -2147483648], "'abc'": ["0", 0],
  });
  assert.throws(() => { make("div").tabIndex = 10n; }, TypeError);
  assert.throws(() => { make("div").tabIndex = Symbol("x"); }, TypeError);
  const removed = make("div", { tabindex: "4" });
  removed.removeAttribute("tabindex");
  assert.equal(removed.tabIndex, -1, "the default again once the attribute is gone");
});

test("the runtime's canvas: -1, and Babylon.js's `tabIndex = tabIndex !== -1 ? tabIndex : canvasTabIndex` writes the attribute", () => {
  const canvas = document.createElement("canvas");
  assert.equal(canvas.tabIndex, -1);
  canvas.tabIndex = canvas.tabIndex !== -1 ? canvas.tabIndex : 1;
  assert.deepEqual([canvas.getAttribute("tabindex"), canvas.tabIndex, canvas.getAttributeNames()], ["1", 1, ["tabindex"]]);
  canvas.setAttribute("tabindex", "0");
  assert.equal(canvas.tabIndex, 0, "Godot's `tabIndex = 0` and an attribute set from markup read the same");
  assert.ok(document.querySelector("[tabindex]") === null, "not in the document, not found");
  document.body.appendChild(canvas);
  assert.equal(document.querySelector('canvas[tabindex="0"]'), canvas, "a selector reads the attribute");
  document.body.removeChild(canvas);
});

if (failed) { console.log(`${failed} failed`); process.exit(1); }
