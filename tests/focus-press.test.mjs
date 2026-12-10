// What can be focused, and where a press moves focus (focus.js): each expectation below is what Chromium 153 answers to
// the same page and input, the mouse through Playwright and a touch screen through CDP's Input.dispatchTouchEvent.
//
//   focus()  focuses an element in the document that is rendered, not a disabled control, and has a tabindex that
//            parses or is of a kind focused by default; anything else keeps focus where it is.
//   mouse    a mousedown no listener cancelled moves focus to the nearest focusable element it landed in, or away to
//            <body>; a focus() inside its mousedown or pointerdown listener is undone by it, inside mouseup or click it
//            is not. A cancelled pointerdown stops the mousedown, and with it the move.
//   touch    a tap moves focus as that mousedown does, once it lifts: a focus() inside touchend or pointerup is undone.
//            A touch that moved beyond the slop, or whose touchstart or pointerdown was cancelled, moves nothing.
//
// Before, focus() focused anything, and a press moved focus nowhere: tapping the game kept the field a page was typing
// into focused, with its keyboard up.

import assert from "node:assert/strict";

let touchStart, touchMove, touchEnd, mouseDown, mouseUp;
function fakeCanvas() {
  const listeners = new Map();
  return {
    width: 0, height: 0, style: {}, getContext: () => ({}),
    // The runtime's canvas keeps its attributes as strings (engine 03_canvas.js).
    setAttribute(name, value) { this["_attr_" + String(name).toLowerCase()] = String(value); },
    getAttribute(name) { const v = this["_attr_" + String(name).toLowerCase()]; return v === undefined ? null : v; },
    removeAttribute(name) { delete this["_attr_" + String(name).toLowerCase()]; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const list = listeners.get(type) || []; const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); },
    dispatchEvent(ev) { for (const fn of [...(listeners.get(ev.type) || [])]) fn.call(this, ev); return !ev.defaultPrevented; },
  };
}
const keyboard = [];
globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 400, windowHeight: 800, screenWidth: 400, screenHeight: 800, pixelRatio: 1 }),
  getSystemInfoSync: () => ({ platform: "android", system: "x", language: "en", version: "1", screenWidth: 400, screenHeight: 800, pixelRatio: 1 }),
  onWindowResize: () => {},
  createImage: () => ({}), createCanvas: fakeCanvas,
  onTouchStart: (cb) => { touchStart = cb; }, onTouchMove: (cb) => { touchMove = cb; },
  onTouchEnd: (cb) => { touchEnd = cb; }, onTouchCancel: () => {},
  onMouseDown: (cb) => { mouseDown = cb; }, onMouseMove: () => {},
  onMouseUp: (cb) => { mouseUp = cb; }, onWheel: () => {},
  showKeyboard: () => keyboard.push("show"), hideKeyboard: () => keyboard.push("hide"), updateKeyboard: () => {},
  onKeyboardInput: () => {}, offKeyboardInput: () => {}, onKeyboardConfirm: () => {}, offKeyboardConfirm: () => {},
  onKeyboardComplete: () => {}, offKeyboardComplete: () => {},
};

await import("../src/index.js");
const { document } = globalThis;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
// A mouse press waits for the touch a host may report with it before it goes out as a mouse.
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
const touch = (x, y) => ({ identifier: 5, clientX: x, clientY: y });
const tap = async (x, y, to) => {
  touchStart({ touches: [touch(x, y)], changedTouches: [touch(x, y)], timeStamp: 1 });
  if (to) touchMove({ touches: [touch(...to)], changedTouches: [touch(...to)], timeStamp: 2 });
  const [ex, ey] = to || [x, y];
  touchEnd({ touches: [], changedTouches: [touch(ex, ey)], timeStamp: 3 });
  await flush();
};
const click = async (x, y) => {
  mouseDown({ x, y, button: 0, timeStamp: 10 });
  mouseUp({ x, y, button: 0, timeStamp: 11 });
  await settle();
};

// A page canvas the screen composites, 200 x 200 at (100, 300); <body> elsewhere; and a text field.
document._mainCanvasRouted = true;
const page = document.createElement("canvas");
page.width = 200;
page.height = 200;
page.style.position = "absolute";
page.style.left = "100px";
page.style.top = "300px";
document.body.appendChild(page);
const field = document.createElement("input");
document.body.appendChild(field);

