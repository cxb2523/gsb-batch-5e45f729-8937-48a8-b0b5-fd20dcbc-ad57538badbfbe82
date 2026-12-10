// Selectors as a browser answers them (src/query.js). selector-cases.mjs asks, through the DOM's own interfaces, what a
// page asks -- Kontra's `parent.querySelectorAll(":scope > [data-kontra]")`, which every Kontra Scene and Button makes
// and which threw while the adapter took no pseudo-class but `:root`; the sibling combinators; the tree-structural,
// logical and form-state pseudo-classes; attribute selectors with strings, escapes and flags; pseudo-elements; and what
// a browser rejects. CHROMIUM is what Chromium 153.0.8010.12 (Playwright's headless shell) answered for each, the page an empty
// `<!doctype html>`; the adapter must answer the same.
import assert from "node:assert/strict";

globalThis.migo = {
  getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  getSystemInfoSync: () => ({ platform: "android", system: "Android 14", language: "en", version: "1.0.0", screenWidth: 390, screenHeight: 844, pixelRatio: 3 }),
  onWindowResize: () => {},
  createImage: () => ({}),
  // As the runtime's canvas keeps attributes: width and height size it, any other is a string of its own.
  createCanvas: () => ({
    width: 300, height: 150, toDataURL: () => "data:,", getContext() { return {}; },
    setAttribute(name, value) {
      const key = String(name).toLowerCase();
      if (key === "width" || key === "height") this[key] = parseInt(value, 10);
      else this["_attr_" + key] = String(value);
    },
    getAttribute(name) {
      const key = String(name).toLowerCase();
      if (key === "width" || key === "height") return this[key];
      const value = this["_attr_" + key];
      return value === undefined ? null : value;
    },
    removeAttribute(name) { delete this["_attr_" + String(name).toLowerCase()]; },
  }),
  onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onTouchCancel: () => {},
};
await import("../src/index.js");
const { selectorCases } = await import("./selector-cases.mjs");
const { document } = globalThis;

