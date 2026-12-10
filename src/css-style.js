// `element.style`: a CSSStyleDeclaration, as a browser's inline style is.
//
// It was a plain object: properties set by name (`style.width = "100%"`, which three.js, Pixi and Phaser do) worked, and
// every method a style has threw. lil-gui -- three.js's examples build their debug panels with it -- sets a custom
// property through `style.setProperty("--width", ...)` while it constructs, so in games_fps the panel's constructor threw
// inside the level loader's callback. Properties stay own, enumerable, camel-cased strings (what getComputedStyle and the
// display compositor read with Object.keys); the methods and the computed members are on the prototype.
//
//   setProperty(name, value, priority)  name in CSS form (`background-color`, `--custom`); an empty value removes it
//   getPropertyValue(name) / removeProperty(name) / getPropertyPriority(name)
//   cssText (read: the declarations; write: replaces them), length, item(i), [Symbol.iterator]
//
// A style says what was set on it; the cascade of the page's style sheets over it is style-sheets.js's.
//
// An element's `style` attribute is its declaration (CSSOM 6.7.1): setting the attribute sets the declarations, a change
// through the declaration is the attribute's value when it is next read, and removing the attribute empties it.
// styleAttribute / setStyleAttribute / removeStyleAttribute are that, for element.js and canvas.js.

import { CSS_PROPERTIES } from "./css-properties.js";

const priorities = new WeakMap();

// The declarations a change was made through (a property set, setProperty, removeProperty, cssText): an element whose
// style has been changed has a style attribute from then on, empty if the change emptied it.
const changed = new WeakSet();
// An element's style attribute as setAttribute last set it: [the text, the declarations' serialization just after].
const attributeTexts = new WeakMap();

const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const kebab = (name) => name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

/// The own property a CSS name is kept under: a custom property as written, any other camel-cased (`float` is `cssFloat`).
export function keyOf(name) {
  const text = String(name).trim();
  if (text.startsWith("--")) return text;
  const lower = text.toLowerCase();
  return lower === "float" ? "cssFloat" : camel(lower);
}

/// The CSS name of an own property.
export function nameOf(key) {
  if (key.startsWith("--")) return key;
  return key === "cssFloat" ? "float" : kebab(key);
}

function declared(style) {
  return Object.keys(style).filter((key) => typeof style[key] === "string" && style[key] !== "");
}

/// `a: b; c: d !important` -> [[name, value, priority]]; semicolons inside parentheses or quotes are not separators.
export function parseDeclarations(text) {
  const out = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  const source = String(text);
  const push = (end) => {
    const part = source.slice(start, end);
    const colon = part.indexOf(":");
    if (colon > 0) {
      let value = part.slice(colon + 1).trim();
      let priority = "";
      const important = /\s*!\s*important\s*$/i.exec(value);
      if (important) { value = value.slice(0, important.index).trim(); priority = "important"; }
      out.push([part.slice(0, colon).trim(), value, priority]);
    }
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; continue; }
    if (c === "\"" || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) { push(i); start = i + 1; }
  }
  push(source.length);
  return out;
}

export class CSSStyleDeclaration {
  setProperty(name, value, priority = "") {
    const key = keyOf(name);
    const text = value === null || value === undefined ? "" : String(value);
    if (text === "") { this.removeProperty(name); return; }
    this[key] = text;
    changed.add(this);
    const map = priorities.get(this);
    if (String(priority).toLowerCase() === "important") {
      (map || priorities.set(this, new Map()).get(this)).set(key, "important");
    } else if (map) {
      map.delete(key);
    }
  }

  getPropertyValue(name) {
    const value = this[keyOf(name)];
    return typeof value === "string" ? value : value == null ? "" : String(value);
  }

  getPropertyPriority(name) {
    const map = priorities.get(this);
    return (map && map.get(keyOf(name))) || "";
  }

  removeProperty(name) {
    const key = keyOf(name);
    const previous = this.getPropertyValue(name);
    if (previous !== "") changed.add(this);
    delete this[key];
    const map = priorities.get(this);
    if (map) map.delete(key);
    return previous;
  }