const active = () => {
  const element = document.activeElement;
  return element === document.body ? "body" : element === field ? "field" : element === page ? "canvas" : element && element.tagName;
};
// Each case starts with the field focused, as a page that was being typed into is, and its own listeners gone.
const fresh = [];
const listen = (target, type, fn, options) => {
  target.addEventListener(type, fn, options);
  fresh.push(() => target.removeEventListener(type, fn, options));
};
const begin = () => {
  for (const undo of fresh.splice(0)) undo();
  page.removeAttribute("tabindex");
  field.focus();
  assert.equal(active(), "field");
};

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log("ok -", name); } catch (error) { failures++; console.error("FAIL -", name, "\n   ", error.message); }
}

await check("focus() focuses what HTML calls focusable, and nothing else", async () => {
  const make = (tag, attributes = {}, style = "") => {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    if (style) element.setAttribute("style", style);
    return element;
  };
  const tries = (element, attach = true) => {
    document.activeElement.blur();
    if (attach && !element.parentNode) document.body.appendChild(element);
    element.focus();
    const focused = document.activeElement === element;
    element.blur();
    if (attach && element.parentNode === document.body) element.remove();
    return focused;
  };
  const details = make("details");
  const summary = details.appendChild(make("summary"));
  document.body.appendChild(details);
  const hidden = make("div", {}, "display:none");
  const insideHidden = hidden.appendChild(make("div", { tabindex: "0" }));
  document.body.appendChild(hidden);
  const veiled = make("div", {}, "visibility:hidden");
  const shownInsideVeiled = veiled.appendChild(make("div", { tabindex: "0" }, "visibility:visible"));
  document.body.appendChild(veiled);
  const answers = {
    "div": tries(make("div")),
    "div[tabindex=-1]": tries(make("div", { tabindex: "-1" })),
    "div[tabindex=x]": tries(make("div", { tabindex: "x" })),
    "canvas": tries(make("canvas")),
    "canvas[tabindex=0]": tries(make("canvas", { tabindex: "0" })),
    "a": tries(make("a")),
    "a[href]": tries(make("a", { href: "#" })),
    "button": tries(make("button")),
    "button[disabled]": tries(make("button", { disabled: "" })),
    "button[disabled][tabindex=0]": tries(make("button", { disabled: "", tabindex: "0" })),
    "input": tries(make("input")),
    "input[type=hidden]": tries(make("input", { type: "hidden" })),
    "input[disabled]": tries(make("input", { disabled: "" })),
    "textarea": tries(make("textarea")),
    "select": tries(make("select")),
    "iframe": tries(make("iframe")),
    "details' summary": tries(summary),
    "div[contenteditable]": tries(make("div", { contenteditable: "true" })),
    "disconnected div[tabindex]": tries(make("div", { tabindex: "0" }), false),
    "display:none div[tabindex]": tries(make("div", { tabindex: "0" }, "display:none")),
    "visibility:hidden div[tabindex]": tries(make("div", { tabindex: "0" }, "visibility:hidden")),
    "div[tabindex] in a display:none parent": tries(insideHidden),
    "visibility:visible inside visibility:hidden": tries(shownInsideVeiled),
    "img[tabindex]": tries(make("img", { tabindex: "0" })),
  };
  assert.deepEqual(answers, {
    "div": false, "div[tabindex=-1]": true, "div[tabindex=x]": false, "canvas": false, "canvas[tabindex=0]": true,
    "a": false, "a[href]": true, "button": true, "button[disabled]": false, "button[disabled][tabindex=0]": false,
    "input": true, "input[type=hidden]": false, "input[disabled]": false, "textarea": true, "select": true,
    "iframe": true, "details' summary": true, "div[contenteditable]": true, "disconnected div[tabindex]": false,
    "display:none div[tabindex]": false, "visibility:hidden div[tabindex]": false,
    "div[tabindex] in a display:none parent": false, "visibility:visible inside visibility:hidden": true,
    "img[tabindex]": true,
  });
  for (const element of [details, hidden, veiled]) element.remove();
});

await check("focus() on what cannot be focused keeps focus where it is", async () => {
  begin();
  page.focus();
  document.createElement("div").focus();
  assert.equal(active(), "field");
});

await check("mouse: a press on a canvas without a tabindex blurs the field to <body>", async () => {
  begin();
  const heard = [];
  for (const type of ["blur", "focusout"]) listen(field, type, (ev) => heard.push(`${type}>${ev.relatedTarget ? "?" : "null"}`));
  keyboard.length = 0;
  await click(150, 350);
  assert.equal(active(), "body");
  assert.deepEqual(heard, ["blur>null", "focusout>null"]);
  assert.deepEqual(keyboard, ["hide"], "the field's keyboard goes with its focus");
});

