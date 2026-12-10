// A style has every property a browser's has before it is set, reading "" -- how libraries feature-detect -- while what
// is set stays own and enumerable (cssText, Object.keys, the cascade). And Web Animations' getAnimations(): none run here.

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
const { document } = globalThis;
const div = document.createElement("div");
const style = div.style;

// GSAP's _checkPropPrefix: the unprefixed name, if the style has it.
const checkPropPrefix = (property, element) => {
  const s = element.style;
  if (property in s) return property;
  const upper = property.charAt(0).toUpperCase() + property.substr(1);
  for (const prefix of ["O", "Moz", "ms", "Ms", "Webkit"]) if (prefix + upper in s) return prefix + upper;
  return null;
};
for (const p of ["transform", "transformOrigin", "perspective", "filter", "opacity", "backfaceVisibility", "willChange"]) {
  assert.equal(checkPropPrefix(p, div), p, p);
}
assert.equal("notAProperty" in style, false);
assert.equal("MozTransform" in style, false, "no vendor prefixes");

// Unset: "", not undefined, by either name; not own, not enumerable, not declared.
assert.equal(style.transform, "");
assert.equal(style["background-color"], "");
assert.equal(style.cssFloat, "");
assert.deepEqual(Object.keys(style), []);
assert.equal(style.length, 0);
assert.equal(style.cssText, "");
const forIn = [];
for (const k in style) forIn.push(k);
assert.ok(!forIn.includes("transform"), "the properties are not enumerable");

// Set: an own enumerable property with the value written, as before; read back by either name.
style.transform = "translate(10px, 0px)";
assert.ok(Object.prototype.hasOwnProperty.call(style, "transform"));
assert.deepEqual(Object.keys(style), ["transform"]);
assert.equal(style.cssText, "transform: translate(10px, 0px);");
style["background-color"] = "red";
assert.equal(style.backgroundColor, "red");
assert.equal(style.getPropertyValue("background-color"), "red");
style.float = "left";
assert.equal(style.cssFloat, "left");
assert.equal(style.float, "left");
style.zIndex = 3;
assert.equal(style.zIndex, 3, "a value is kept as it was written");
assert.equal(style.getPropertyValue("z-index"), "3");
// Removed: back to "".
style.removeProperty("transform");
assert.equal(style.transform, "");
assert.ok(!Object.keys(style).includes("transform"));
style.cssText = "opacity: 0.5";
assert.equal(style.opacity, "0.5");
assert.equal(style.backgroundColor, "");
// Each element has its own declaration.
assert.equal(document.createElement("span").style.opacity, "");

// getComputedStyle still reads what was set.
div.style.cssText = "transform: scale(2)";
assert.equal(getComputedStyle(div).transform, "scale(2)");

// Web Animations: nothing runs, on an element, its subtree or the document.
assert.deepEqual(div.getAnimations(), []);
assert.deepEqual(div.getAnimations({ subtree: true }), []);
assert.deepEqual(document.getAnimations(), []);

console.log("css-properties ok");
