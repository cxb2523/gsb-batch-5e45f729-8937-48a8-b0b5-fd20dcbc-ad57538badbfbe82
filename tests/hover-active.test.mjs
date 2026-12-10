// `:hover` and `:active` (pointer-state.js): the element a pointer designates and the one it is activating, with their
// ancestors, kept as Chromium keeps them -- each expectation below is what Chromium 153 answers to the same input, the
// mouse through Playwright and a touch screen through CDP's Input.dispatchTouchEvent. They were a SyntaxError.
//
//   mouse  hovered from its first event at a point (pointerover sees it); active from before its pointerdown until
//          before its pointerup, on the element the press began on even when it is dragged elsewhere.
//   touch  nothing while a finger is down; a tap leaves its element hovered until a tap lands elsewhere; a touch that
//          moved or was cancelled at its touchstart is no tap.
//
// The adapter's hit test knows the canvases the screen composites, and <body> elsewhere; Chromium's knows every box,
// so where Chromium hovers <html> outside a small <body> the adapter hovers <body>.

import assert from "node:assert/strict";

let touchStart, touchMove, touchEnd, mouseDown, mouseMove, mouseUp;
function fakeCanvas() {
  const listeners = new Map();
  return {
    width: 0, height: 0, style: {}, getContext: () => ({}),
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const list = listeners.get(type) || []; const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); },
    dispatchEvent(ev) { for (const fn of [...(listeners.get(ev.type) || [])]) fn.call(this, ev); return !ev.defaultPrevented; },
  };
}
globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 400, windowHeight: 800, screenWidth: 400, screenHeight: 800, pixelRatio: 1 }),
  getSystemInfoSync: () => ({ platform: "android", system: "x", language: "en", version: "1", screenWidth: 400, screenHeight: 800, pixelRatio: 1 }),
  onWindowResize: () => {},
  createImage: () => ({}), createCanvas: fakeCanvas,
  onTouchStart: (cb) => { touchStart = cb; }, onTouchMove: (cb) => { touchMove = cb; },
  onTouchEnd: (cb) => { touchEnd = cb; }, onTouchCancel: () => {},
  onMouseDown: (cb) => { mouseDown = cb; }, onMouseMove: (cb) => { mouseMove = cb; },
  onMouseUp: (cb) => { mouseUp = cb; }, onWheel: () => {},
};

await import("../src/index.js");
const { document } = globalThis;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const touch = (x, y) => ({ identifier: 3, clientX: x, clientY: y });
const start = (x, y) => touchStart({ touches: [touch(x, y)], changedTouches: [touch(x, y)], timeStamp: 1 });
const move = (x, y) => touchMove({ touches: [touch(x, y)], changedTouches: [touch(x, y)], timeStamp: 2 });
const end = (x, y) => touchEnd({ touches: [], changedTouches: [touch(x, y)], timeStamp: 3 });

// A page canvas the screen composites: 200 x 200 at (100, 300) in the window; <body> elsewhere.
document._mainCanvasRouted = true;
const page = document.createElement("canvas");
page.width = 200;
page.height = 200;
page.style.position = "absolute";
page.style.left = "100px";
page.style.top = "300px";
document.body.appendChild(page);

// The probe's notation: the canvas's :hover, :active, <body>'s, then how many elements each selects.
const state = () => [page.matches(":hover") ? "H" : "-", page.matches(":active") ? "A" : "-",
  document.body.matches(":hover") ? "h" : "-", document.body.matches(":active") ? "a" : "-",
  document.querySelectorAll(":hover").length, document.querySelectorAll(":active").length].join("");
const log = [];
for (const type of ["pointerover", "pointerdown", "touchstart", "pointerup", "touchend", "pointermove"]) {
  page.addEventListener(type, () => log.push(`${type}:${state()}`));
}
const take = () => log.splice(0);

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log("ok -", name); } catch (error) { failures++; console.error("FAIL -", name, "\n   ", error.message); }
}

await check("the runtime's canvas answers selectors as an element: matches, closest, querySelector", async () => {
  assert.equal(page.closest("body"), document.body, "a delegated listener's `ev.target.closest(...)`");
  assert.equal(page.closest("canvas"), page);
  assert.equal(page.matches("body > canvas"), true);
  assert.equal(page.querySelector("*"), null, "it holds no elements");
  assert.equal(page.querySelectorAll("*").length, 0);
});