  get cssText() {
    return declared(this)
      .map((key) => `${nameOf(key)}: ${this[key]}${this.getPropertyPriority(nameOf(key)) ? " !important" : ""};`)
      .join(" ");
  }

  set cssText(text) {
    changed.add(this);
    for (const key of Object.keys(this)) delete this[key];
    priorities.delete(this);
    for (const [name, value, priority] of parseDeclarations(text)) this.setProperty(name, value, priority);
  }

  get length() { return declared(this).length; }

  item(index) {
    const key = declared(this)[index];
    return key === undefined ? "" : nameOf(key);
  }

  *[Symbol.iterator]() {
    for (const key of declared(this)) yield nameOf(key);
  }

  get [Symbol.toStringTag]() { return "CSSStyleDeclaration"; }
}

// Every property a browser's style has is there before it is set, reading "" (CSSOM: CSSStyleProperties' attributes),
// and a library tells what the browser supports by asking for it: GSAP's CSS plugin looks for `"transform" in style`,
// found neither it nor a prefixed name, went on with the name it got back -- null -- and every tween of an element's
// transform threw (Kuzushi's interface). jQuery's vendor-prefix lookup and Modernizr ask the same way. Set, a property
// is an own, enumerable property of the style as before: what cssText, Object.keys and the cascade read. Its CSS name
// (`background-color`, `float`) reads and writes the same declaration, as in a browser.
for (const listed of CSS_PROPERTIES) {
  const key = keyOf(nameOf(listed));
  if (!Object.prototype.hasOwnProperty.call(CSSStyleDeclaration.prototype, key)) {
    Object.defineProperty(CSSStyleDeclaration.prototype, key, {
      get() { return ""; },
      set(value) {
        Object.defineProperty(this, key, { value, writable: true, enumerable: true, configurable: true });
        changed.add(this);
      },
      configurable: true,
    });
  }
  const name = nameOf(key);
  if (name !== key && !Object.prototype.hasOwnProperty.call(CSSStyleDeclaration.prototype, name)) {
    Object.defineProperty(CSSStyleDeclaration.prototype, name, {
      get() { return this.getPropertyValue(name); },
      set(value) { this[key] = value; },
      configurable: true,
    });
  }
}

/// The value of `element`'s style attribute, null when it has none. The text setAttribute gave it while its declarations
/// are still the ones that text made (Chromium keeps `color:red` as written), else their serialization -- `color: red;`
/// once `style.color` was set, and "" once a change emptied them: as Chromium, which writes the attribute back from the
/// declarations when it is read. A property set after the first one on the same name is a plain write the adapter does
/// not see, so it is the serialization that tells whether the text still stands.
export function styleAttribute(element) {
  const style = element.style;
  const css = style instanceof CSSStyleDeclaration ? style.cssText : "";
  const set = attributeTexts.get(element);
  if (set) return set[1] === css ? set[0] : css;
  return css !== "" || (style instanceof CSSStyleDeclaration && changed.has(style)) ? css : null;
}

/// setAttribute("style", text): the declarations `text` parses to, and the text kept as the attribute's value.
export function setStyleAttribute(element, text) {
  const style = element.style;
  if (!(style instanceof CSSStyleDeclaration)) return;
  style.cssText = text;
  attributeTexts.set(element, [String(text), style.cssText]);
}

/// removeAttribute("style"): no declarations and no attribute, until the style is changed again.
export function removeStyleAttribute(element) {
  attributeTexts.delete(element);
  const style = element.style;
  if (!(style instanceof CSSStyleDeclaration)) return;
  style.cssText = "";
  changed.delete(style);
}

/// A CSSStyleDeclaration holding what `existing` (a plain style object, or nothing) holds.
export function styleDeclaration(existing) {
  if (existing instanceof CSSStyleDeclaration) return existing;
  const style = new CSSStyleDeclaration();
  if (existing && typeof existing === "object") {
    for (const key of Object.keys(existing)) style[key] = existing[key];
  }
  return style;
}
