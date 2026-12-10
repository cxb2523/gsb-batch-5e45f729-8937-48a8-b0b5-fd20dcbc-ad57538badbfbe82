// The document's lookups see its root element (DOM 4.2.6: <html> is one of the document's descendants). style-loader --
// in Phaser 4's dev build, for Spector.js's panel -- inserts its <style> elements into `document.querySelector("html")`;
// the lookup walked only what is under <html>, found nothing, and the build threw "Couldn't find a style target" before
// it defined Phaser.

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
const { document } = globalThis;
const root = document.documentElement;

// style-loader's insert, as webpack bundles it: a memoised querySelector, then appendChild.
const memo = {};
const insert = (target, style) => {
  if (memo[target] === undefined) memo[target] = document.querySelector(target);
  if (!memo[target]) throw new Error("Couldn't find a style target. This probably means that the value for the 'insert' parameter is invalid.");
  memo[target].appendChild(style);
};
const style = document.createElement("style");
insert("html", style);
assert.equal(style.parentNode, root);

assert.equal(document.querySelector("html"), root);
assert.equal(document.querySelector(":root"), root);
assert.deepEqual(document.querySelectorAll("html, body"), [root, document.body], "in document order");
assert.equal(document.querySelector("html > body"), document.body);
assert.equal(document.getElementsByTagName("html")[0], root);
assert.equal(document.getElementsByTagName("*")[0], root, "the root first");
root.className = "theme-dark";
assert.equal(document.getElementsByClassName("theme-dark")[0], root);
root.id = "page";
assert.equal(document.getElementById("page"), root);
root.setAttribute("name", "top");
assert.equal(document.getElementsByName("top")[0], root);
// An element's own lookups still see only what is under it.
assert.equal(root.querySelector("html"), null);
assert.equal(document.body.querySelector("body"), null);

console.log("document-root-queries tests: all passed");