await check("mouse: a press on a canvas with a tabindex focuses it", async () => {
  begin();
  page.tabIndex = -1;
  const heard = [];
  listen(field, "blur", (ev) => heard.push(`blur>${ev.relatedTarget === page ? "canvas" : "?"}`));
  listen(page, "focus", (ev) => heard.push(`focus<${ev.relatedTarget === field ? "field" : "?"}`));
  await click(150, 350);
  assert.equal(active(), "canvas");
  assert.deepEqual(heard, ["blur>canvas", "focus<field"]);
});

await check("mouse: a cancelled mousedown, or a cancelled pointerdown, keeps focus where it is", async () => {
  begin();
  listen(page, "mousedown", (ev) => ev.preventDefault());
  await click(150, 350);
  assert.equal(active(), "field", "mousedown cancelled");
  begin();
  listen(page, "pointerdown", (ev) => ev.preventDefault());
  await click(150, 350);
  assert.equal(active(), "field", "pointerdown cancelled");
});

await check("mouse: a focus() made after the pointerdown -- in pointerup, in the next frame -- stands, though the adapter's mousedown goes out later", async () => {
  begin();
  document.activeElement.blur();
  // The press waits for the touch a host may report with it: its mousedown goes out after the timer below.
  mouseDown({ x: 150, y: 350, button: 0, timeStamp: 40 });
  setTimeout(() => field.focus(), 16);
  await settle();
  mouseUp({ x: 150, y: 350, button: 0, timeStamp: 41 });
  await settle();
  assert.equal(active(), "field");
});

await check("mouse: a focus() inside mousedown or pointerdown is undone by the press; inside mouseup or click it holds", async () => {
  const focusIn = async (type, cancel = false) => {
    begin();
    document.activeElement.blur();
    listen(page, type, (ev) => { if (cancel) ev.preventDefault(); field.focus(); });
    await click(150, 350);
    return active();
  };
  assert.deepEqual({
    mousedown: await focusIn("mousedown"),
    "mousedown + preventDefault": await focusIn("mousedown", true),
    pointerdown: await focusIn("pointerdown"),
    pointerup: await focusIn("pointerup"),
    mouseup: await focusIn("mouseup"),
    click: await focusIn("click"),
  }, {
    mousedown: "body", "mousedown + preventDefault": "field", pointerdown: "body", pointerup: "field",
    mouseup: "field", click: "field",
  });
});

await check("mouse: a press outside every canvas lands on <body>, and blurs the field", async () => {
  begin();
  await click(20, 20);
  assert.equal(active(), "body");
});

await check("touch: a tap on a canvas without a tabindex blurs the field; with one it focuses the canvas", async () => {
  begin();
  await tap(150, 350);
  assert.equal(active(), "body");
  begin();
  page.tabIndex = 0;
  await tap(150, 350);
  assert.equal(active(), "canvas");
});

await check("touch: a cancelled touchstart or pointerdown, or a touch that moved, keeps focus", async () => {
  begin();
  listen(page, "touchstart", (ev) => ev.preventDefault());
  await tap(150, 350);
  assert.equal(active(), "field", "touchstart cancelled");
  begin();
  listen(page, "pointerdown", (ev) => ev.preventDefault());
  await tap(150, 350);
  assert.equal(active(), "field", "pointerdown cancelled");
  assert.equal(page.matches(":hover"), true, "the tap still hovers the canvas");
  begin();
  await tap(150, 350, [190, 350]);
  assert.equal(active(), "field", "moved 40 px");
  begin();
  await tap(150, 350, [160, 350]);
  assert.equal(active(), "body", "moved 10 px is still a tap");
});

await check("touch: a focus() inside touchstart, touchend or pointerup is undone by the tap", async () => {
  const focusIn = async (type) => {
    begin();
    document.activeElement.blur();
    listen(page, type, () => field.focus());
    await tap(150, 350);
    return active();
  };
  assert.deepEqual({
    touchstart: await focusIn("touchstart"),
    touchend: await focusIn("touchend"),
    pointerup: await focusIn("pointerup"),
  }, { touchstart: "body", touchend: "body", pointerup: "body" });
});

await check("a press focuses the nearest focusable element the canvas is in", async () => {
  begin();
  const holder = document.createElement("div");
  holder.setAttribute("tabindex", "0");
  document.body.appendChild(holder);
  holder.appendChild(page);
  await click(150, 350);
  assert.equal(document.activeElement, holder);
  begin();
  await tap(150, 350);
  assert.equal(document.activeElement, holder);
  document.body.appendChild(page);
  holder.remove();
});

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("focus-press tests: all passed");
