// <template> (HTML 4.12.3): markup parsed into it fills its contents, a DocumentFragment, not its children.

import assert from "node:assert/strict";

globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  getSystemInfoSync: () => ({ platform: "android", system: "Android 14", language: "en", version: "1.0.0", screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  onWindowResize: () => {},
  createImage: () => ({}),
  createCanvas: () => ({ width: 0, height: 0, style: {}, getContext: () => ({}), toDataURL: () => "data:," }),
  getFileSystemManager: () => ({ readFileSync: () => "" }),
  onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
};
await import("../src/index.js");
const { document, HTMLTemplateElement, DocumentFragment } = globalThis;

// Kuzushi's fromMarkup: the element the markup describes, out of the template's contents.
const fromMarkup = (markup) => {
  const t = document.createElement("template");
  t.innerHTML = markup.trim();
  const n = t.content.firstElementChild;
  if (n === null) throw Error("fromMarkup: empty markup");
  return n;
};
const menu = fromMarkup(`
  <nav class="menu"><button data-action="start">Start</button><button data-action="extras">Extras</button></nav>
`);
assert.equal(menu.tagName, "NAV");
assert.equal(menu.className, "menu");
assert.equal(menu.querySelectorAll("button").length, 2);
assert.equal(menu.querySelector("[data-action=extras]").children[0].textContent, "Extras");

const t = document.createElement("template");
assert.ok(t instanceof HTMLTemplateElement);
assert.ok(t.content instanceof DocumentFragment);
assert.equal(t.content, t.content, "one contents for the element's life");
t.innerHTML = "<p>a</p>text<b>b</b>";
assert.equal(t.children.length, 0, "the markup is the contents', not the element's children");
assert.deepEqual(t.content.children.map((c) => (c.nodeType === 3 ? `#${c.textContent}` : c.tagName)), ["P", "#text", "B"]);
assert.equal(t.innerHTML, "<p>a</p>text<b>b</b>");
t.innerHTML = "";
assert.equal(t.content.children.length, 0);
assert.equal(t.content.firstElementChild, null);

// A script's appendChild appends to the element itself, as in a browser.
const own = document.createElement("span");
t.appendChild(own);
assert.equal(own.parentNode, t);
assert.equal(t.content.children.length, 0);

// A template inside parsed markup: its markup goes into its contents, and is written back out as its markup.
const div = document.createElement("div");
div.innerHTML = '<template id="row"><li class="item">x</li></template><ul></ul>';
const row = div.children[0];
assert.ok(row instanceof HTMLTemplateElement);
assert.equal(row.children.length, 0);
assert.equal(row.content.firstElementChild.className, "item");
assert.equal(div.innerHTML, '<template id="row"><li class="item">x</li></template><ul></ul>');
// The contents are not in the tree: a query from the document does not find them.
document.body.appendChild(div);
assert.equal(document.querySelector(".item"), null);
// Moved into the document, they are.
div.querySelector("ul").appendChild(row.content.firstElementChild);
assert.equal(document.querySelector(".item").children[0].textContent, "x");
assert.equal(row.content.children.length, 0);

console.log("template-element ok");
