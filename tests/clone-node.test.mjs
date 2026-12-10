// Node.cloneNode and Document.importNode (DOM 4.4, 4.5) and Node.textContent: a copy in no tree, an element with its
// attributes and its kind's cloning steps, and with `deep` its descendants; an element's text is its Text descendants'.

import assert from "node:assert/strict";

let scriptRuns = 0;
// The runtime's canvas keeps width and height as its size, recording that the page sized it, and any other attribute as a
// string of its own.
const hostCanvas = () => ({
  _w: 1170, _h: 2532, _sizedByContent: false, style: {}, getContext: () => ({}), toDataURL: () => "data:,",
  get width() { return this._w; }, set width(v) { this._w = v; this._sizedByContent = true; },
  get height() { return this._h; }, set height(v) { this._h = v; this._sizedByContent = true; },
  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    if (key === "width") this.width = Number(value);
    else if (key === "height") this.height = Number(value);
    else this["_attr_" + key] = String(value);
  },
  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === "width") return this.width;
    if (key === "height") return this.height;
    const v = this["_attr_" + key];
    return v === undefined ? null : v;
  },
  removeAttribute(name) { delete this["_attr_" + String(name).toLowerCase()]; },
});
globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  getSystemInfoSync: () => ({ platform: "android", system: "Android 14", language: "en", version: "1.0.0", screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  onWindowResize: () => {},
  createImage: () => ({}),
  createCanvas: hostCanvas,
  getFileSystemManager: () => ({ readFileSync: () => "globalThis.__cloneScriptRuns = (globalThis.__cloneScriptRuns || 0) + 1;" }),
  onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
};
await import("../src/index.js");
const { document, DocumentFragment, MutationObserver, HTMLInputElement } = globalThis;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const shape = (node) => (node.nodeType === 3 ? `#${node.data}` : node.nodeType === 8 ? `<!${node.data}>`
  : `${node.tagName}[${node.getAttributeNames().map((n) => `${n}=${node.getAttribute(n)}`).join(",")}](${node.children.map(shape).join(" ")})`);

// --- textContent ---------------------------------------------------------------------------------------------------
const div = document.createElement("div");
div.innerHTML = "<p>a<b>b</b></p>c<!--not text--><span></span>";
assert.equal(div.textContent, "abc", "the Text descendants in tree order; a comment says nothing");
assert.equal(div.children[0].textContent, "ab");
const frag = document.createDocumentFragment();
frag.appendChild(document.createTextNode("x"));
frag.appendChild(document.createElement("i")).textContent = "y";
assert.equal(frag.textContent, "xy");
assert.equal(document.textContent, null, "a document's is null");
document.textContent = "ignored";
assert.ok(document.body && document.documentElement.children.length > 0, "setting a document's does nothing");

const records = [];
const observer = new MutationObserver((list) => records.push(...list));
observer.observe(div, { childList: true });
const before = [...div.children];
div.textContent = "score: 10";
assert.equal(div.children.length, 1);
assert.equal(div.children[0].nodeType, 3);
assert.equal(div.children[0].data, "score: 10");
assert.equal(div.children[0].parentNode, div);
assert.ok(before.every((n) => n.parentNode === null), "the old children are out of the tree");
assert.equal(div.innerHTML, "score: 10");
await tick();
assert.equal(records.length, 1, "one childList record, as 'replace all' queues");
assert.equal(records[0].removedNodes.length, before.length);
assert.equal(records[0].addedNodes.length, 1);
observer.disconnect();
for (const empty of ["", null, undefined]) {
  div.textContent = "x";
  div.textContent = empty;
  assert.equal(div.children.length, 0, `${String(empty)} leaves no children`);
  assert.equal(div.textContent, "");
}
div.textContent = 5;
assert.equal(div.textContent, "5");
const t = document.createTextNode("t");
t.textContent = undefined;
assert.equal(t.data, "", "a text node's textContent is a DOMString? too");
t.textContent = null;
assert.equal(t.data, "");
const style = document.createElement("style");
style.textContent = ".a { color: red }";
assert.equal(style.textContent, ".a { color: red }");
assert.equal(style.children.length, 1);
assert.equal(style.innerHTML, ".a { color: red }");

// --- cloneNode: elements -------------------------------------------------------------------------------------------
const card = document.createElement("section");
card.id = "card";
card.className = "card big";
card.setAttribute("data-kind", "ace");
card.style.color = "red";
card.innerHTML = '<h2 class="title">Ace<!--c--></h2><ul><li>one</li><li>two</li></ul>';
document.body.appendChild(card);

const shallow = card.cloneNode();
assert.notEqual(shallow, card);
assert.equal(shallow.tagName, "SECTION");
assert.equal(shallow.id, "card");
assert.equal(shallow.className, "card big");
assert.ok(shallow.classList.contains("big"));
assert.equal(shallow.getAttribute("data-kind"), "ace");
assert.equal(shallow.dataset.kind, "ace");
assert.equal(shallow.style.color, "red", "the inline style a page wrote through `style` is its style attribute");
assert.equal(shallow.children.length, 0, "not deep: no children");
assert.equal(shallow.parentNode, null, "a copy is in no tree");
assert.equal(card.cloneNode(false).children.length, 0);

const deep = card.cloneNode(true);
assert.equal(shape(deep), shape(card));
assert.equal(deep.parentNode, null);
assert.equal(deep.textContent, "Aceonetwo");
const originals = [];
const copies = [];
const walk = (node, into) => { into.push(node); for (const c of node.children) walk(c, into); };
walk(card, originals);
walk(deep, copies);
assert.equal(copies.length, originals.length);
copies.forEach((c, i) => {
  assert.notEqual(c, originals[i], "every node is a new one");
  if (i > 0) assert.equal(copies.indexOf(c.parentNode) >= 0, true, "a copy's parent is a copy");
});
deep.querySelector("li").textContent = "changed";
assert.equal(card.querySelector("li").textContent, "one", "the copy shares nothing with the original");
deep.className = "other";
assert.equal(card.className, "card big");
// A deep copy put in the document is found there, as the original is.
document.body.appendChild(deep);
assert.equal(document.querySelectorAll(".title").length, 2);

// SVG keeps its namespace and its case.
const SVG = "http://www.w3.org/2000/svg";
const svg = document.createElementNS(SVG, "svg");
const path = svg.appendChild(document.createElementNS(SVG, "textPath"));
path.setAttribute("href", "#p");
const svgCopy = svg.cloneNode(true);
assert.equal(svgCopy.namespaceURI, SVG);
assert.equal(svgCopy.children[0].tagName, "textPath");
assert.equal(svgCopy.children[0].namespaceURI, SVG);
assert.equal(svgCopy.children[0].getAttribute("href"), "#p");
assert.equal(svgCopy.children[0].constructor, path.constructor);

// --- cloning steps -------------------------------------------------------------------------------------------------
const input = document.createElement("input");
input.setAttribute("type", "checkbox");
input.setAttribute("value", "v");
input.checked = true;
const inputCopy = input.cloneNode();
assert.ok(inputCopy instanceof HTMLInputElement);
assert.equal(inputCopy.type, "checkbox");
assert.equal(inputCopy.checked, true, "checkedness is copied");
assert.equal(inputCopy.defaultChecked, false);
const text = document.createElement("input");
text.setAttribute("value", "default");
text.value = "typed";
assert.equal(text.cloneNode().value, "typed", "the value a script gave is copied");
assert.equal(document.createElement("input").cloneNode().value, "");
const area = document.createElement("textarea");
area.value = "notes";
assert.equal(area.cloneNode().value, "notes");

// A script that ran: its copy has already started, and does not run again.
const script = document.createElement("script");
script.src = "boot.js";
script.setAttribute("src", "boot.js");
document.body.appendChild(script);
await tick();
assert.equal(globalThis.__cloneScriptRuns, 1);
document.body.appendChild(script.cloneNode());
await tick();
assert.equal(globalThis.__cloneScriptRuns, 1, "an already-started script's copy has already started");
// One that never ran runs when its copy is put in the document; a copy that is in no tree runs nothing.
const idle = document.createElement("script");
idle.setAttribute("src", "boot.js");
const idleCopy = idle.cloneNode();
await tick();
assert.equal(globalThis.__cloneScriptRuns, 1);
document.body.appendChild(idleCopy);
await tick();
assert.equal(globalThis.__cloneScriptRuns, 2);

// --- templates -----------------------------------------------------------------------------------------------------
const tpl = document.createElement("template");
tpl.innerHTML = '<li class="row"><span class="name">name</span><b>0</b></li>';
const stamped = tpl.content.cloneNode(true);
assert.ok(stamped instanceof DocumentFragment);
assert.equal(stamped.firstElementChild.className, "row");
assert.equal(stamped.textContent, "name0");
assert.notEqual(stamped.firstElementChild, tpl.content.firstElementChild);
const list = document.createElement("ul");
list.appendChild(stamped);
list.appendChild(tpl.content.cloneNode(true));
assert.equal(list.children.length, 2);
assert.equal(stamped.children.length, 0, "a fragment inserted is left empty");
assert.equal(tpl.content.children.length, 1, "the template's contents are untouched");
list.children[1].querySelector(".name").textContent = "second";
assert.equal(list.textContent, "name0second0");
assert.equal(tpl.content.textContent, "name0");
assert.equal(tpl.content.cloneNode().children.length, 0);
// The template element itself: a deep copy copies its contents, a shallow one does not.
const tplDeep = tpl.cloneNode(true);
assert.equal(tplDeep.content.firstElementChild.className, "row");
assert.notEqual(tplDeep.content.firstElementChild, tpl.content.firstElementChild);
assert.equal(tpl.cloneNode().content.children.length, 0);
// importNode: the other way of stamping one out.
const imported = document.importNode(tpl.content, true);
assert.equal(imported.firstElementChild.querySelector("b").textContent, "0");
assert.equal(document.importNode(tpl.content).children.length, 0);
assert.throws(() => document.importNode(document), { name: "NotSupportedError" });
assert.throws(() => document.cloneNode(), { name: "NotSupportedError" });

// --- the runtime's images and canvases -----------------------------------------------------------------------------
const img = document.createElement("img");
img.src = "hero.png";
img.id = "hero";
img.setAttribute("data-frame", "3");
const imgCopy = img.cloneNode();
assert.notEqual(imgCopy, img);
assert.equal(imgCopy.src, "hero.png");
assert.equal(imgCopy.id, "hero");
assert.equal(imgCopy.getAttribute("data-frame"), "3");
// The screen the page never sized has the surface's size, which no attribute says: its copy is 300 x 150.
const screenCopy = globalThis.canvas.cloneNode();
assert.notEqual(screenCopy, globalThis.canvas);
assert.equal(screenCopy.width, 300);
assert.equal(screenCopy.height, 150);
assert.equal(screenCopy.id, "GameCanvas");
// In a subtree: the first canvas made once the document is ready is the screen (document.js), sized by the page here.
const holder = document.createElement("div");
holder.appendChild(img);
const screen = holder.appendChild(document.createElement("canvas"));
assert.equal(screen, globalThis.canvas);
screen.width = 640;
screen.height = 360;
screen.setAttribute("class", "layer");
screen.setAttribute("data-z", "2");
assert.deepEqual(screen.getAttributeNames(), ["id", "class", "data-z"]);
const holderCopy = holder.cloneNode(true);
assert.equal(holderCopy.children.length, 2);
assert.notEqual(holderCopy.children[0], img);
assert.equal(holderCopy.children[0].getAttribute("data-frame"), "3");
assert.equal(holderCopy.children[0].parentNode, holderCopy);
const canvasCopy = holderCopy.children[1];
assert.notEqual(canvasCopy, screen);
assert.equal(canvasCopy.parentNode, holderCopy);
assert.equal(canvasCopy.width, 640, "a sized canvas's width and height are attributes");
assert.equal(canvasCopy.height, 360);
assert.equal(canvasCopy.className, "layer");
assert.equal(canvasCopy.getAttribute("data-z"), "2");
// Any other canvas: its size is its attributes'.
const buffer = document.createElement("canvas");
assert.notEqual(buffer, globalThis.canvas);
buffer.width = 200;
const bufferCopy = buffer.cloneNode();
assert.equal(bufferCopy.width, 200);
assert.equal(bufferCopy.height, 150);
assert.deepEqual(bufferCopy.getAttributeNames(), []);

console.log("clone-node ok");