const CHROMIUM = {
  "kontra: the order beside the canvas": "cv k1 k2 k3 other",
  ":scope > from the host": "k1 k2 k3",
  "[data-kontra] from the host (any depth)": "k1 k-deep k2 k3",
  ":scope alone from an element": "",
  ":scope from the document": "html",
  ":scope > from the document": "head body",
  ":scope > body from the document": 1,
  "matches :scope": true,
  "closest :scope": "k-deep",
  "closest :scope > section": "null",
  "closest div:has(> :scope)": "host",
  "outside the scope counts": "k1 k-deep k2 k3",
  "li + li": "i2 i3 i4 i5 i6 i7",
  ".a + .b": "i2",
  ".b ~ .a": "i3 i5 i7",
  "#i3 ~ *": "i4 i5 i6 i7 p-in-list",
  "#i6 + li": "i7",
  "li+li+li": "i3 i4 i5 i6 i7",
  ".a ~ .a ~ .a": "i5 i7",
  "ul > li:first-child": "i1",
  "li:last-child": "",
  ":last-child": "p-in-list",
  "li:last-of-type": "i7",
  "p:only-of-type": "p-in-list",
  "li:only-child": "",
  "li:first-of-type": "i1",
  ":nth-child(odd)": "i1 i3 i5 i7",
  ":nth-child(even)": "i2 i4 i6 p-in-list",
  ":nth-child(3)": "i3",
  ":nth-child(3n)": "i3 i6",
  ":nth-child(3n+1)": "i1 i4 i7",
  ":nth-child(-n+3)": "i1 i2 i3",
  ":nth-child(n+6)": "i6 i7 p-in-list",
  ":nth-child( 2n - 1 )": "i1 i3 i5 i7",
  ":nth-child(2N+0)": "i2 i4 i6 p-in-list",
  ":nth-child(0n+2)": "i2",
  ":nth-child(-2n+5)": "i1 i3 i5",
  ":nth-last-child(2)": "i7",
  ":nth-last-child(-n+2)": "i7 p-in-list",
  ":nth-of-type(2)": "i2",
  ":nth-last-of-type(1)": "i7 p-in-list",
  ":nth-child(2 of .a)": "i3",
  ":nth-child(odd of li.a)": "i1 i5",
  ":nth-last-child(1 of .a, .b)": "i7",
  ":not(.a)": "i2 i4 i6 p-in-list",
  "li:not(.a, .b)": "i4 i6",
  "li:not(.a):not(.b)": "i4 i6",
  ":not(ul > li)": "p-in-list",
  "li:is(.b, .c)": "i2 i5 i6",
  ":is(.b, :hover-ish, .c)": "i2 i5 i6",
  ":where(.c, #i1)": "i1 i6",
  ":is() empty": "",
  "li:matches": "i3 i5 i7",
  "ul:has(> .c)": "list",
  "ul:has(.zzz)": "",
  "li:has(+ .c)": "i5",
  "li:has(~ p)": "i1 i2 i3 i4 i5 i6 i7",
  "div:has(section section)": "host",
  ":has(> canvas + span)": "host",
  "li:not(:has(*))": 7,
  "i5 matches .b:nth-child(5)": true,
  "i5 closest ul:has(p)": "list",
  ":empty": "empty comment emptytext",
  ":checked": "cb cb2 radio o2",
  ":disabled": "fs in-legend2 in-fs fs-inner btn-inner btn-off og o1 o3",
  ":enabled": "in-legend cb cb2 cb3 radio text btn ta sel o2",
  "input:not(:disabled)": "in-legend cb cb2 cb3 radio text",
  "[type=radio]": "radio",
  "[id=CB i]": "cb",
  "[id=CB]": "",
  ":link": "a-href area-href",
  ":any-link": "a-href area-href",
  ":visited": "",
  ":defined": "a-href a-none area-href",
  "[title=\"a]b\"]": "t1",
  "[title='x\"y']": "t2",
  "[title=\"x\\\"y\"]": "t2",
  "[lang|=en]": "t1 t2",
  "[lang|=en i]": "t1 t2",
  "[lang=en]": "t2",
  "[data-x~=\"2\"]": "t1",
  "[data-x^=\"\"]": "",
  "[data-x=\"\"]": "t3",
  "[ data-x ]": "t1 t3",
  "#\\31 23": "123",
  "#a\\.b": "a.b",
  "I (type case)": "t1 t2 123 a.b t3",
  "i/* c */#t1": "t1",
  "i /* c */ #t1": "t1",
  "[title/**/=/**/'a]b']": "t1",
  "[lang|=en (unclosed)": "t1 t2",
  "[title='a]b (unclosed)": "t1",
  "i:not(#t1 (unclosed)": "t2 123 a.b t3",
  "#\\31 23 at the end": "123",
  "fragment :scope > *": "",
  "fragment :scope": "",
  "fragment p:first-child": "f1 f2",
  "fragment div > b": "f2",
  "detached :first-child": true,
  "detached :root": false,
  "html :first-child": true,
  "html :only-child": true,
  "html :scope": true,
  "body :scope": true,
  "html + anything": 0,
  "::before": 0,
  ":after": 0,
  "::-webkit-scrollbar": 0,
  "matches ::before": false,
  "::before:hover": "threw SyntaxError",
  "rejects \"\"": "threw SyntaxError",
  "rejects \" \"": "threw SyntaxError",
  "rejects \"a >\"": "threw SyntaxError",
  "rejects \"> a\"": "threw SyntaxError",
  "rejects \"a,\"": "threw SyntaxError",
  "rejects \",a\"": "threw SyntaxError",
  "rejects \"a + \"": "threw SyntaxError",
  "rejects \":not()\"": "threw SyntaxError",
  "rejects \":nth-child()\"": "threw SyntaxError",
  "rejects \":nth-child(- n)\"": "threw SyntaxError",
  "rejects \":nth-child(2 n)\"": "threw SyntaxError",
  "rejects \":nth-of-type(2 of .a)\"": "threw SyntaxError",
  "rejects \":has()\"": "threw SyntaxError",
  "rejects \":has(:has(a))\"": "threw SyntaxError",
  "rejects \":has(::before)\"": "threw SyntaxError",
  "rejects \":not(::before)\"": "threw SyntaxError",
  "rejects \"p::before span\"": "threw SyntaxError",
  "rejects \"p::before.a\"": "threw SyntaxError",
  "rejects \"::nope\"": "threw SyntaxError",
  "rejects \":nope\"": "threw SyntaxError",
  "rejects \"[a=1]\"": "threw SyntaxError",
  "rejects \"[a=b c]\"": "threw SyntaxError",
  "rejects \"[a=b x]\"": "threw SyntaxError",
  "rejects \"#1\"": "threw SyntaxError",
  "rejects \"..a\"": "threw SyntaxError",
  "rejects \"a)\"": "threw SyntaxError",
  "rejects \"[a\"": 0,
  "rejects \":first-child()\"": "threw SyntaxError",
  "rejects \":not\"": "threw SyntaxError",
  "rejects \"div:is\"": "threw SyntaxError",
  "rejects \"a!b\"": "threw SyntaxError",
  "rejects \"div/**/span\"": "threw SyntaxError",
  "rejects \"::before:hover\"": "threw SyntaxError",
  "rejects \"p:after:hover\"": "threw SyntaxError"
};

const got = selectorCases(document);
const differ = Object.keys(CHROMIUM).filter((label) => got[label] !== CHROMIUM[label]);
assert.deepEqual(differ.map((label) => `${label}: ${got[label]} (Chromium: ${CHROMIUM[label]})`), [], "answers that are not Chromium's");
assert.equal(Object.keys(got).length, Object.keys(CHROMIUM).length, "every case has Chromium's answer");

