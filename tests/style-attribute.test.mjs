// An element's `style` attribute is its declaration (CSSOM 6.7.1): setAttribute("style") sets the declarations, a change
// through `style` is the attribute's value when it is next read, and removeAttribute("style") empties them. The attribute
// used to be only what setAttribute had last been given -- getAttribute("style") was null after `style.color = "red"`,
// outerHTML left it out, `[style]` matched nothing -- and removing it kept the declarations. Every expected value is
// what Chromium 153 answers for the same page.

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

for (const tag of ["div", "canvas"]) {
  const make = () => document.createElement(tag);

  test(`${tag}: a change through style is the attribute, and stays one when the change empties it`, () => {
    const element = make();
    assert.equal(element.getAttribute("style"), null);
    assert.equal(element.hasAttribute("style"), false);
    element.style.color = "red";
    assert.equal(element.getAttribute("style"), "color: red;");
    element.style.color = "";
    assert.equal(element.getAttribute("style"), "");
    assert.equal(element.hasAttribute("style"), true);
  });

  test(`${tag}: setAttribute's text stands while the declarations are the ones it made`, () => {
    let element = make();
    element.setAttribute("style", "color:red");
    assert.equal(element.getAttribute("style"), "color:red");
    element.style.width = "1px";
    assert.equal(element.getAttribute("style"), "color: red; width: 1px;");
    element = make();
    element.setAttribute("style", "color:red");
    element.style.color = "red";
    assert.equal(element.getAttribute("style"), "color:red", "set to what it was: unchanged");
    element = make();
    element.setAttribute("style", "bogus");
    assert.deepEqual([element.getAttribute("style"), element.style.cssText], ["bogus", ""]);
  });

  test(`${tag}: removeAttribute empties the declarations`, () => {
    const element = make();
    element.setAttribute("style", "color:red");
    element.removeAttribute("style");
    assert.deepEqual([element.style.color, element.style.cssText, element.getAttribute("style")], ["", "", null]);
    element.style.width = "2px";
    assert.equal(element.getAttribute("style"), "width: 2px;", "and a change after makes it again");
  });

  test(`${tag}: assignment, cssText, setProperty -- custom and important -- serialize as Chromium does`, () => {
    let element = make();
    element.style = "width:1px";
    assert.equal(element.getAttribute("style"), "width: 1px;");
    element = make();
    element.style.setProperty("--x", "1");
    assert.equal(element.getAttribute("style"), "--x: 1;");
    element = make();
    element.style.setProperty("color", "red", "important");
    assert.equal(element.getAttribute("style"), "color: red !important;");
    element = make();
    element.style.cssText = "color: red; width: 2px";
    assert.deepEqual([element.getAttribute("style"), element.attributes.length, element.attributes[0].value],
      ["color: red; width: 2px;", 1, "color: red; width: 2px;"]);
  });

  test(`${tag}: a style made through style is listed after the attributes set before it`, () => {
    let element = make();
    element.id = "x";
    element.style.color = "red";
    element.setAttribute("data-a", "1");
    assert.deepEqual(element.getAttributeNames(), ["id", "data-a", "style"]);
    element = make();
    element.setAttribute("data-a", "1");
    element.style.color = "red";
    element.setAttribute("data-b", "2");
    assert.deepEqual(element.getAttributeNames(), ["data-a", "data-b", "style"]);
  });
}

test("markup writes it, and a selector reads it", () => {
  const parent = document.createElement("div");
  const element = parent.appendChild(document.createElement("div"));
  element.id = "x";
  element.style.color = "red";
  element.setAttribute("data-a", "1");
  assert.equal(parent.innerHTML, '<div id="x" data-a="1" style="color: red;"></div>');
  const canvas = parent.appendChild(document.createElement("canvas"));
  canvas.style.width = "10px";
  canvas.setAttribute("data-b", "2");
  assert.equal(parent.innerHTML, '<div id="x" data-a="1" style="color: red;"></div><canvas data-b="2" style="width: 10px;"></canvas>',
    "the canvas's attributes too");
  const styled = document.createElement("div");
  styled.style.color = "red";
  document.body.appendChild(styled);
  assert.deepEqual([document.querySelectorAll("[style]").length, styled.matches('[style*="red"]')], [1, true]);
  document.body.removeChild(styled);
});

test("a copy (cloneNode) carries it", () => {
  const element = document.createElement("div");
  element.style.color = "red";
  assert.equal(element.cloneNode().getAttribute("style"), "color: red;");
  assert.equal(element.cloneNode().style.color, "red");
});

test("the runtime's canvas and image have attributes, as Attr nodes, that leave when removed", () => {
  for (const element of [document.createElement("canvas"), document.createElement("img")]) {
    element.setAttribute("data-a", "1");
    element.tabIndex = 2;
    const names = [...element.attributes].map((attr) => `${attr.name}=${attr.value}`);
    assert.deepEqual(names, ["data-a=1", "tabindex=2"], element.tagName);
    const attr = element.attributes[0];
    assert.equal(attr.ownerElement, element);
    element.removeAttribute("data-a");
    assert.deepEqual([attr.ownerElement, attr.value, element.attributes.length], [null, "1", 1], element.tagName);
  }
});

if (failed) { console.log(`${failed} failed`); process.exit(1); }
