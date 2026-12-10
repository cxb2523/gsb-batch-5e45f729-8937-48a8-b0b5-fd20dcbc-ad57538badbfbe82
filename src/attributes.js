// `element.attributes` (a NamedNodeMap of Attr nodes), `getAttributeNode`, `setAttributeNode`, `removeAttributeNode`,
// and `document.createAttribute` (DOM 4.9.1-4.9.2).
//
// Libraries walk an element's attributes rather than ask for one by name: Ace, the editor Spector.js bundles -- and
// Phaser 4's dev build bundles Spector.js -- reads each <script>'s `attributes.length` for its data-ace-* options while
// it loads, and with no `attributes` it threw "Cannot read properties of undefined (reading 'length')", so the build
// never defined `Phaser` and no example ran.
//
// The attributes are what getAttribute answers for: an element's set attributes, and its `id` and `class` when they
// were set as properties (as a browser reflects them). An Attr is one per element and name, so `attributes[0] ===
// attributes[0]`, and reads and writes its element's attribute while it is attached; the map is live.

import DOMException from "./dom-exception.js";

const INDEX = /^(?:0|[1-9]\d*)$/;

/// An element's attribute names, in the order the map lists them; `style` last when only a change through the element's
/// style made it (Chromium writes that attribute when it is read, after the ones set before).
export function attributeNames(element) {
  const names = element._attrs ? [...element._attrs.keys()] : [];
  for (const reflected of ["class", "id"]) {
    if (!names.includes(reflected) && element.getAttribute(reflected) !== null) names.unshift(reflected);
  }
  if (!names.includes("style") && typeof element.getAttribute === "function" && element.getAttribute("style") !== null) {
    names.push("style");
  }
  return names;
}

/// The names an element answers getAttributeNames with: the runtime's canvas and image keep theirs themselves.
export function namesOf(element) {
  return typeof element.getAttributeNames === "function" ? element.getAttributeNames() : attributeNames(element);
}

export class Attr {
  constructor(name, element = null, value = "") {
    this._name = String(name);
    this._element = element;
    this._value = String(value);
  }

  get name() { return this._name; }
  get localName() { return this._name; }
  get nodeName() { return this._name; }
  get namespaceURI() { return null; }
  get prefix() { return null; }
  get ownerElement() { return this._element; }
  get specified() { return true; }
  get nodeType() { return 2; }

  get value() {
    if (!this._element) return this._value;
    const value = this._element.getAttribute(this._name);
    return value === null || value === undefined ? "" : String(value);
  }

  set value(value) {
    if (this._element) this._element.setAttribute(this._name, value);
    else this._value = String(value);
  }

  get nodeValue() { return this.value; }
  set nodeValue(value) { this.value = value; }
  get textContent() { return this.value; }
  set textContent(value) { this.value = value; }
  get [Symbol.toStringTag]() { return "Attr"; }
}

/// The Attr of an element's attribute `name`, made once; null when it has no such attribute.
export function attributeNode(element, name) {
  const key = String(name).toLowerCase();
  if (element.getAttribute(key) === null) return null;
  const nodes = element._attrNodes || (element._attrNodes = new Map());
  let node = nodes.get(key);
  if (!node) {
    node = new Attr(key, element);
    nodes.set(key, node);
  }
  return node;
}

/// Attach `attr` to `element` (setAttributeNode): its value becomes the element's attribute, and the Attr it replaced
/// is returned, detached, holding the value it had.
export function setAttributeNode(element, attr, method = "setAttributeNode") {
  if (!(attr instanceof Attr)) {
    throw new TypeError(`Failed to execute '${method}' on 'Element': parameter 1 is not of type 'Attr'.`);
  }
  if (attr._element && attr._element !== element) {
    throw new DOMException(`Failed to execute '${method}' on 'Element': The node provided is an attribute node that is already an attribute of another Element; attribute nodes must be explicitly cloned.`, "InUseAttributeError");
  }
  const key = attr.name.toLowerCase();
  const old = attributeNode(element, key);
  if (old === attr) return attr;
  const value = attr.value;
  if (old) detach(element, old);
  attr._element = element;
  (element._attrNodes || (element._attrNodes = new Map())).set(key, attr);
  element.setAttribute(key, value);
  return old;
}

function detach(element, attr) {
  attr._value = attr.value;
  attr._element = null;
  if (element._attrNodes) element._attrNodes.delete(attr.name.toLowerCase());
}

/// The Attr of attribute `name` leaves its element, holding `value` (removeAttribute calls this before it removes it).
export function forgetAttributeNode(element, name, value) {
  const node = element._attrNodes && element._attrNodes.get(String(name).toLowerCase());
  if (!node) return;
  node._value = value === null || value === undefined ? "" : String(value);
  node._element = null;
  element._attrNodes.delete(node.name.toLowerCase());
}

/// Remove `attr` from `element` (removeAttributeNode): it is returned detached, holding its value.
export function removeAttributeNode(element, attr, method = "removeAttributeNode") {
  if (!(attr instanceof Attr) || attr._element !== element) {
    throw new DOMException(`Failed to execute '${method}' on 'Element': The node provided is owned by another element.`, "NotFoundError");
  }
  const key = attr.name.toLowerCase();
  detach(element, attr);
  element.removeAttribute(key);
  return attr;
}

/// An element's attributes as a NamedNodeMap: live, read by index, by name, and iterated.
export class NamedNodeMap {
  constructor(element) {
    this._element = element;
    return new Proxy(this, {
      get(target, key) {
        if (typeof key === "string" && INDEX.test(key)) return target.item(Number(key)) ?? undefined;
        return Reflect.get(target, key, target);
      },
      has(target, key) {
        if (typeof key === "string" && INDEX.test(key)) return Number(key) < target.length;
        return Reflect.has(target, key);
      },
    });
  }

  get length() { return namesOf(this._element).length; }

  item(index) {
    const name = namesOf(this._element)[index >>> 0];
    return name === undefined ? null : attributeNode(this._element, name);
  }

  getNamedItem(name) { return attributeNode(this._element, name); }
  getNamedItemNS(namespace, name) { return namespace === null || namespace === undefined || namespace === "" ? attributeNode(this._element, name) : null; }
  setNamedItem(attr) { return setAttributeNode(this._element, attr, "setNamedItem"); }
  setNamedItemNS(attr) { return setAttributeNode(this._element, attr, "setNamedItemNS"); }

  removeNamedItem(name) {
    const attr = attributeNode(this._element, name);
    if (!attr) {
      throw new DOMException(`Failed to execute 'removeNamedItem' on 'NamedNodeMap': No item with name '${name}' was found.`, "NotFoundError");
    }
    return removeAttributeNode(this._element, attr, "removeNamedItem");
  }

  *[Symbol.iterator]() {
    for (const name of namesOf(this._element)) yield attributeNode(this._element, name);
  }

  get [Symbol.toStringTag]() { return "NamedNodeMap"; }
}