await check("nothing is hovered or active before a pointer has been anywhere", async () => {
  assert.equal(state(), "----00");
  assert.equal(document.querySelector(":hover"), null);
});

await check("a touch: nothing while the finger is down; its tap leaves the canvas and its ancestors hovered", async () => {
  start(150, 350);
  await flush();
  assert.equal(state(), "----00", "held");
  end(150, 350);
  await flush();
  assert.deepEqual(take(), ["pointerover:----00", "pointerdown:----00", "touchstart:----00", "pointerup:----00", "touchend:----00"]);
  assert.equal(state(), "H-h-30", "after: the canvas, <body> and <html>");
  assert.deepEqual([...document.querySelectorAll(":hover")].map((e) => e.tagName), ["HTML", "BODY", "CANVAS"]);
});

await check("a tap elsewhere moves the hover there", async () => {
  start(50, 100);
  end(50, 100);
  await flush();
  assert.equal(state(), "--h-20");
});

await check("a touch that moved, or whose touchstart was cancelled, is no tap", async () => {
  start(150, 350);
  move(190, 350);
  end(190, 350);
  await flush();
  assert.equal(state(), "--h-20", "moved past the slop");
  const cancel = (ev) => ev.preventDefault();
  page.addEventListener("touchstart", cancel);
  start(150, 350);
  end(150, 350);
  await flush();
  page.removeEventListener("touchstart", cancel);
  assert.equal(state(), "--h-20", "cancelled");
  start(150, 350);
  move(160, 355);
  end(160, 355);
  await flush();
  assert.equal(state(), "H-h-30", "within the slop it is a tap");
  take();
});

await check("the mouse: hovered from its first event there, active from its pointerdown to its pointerup", async () => {
  mouseMove({ x: 50, y: 100, button: 0, timeStamp: 10 });
  mouseMove({ x: 150, y: 350, button: 0, timeStamp: 11 });
  assert.equal(state(), "H-h-30", "moved in");
  mouseDown({ x: 150, y: 350, button: 0, timeStamp: 12 });
  assert.equal(state(), "HAha33", "down");
  mouseUp({ x: 150, y: 350, button: 0, timeStamp: 13 });
  assert.equal(state(), "H-h-30", "up");
  // (Chromium also fires pointerover at the canvas as the mouse crosses onto it from <body>; the adapter's mouse has one
  // pointerover, its first, and no boundary events between elements yet.)
  assert.deepEqual(take().filter((e) => !e.startsWith("pointermove")), ["pointerdown:HAha33", "pointerup:H-h-30"]);
  await new Promise((resolve) => setTimeout(resolve, 150));
});

await check("a press keeps its element active while the mouse is dragged onto another", async () => {
  mouseMove({ x: 50, y: 100, button: 0, timeStamp: 20 });
  assert.equal(state(), "--h-20", "moved out");
  mouseDown({ x: 50, y: 100, button: 0, timeStamp: 21 });
  assert.equal(state(), "--ha22", "down outside: <body> active");
  mouseMove({ x: 150, y: 350, button: 0, timeStamp: 22 });
  assert.equal(state(), "H-ha32", "dragged in: the hover moves, the active element stays");
  mouseUp({ x: 150, y: 350, button: 0, timeStamp: 23 });
  assert.equal(state(), "H-h-30", "up");
  take();
  await new Promise((resolve) => setTimeout(resolve, 150));
});

await check("a style sheet's :hover and :active rules apply while they hold", async () => {
  const sheet = document.createElement("style");
  sheet.textContent = "canvas:hover { opacity: 0.5 } body:active canvas { margin-left: 7px }";
  document.head.appendChild(sheet);
  const opacity = () => globalThis.getComputedStyle(page).getPropertyValue("opacity");
  assert.equal(opacity(), "0.5", "hovered");
  mouseMove({ x: 50, y: 100, button: 0, timeStamp: 30 });
  assert.equal(opacity(), "1", "not hovered");
  mouseDown({ x: 50, y: 100, button: 0, timeStamp: 31 });
  const margin = () => globalThis.getComputedStyle(page).getPropertyValue("margin-left");
  assert.equal(margin(), "7px", "<body> active");
  mouseUp({ x: 50, y: 100, button: 0, timeStamp: 32 });
  assert.equal(margin(), "0px");
  document.head.removeChild(sheet);
});

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