// The `s` flag (Selectors 4, 6.3): the value compared case-sensitively, though `type` is compared without case on an
// HTML element. Chromium does not take the flag yet (a SyntaxError there); the specification defines it.
const form = document.getElementById("form");
assert.equal(form.querySelectorAll("[type=radio s]").length, 0, "RADIO is not radio, compared with case");
assert.equal(form.querySelectorAll("[type=RADIO s]").length, 1);
assert.equal(form.querySelectorAll("[type=radio]").length, 1, "type is compared without case on an HTML element");

// What needs state the adapter does not hold -- an element's language, a form's validity, the keyboard's focus ring --
// says so, whether alone or inside a list that forgives what is invalid (what it would select is not nothing, so it is
// not dropped). The pointer's hover and press it holds (hover-active.test.mjs).
for (const selector of [":where(.a, :focus-visible)", ":is(:invalid, .a)", "p:lang(en)", "input:invalid", ":dir(ltr)"]) {
  assert.throws(() => document.querySelectorAll(selector),
    (e) => e.name === "SyntaxError" && /is not a selector this adapter supports/.test(e.message), selector);
}
assert.throws(() => document.querySelector("[svg|href]"), (e) => e.name === "SyntaxError" && /namespaced attributes/.test(e.message));
assert.throws(() => document.querySelector("svg|rect"), (e) => e.name === "SyntaxError" && /namespace prefixes/.test(e.message));

// Focus (focus.js moves it): `:focus` is the focused element, `:focus-within` it and its ancestors; with nothing focused
// (document.activeElement is <body>), neither matches anything.
const text = document.getElementById("text");
assert.equal(document.querySelectorAll(":focus").length, 0, "nothing is focused yet");
assert.equal(document.body.matches(":focus"), false, "the body stands for no focus");
text.focus();
assert.equal(document.querySelector(":focus"), text);
assert.deepEqual(Array.from(document.querySelectorAll(":focus-within"), (el) => el.id || el.tagName.toLowerCase()), ["html", "body", "root", "form", "text"]);
assert.equal(form.matches(":has(:focus)"), true);
assert.equal(document.getElementById("cb").matches(":focus"), false);

// Specificity (Selectors 4, section 17): `:is()`, `:not()` and `:has()` count as their most specific argument,
// `:where()` as nothing, `:nth-child(An+B of S)` as a pseudo-class and S. The cascade weighs by it.
const { parse, specificityOf } = await import("../src/query.js");
const specificity = (selector) => specificityOf(parse(selector)[0]);
assert.equal(specificity("li:is(#a, .b)"), 1e6 + 1);
assert.equal(specificity("li:where(#a, .b)"), 1);
assert.equal(specificity(":not(.a, #b.c)"), 1e6 + 1e3);
assert.equal(specificity(":has(> img.x)"), 1e3 + 1);
assert.equal(specificity(":nth-child(2n of .a.b)"), 3e3);
assert.equal(specificity("a + b ~ c > d"), 4);
assert.equal(specificity("p::before"), 2);
assert.equal(specificity("*"), 0);

// A style sheet's rule that selects by a sibling, a descendant or state applies as they change, though nothing the
// adapter keeps a cascade by (the tree, an attribute, the element's and its ancestors' ids and classes) did: a checkbox
// checked by its property, a sibling's class set as a property, a child's.
const style = document.createElement("style");
style.textContent = "input:checked + span.mark { visibility: hidden } .on ~ b.mark { visibility: collapse } " +
  "li.mark:has(> i.x) { visibility: hidden } :focus + em.mark { visibility: hidden }";
document.head.appendChild(style);
const box = document.createElement("div");
document.body.appendChild(box);
const check = document.createElement("input");
check.setAttribute("type", "checkbox");
const span = document.createElement("span"); span.className = "mark";
const bold = document.createElement("b"); bold.className = "mark";
const item = document.createElement("li"); item.className = "mark";
const child = document.createElement("i");
item.appendChild(child);
const field = document.createElement("input");
const em = document.createElement("em"); em.className = "mark";
for (const node of [check, span, bold, item, field, em]) box.appendChild(node);
assert.equal(getComputedStyle(span).visibility, "visible");
assert.equal(getComputedStyle(bold).visibility, "visible");
assert.equal(getComputedStyle(item).visibility, "visible");
assert.equal(getComputedStyle(em).visibility, "visible");
check.checked = true;
assert.equal(getComputedStyle(span).visibility, "hidden", "checked by its property");
check.className = "on";
assert.equal(getComputedStyle(bold).visibility, "collapse", "a sibling's class, as a property");
child.className = "x";
assert.equal(getComputedStyle(item).visibility, "hidden", "a child's class, as a property");
field.focus();
assert.equal(getComputedStyle(em).visibility, "hidden", "the focus moved");
check.checked = false;
assert.equal(getComputedStyle(span).visibility, "visible", "unchecked again");

console.log("selectors tests: all passed");
