// `element.attributes` and attribute nodes (src/attributes.js). Ace, the editor Spector.js bundles -- and Phaser 4's
// dev build bundles Spector.js -- walks each <script>'s attributes for its data-ace-* options while it loads; with no
// `attributes` it threw, the build never defined `Phaser`, and no example ran.

import assert from "node:assert/strict";

globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  getSystemInfoSync: () => ({ platform: "android", system: "Android 14", language: "en", version: "1.0.0", screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  onWindowResize: () => {},
  createImage: () => ({}),
  createCanvas: () => ({ width: 0, height: 0, style: {}, getContext: () => ({}), toDataURL: () => "data:," }),
  onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
};
await import("../src/index.js");
const { document, Attr, NamedNodeMap } = globalThis;

let failed = 0;
const test = (name, fn) => {
  try { fn(); console.log("ok   " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n  " + ((e && e.stack) || e)); }
};

test("Ace's walk: each script's attributes, by index, with their names and values", () => {
  const script = document.createElement("script");
  script.setAttribute("data-ace-base", "lib/ace");
  script.setAttribute("data-ace-mode-path", "modes");
  document.head.appendChild(script);
  const options = {};
  const scripts = document.getElementsByTagName("script");
  for (let d = 0; d < scripts.length; d++) {
    const f = scripts[d].attributes;
    for (let g = 0, v = f.length; g < v; g++) {
      const a = f[g];
      if (a.name.indexOf("data-ace-") === 0) options[a.name.replace(/^data-ace-/, "").replace(/-(.)/g, (_, c) => c.toUpperCase())] = a.value;
    }
  }
  assert.deepEqual(options, { base: "lib/ace", modePath: "modes" });
  document.head.removeChild(script);
});

test("the map is live, one Attr per name, and lists id and class set as properties", () => {
  const el = document.createElement("div");
  const map = el.attributes;
  assert.ok(map instanceof NamedNodeMap);
  assert.equal(map, el.attributes);
  assert.equal(map.length, 0);
  assert.equal(el.hasAttributes(), false);
  el.id = "hero";
  el.className = "big";
  el.setAttribute("title", "T");
  assert.equal(map.length, 3);
  assert.deepEqual([...map].map((a) => [a.name, a.value]), [["id", "hero"], ["class", "big"], ["title", "T"]]);
  assert.deepEqual(el.getAttributeNames(), ["id", "class", "title"]);
  assert.equal(map[2], map.item(2));
  assert.equal(map.getNamedItem("TITLE"), map[2]);
  assert.equal(el.getAttributeNode("title"), map[2]);
  assert.equal(map[3], undefined);
  assert.equal(map.item(3), null);
  assert.equal(3 in map, false);
  assert.equal(2 in map, true);
  const title = map.getNamedItem("title");
  assert.ok(title instanceof Attr);
  assert.equal(title.ownerElement, el);
  assert.equal(title.nodeType, 2);
  title.value = "U";
  assert.equal(el.getAttribute("title"), "U", "an attached Attr writes its element's attribute");
  el.setAttribute("title", "V");
  assert.equal(title.value, "V", "and reads it");
});

test("removing an attribute detaches its Attr, which keeps its value", () => {
  const el = document.createElement("div");
  el.setAttribute("data-x", "1");
  const node = el.attributes.getNamedItem("data-x");
  el.removeAttribute("data-x");
  assert.equal(node.ownerElement, null);
  assert.equal(node.value, "1");
  assert.equal(el.attributes.length, 0);
  el.setAttribute("data-x", "2");
  assert.notEqual(el.getAttributeNode("data-x"), node, "a new attribute is a new Attr");
  const removed = el.attributes.removeNamedItem("data-x");
  assert.equal(removed.value, "2");
  assert.equal(el.hasAttribute("data-x"), false);
  assert.throws(() => el.attributes.removeNamedItem("data-x"), (e) => e.name === "NotFoundError");
});

test("createAttribute, setAttributeNode and removeAttributeNode", () => {
  const el = document.createElement("div");
  const attr = document.createAttribute("Data-Y");
  assert.equal(attr.name, "data-y");
  assert.equal(attr.ownerElement, null);
  attr.value = "a";
  assert.equal(el.setAttributeNode(attr), null);
  assert.equal(el.getAttribute("data-y"), "a");
  assert.equal(el.getAttributeNode("data-y"), attr);
  const other = document.createElement("div");
  assert.throws(() => other.setAttributeNode(attr), (e) => e.name === "InUseAttributeError");
  const replacement = document.createAttribute("data-y");
  replacement.value = "b";
  assert.equal(el.setAttributeNode(replacement), attr, "the Attr it replaced");
  assert.equal(attr.ownerElement, null);
  assert.equal(attr.value, "a");
  assert.equal(el.getAttribute("data-y"), "b");
  assert.equal(el.removeAttributeNode(replacement), replacement);
  assert.equal(el.hasAttribute("data-y"), false);
  assert.throws(() => el.removeAttributeNode(replacement), (e) => e.name === "NotFoundError");
  assert.throws(() => el.setAttributeNode({ name: "x", value: "y" }), TypeError);
});

if (failed) {
  console.log(`element-attributes tests: ${failed} failed`);
  process.exit(1);
}
console.log("element-attributes tests: all passed");
