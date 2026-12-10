// What a page asks of selectors, through the DOM's own interfaces only, so the same cases run in a browser:
// selectors.test.mjs holds the answers Chromium gave for each and asks the adapter the same. Each case is a label and
// what the lookup found, as the found elements' ids joined by spaces, a boolean, or the exception's name.
export function selectorCases(document) {
  const out = {};
  const ids = (list) => Array.from(list, (el) => el.id || el.tagName.toLowerCase()).join(" ");
  const ask = (label, fn) => {
    try {
      const value = fn();
      out[label] = value === null ? "null" : typeof value === "object" ? ids(value.length === undefined ? [value] : value) : value;
    } catch (e) {
      out[label] = "threw " + e.name;
    }
  };
  const make = (tag, attrs, parent, text) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    if (text !== undefined) el.appendChild(document.createTextNode(text));
    if (parent) parent.appendChild(el);
    return el;
  };

  const root = make("div", { id: "root" }, document.body);
  // Kontra's addToDom: each element it adds goes after the last it added beside the canvas (or after the canvas).
  const host = make("div", { id: "host" }, root);
  const canvas = make("canvas", { id: "cv" }, host);
  make("span", { id: "other" }, host);
  for (const id of ["k1", "k2", "k3"]) {
    const node = document.createElement("section");
    node.id = id;
    node.setAttribute("data-kontra", "");
    const container = canvas.parentNode;
    const target = [...container.querySelectorAll(":scope > [data-kontra]")].pop() || canvas;
    target.after(node);
  }
  make("section", { id: "k-deep", "data-kontra": "" }, document.getElementById("k1"));
  ask("kontra: the order beside the canvas", () => host.children);
  ask(":scope > from the host", () => host.querySelectorAll(":scope > [data-kontra]"));
  ask("[data-kontra] from the host (any depth)", () => host.querySelectorAll("[data-kontra]"));
  ask(":scope alone from an element", () => host.querySelectorAll(":scope"));
  ask(":scope from the document", () => document.querySelectorAll(":scope"));
  ask(":scope > from the document", () => document.querySelectorAll(":scope > *"));
  ask(":scope > body from the document", () => document.querySelectorAll(":scope > body").length);
  ask("matches :scope", () => host.matches(":scope"));
  ask("closest :scope", () => document.getElementById("k-deep").closest(":scope"));
  ask("closest :scope > section", () => document.getElementById("k-deep").closest(":scope > section"));
  ask("closest div:has(> :scope)", () => document.getElementById("k1").closest("div:has(> :scope)"));
  ask("outside the scope counts", () => host.querySelectorAll("#root section"));

  const list = make("ul", { id: "list" }, root);
  const items = [["i1", "a"], ["i2", "b"], ["i3", "a"], ["i4", ""], ["i5", "a b"], ["i6", "c"], ["i7", "a"]].map(([id, cls]) => {
    const li = make("li", { id }, list);
    if (cls) li.className = cls;
    return li;
  });
  make("p", { id: "p-in-list" }, list);
  ask("li + li", () => list.querySelectorAll("li + li"));
  ask(".a + .b", () => list.querySelectorAll(".a + .b"));
  ask(".b ~ .a", () => list.querySelectorAll(".b ~ .a"));
  ask("#i3 ~ *", () => list.querySelectorAll("#i3 ~ *"));
  ask("#i6 + li", () => list.querySelectorAll("#i6 + li"));
  ask("li+li+li", () => list.querySelectorAll("li+li+li"));
  ask(".a ~ .a ~ .a", () => list.querySelectorAll(".a ~ .a ~ .a"));
  ask("ul > li:first-child", () => document.querySelectorAll("#list > li:first-child"));
  ask("li:last-child", () => list.querySelectorAll("li:last-child"));
  ask(":last-child", () => list.querySelectorAll(":last-child"));
  ask("li:last-of-type", () => list.querySelectorAll("li:last-of-type"));
  ask("p:only-of-type", () => list.querySelectorAll("p:only-of-type"));
  ask("li:only-child", () => list.querySelectorAll("li:only-child"));
  ask("li:first-of-type", () => list.querySelectorAll("li:first-of-type"));
  ask(":nth-child(odd)", () => list.querySelectorAll(":nth-child(odd)"));
  ask(":nth-child(even)", () => list.querySelectorAll(":nth-child(even)"));
  ask(":nth-child(3)", () => list.querySelectorAll(":nth-child(3)"));
  ask(":nth-child(3n)", () => list.querySelectorAll(":nth-child(3n)"));
  ask(":nth-child(3n+1)", () => list.querySelectorAll(":nth-child(3n+1)"));
  ask(":nth-child(-n+3)", () => list.querySelectorAll(":nth-child(-n+3)"));
  ask(":nth-child(n+6)", () => list.querySelectorAll(":nth-child(n+6)"));
  ask(":nth-child( 2n - 1 )", () => list.querySelectorAll(":nth-child( 2n - 1 )"));
  ask(":nth-child(2N+0)", () => list.querySelectorAll(":nth-child(2N+0)"));
  ask(":nth-child(0n+2)", () => list.querySelectorAll(":nth-child(0n+2)"));
  ask(":nth-child(-2n+5)", () => list.querySelectorAll(":nth-child(-2n+5)"));
  ask(":nth-last-child(2)", () => list.querySelectorAll(":nth-last-child(2)"));
  ask(":nth-last-child(-n+2)", () => list.querySelectorAll(":nth-last-child(-n+2)"));
  ask(":nth-of-type(2)", () => list.querySelectorAll(":nth-of-type(2)"));
  ask(":nth-last-of-type(1)", () => list.querySelectorAll(":nth-last-of-type(1)"));
  ask(":nth-child(2 of .a)", () => list.querySelectorAll(":nth-child(2 of .a)"));
  ask(":nth-child(odd of li.a)", () => list.querySelectorAll(":nth-child(odd of li.a)"));
  ask(":nth-last-child(1 of .a, .b)", () => list.querySelectorAll(":nth-last-child(1 of .a, .b)"));
  ask(":not(.a)", () => list.querySelectorAll(":not(.a)"));
  ask("li:not(.a, .b)", () => list.querySelectorAll("li:not(.a, .b)"));
  ask("li:not(.a):not(.b)", () => list.querySelectorAll("li:not(.a):not(.b)"));
  ask(":not(ul > li)", () => list.querySelectorAll(":not(ul > li)"));
  ask("li:is(.b, .c)", () => list.querySelectorAll("li:is(.b, .c)"));
  ask(":is(.b, :hover-ish, .c)", () => list.querySelectorAll(":is(.b, ::nope, .c)"));
  ask(":where(.c, #i1)", () => list.querySelectorAll(":where(.c, #i1)"));
  ask(":is() empty", () => list.querySelectorAll(":is()"));
  ask("li:matches", () => list.querySelectorAll("li.a:not(:first-child):not(:last-child)"));
  ask("ul:has(> .c)", () => root.querySelectorAll("ul:has(> .c)"));
  ask("ul:has(.zzz)", () => root.querySelectorAll("ul:has(.zzz)"));
  ask("li:has(+ .c)", () => list.querySelectorAll("li:has(+ .c)"));
  ask("li:has(~ p)", () => list.querySelectorAll("li:has(~ p)"));
  ask("div:has(section section)", () => root.querySelectorAll("div:has(section section)"));
  ask(":has(> canvas + span)", () => root.querySelectorAll(":has(> canvas + section)"));
  ask("li:not(:has(*))", () => list.querySelectorAll("li:not(:has(*))").length);
  ask("i5 matches .b:nth-child(5)", () => items[4].matches(".b:nth-child(5)"));
  ask("i5 closest ul:has(p)", () => items[4].closest("ul:has(p)"));

  const box = make("section", { id: "box" }, root);
  make("p", { id: "empty" }, box);
  make("p", { id: "space" }, box, " ");
  const withComment = make("p", { id: "comment" }, box);
  withComment.appendChild(document.createComment("note"));
  const withEmptyText = make("p", { id: "emptytext" }, box);
  withEmptyText.appendChild(document.createTextNode(""));
  make("p", { id: "child" }, box).appendChild(document.createElement("b"));
  ask(":empty", () => box.querySelectorAll("p:empty"));

  const form = make("form", { id: "form" }, root);
  const fieldset = make("fieldset", { id: "fs", disabled: "" }, form);
  const legend1 = make("legend", { id: "lg1" }, fieldset);
  make("input", { id: "in-legend" }, legend1);
  const legend2 = make("legend", { id: "lg2" }, fieldset);
  make("input", { id: "in-legend2" }, legend2);
  make("input", { id: "in-fs" }, fieldset);
  const inner = make("fieldset", { id: "fs-inner" }, fieldset);
  make("button", { id: "btn-inner" }, inner);
  make("input", { id: "cb", type: "checkbox", checked: "" }, form);
  const cb2 = make("input", { id: "cb2", type: "checkbox" }, form);
  cb2.checked = true;
  const cb3 = make("input", { id: "cb3", type: "checkbox", checked: "" }, form);
  cb3.checked = false;
  make("input", { id: "radio", type: "RADIO", checked: "" }, form);
  make("input", { id: "text", type: "text", checked: "" }, form);
  make("button", { id: "btn" }, form);
  make("button", { id: "btn-off", disabled: "" }, form);
  make("textarea", { id: "ta" }, form);
  const select = make("select", { id: "sel" }, form);
  const group = make("optgroup", { id: "og", disabled: "", label: "g" }, select);
  make("option", { id: "o1" }, group);
  make("option", { id: "o2", selected: "" }, select);
  make("option", { id: "o3", disabled: "" }, select);
  make("div", { id: "div-disabled", disabled: "" }, form);
  ask(":checked", () => form.querySelectorAll(":checked"));
  ask(":disabled", () => form.querySelectorAll(":disabled"));
  ask(":enabled", () => form.querySelectorAll(":enabled"));
  ask("input:not(:disabled)", () => form.querySelectorAll("input:not(:disabled)"));
  ask("[type=radio]", () => form.querySelectorAll("[type=radio]"));
  ask("[id=CB i]", () => form.querySelectorAll("[id=CB i]"));
  ask("[id=CB]", () => form.querySelectorAll("[id=CB]"));

  const links = make("nav", { id: "nav" }, root);
  make("a", { id: "a-href", href: "#x" }, links);
  make("a", { id: "a-none" }, links);
  make("area", { id: "area-href", href: "#y" }, links);
  ask(":link", () => links.querySelectorAll(":link"));
  ask(":any-link", () => links.querySelectorAll(":any-link"));
  ask(":visited", () => links.querySelectorAll(":visited"));
  ask(":defined", () => links.querySelectorAll(":defined"));

  const attrs = make("div", { id: "attrs" }, root);
  make("i", { id: "t1", title: "a]b", lang: "en-US", "data-x": "1 2" }, attrs);
  make("i", { id: "t2", title: "x\"y", lang: "EN" }, attrs);
  make("i", { id: "123" }, attrs);
  make("i", { id: "a.b" }, attrs);
  make("i", { id: "t3", "data-x": "" }, attrs);
  ask("[title=\"a]b\"]", () => attrs.querySelectorAll("[title=\"a]b\"]"));
  ask("[title='x\"y']", () => attrs.querySelectorAll("[title='x\"y']"));
  ask("[title=\"x\\\"y\"]", () => attrs.querySelectorAll("[title=\"x\\\"y\"]"));
  ask("[lang|=en]", () => attrs.querySelectorAll("[lang|=en]"));
  ask("[lang|=en i]", () => attrs.querySelectorAll("[lang|=en i]"));
  ask("[lang=en]", () => attrs.querySelectorAll("[lang=en]"));
  ask("[data-x~=\"2\"]", () => attrs.querySelectorAll("[data-x~=\"2\"]"));
  ask("[data-x^=\"\"]", () => attrs.querySelectorAll("[data-x^=\"\"]"));
  ask("[data-x=\"\"]", () => attrs.querySelectorAll("[data-x=\"\"]"));
  ask("[ data-x ]", () => attrs.querySelectorAll("[ data-x ]"));
  ask("#\\31 23", () => attrs.querySelectorAll("#\\31 23"));
  ask("#a\\.b", () => attrs.querySelectorAll("#a\\.b"));
  ask("I (type case)", () => attrs.querySelectorAll("I"));
  ask("i/* c */#t1", () => attrs.querySelectorAll("i/* c */#t1"));
  ask("i /* c */ #t1", () => root.querySelectorAll("div /* c */ #t1"));
  ask("[title/**/=/**/'a]b']", () => attrs.querySelectorAll("[title/**/=/**/'a]b']"));
  ask("[lang|=en (unclosed)", () => attrs.querySelectorAll("[lang|=en"));
  ask("[title='a]b (unclosed)", () => attrs.querySelectorAll("[title='a]b"));
  ask("i:not(#t1 (unclosed)", () => attrs.querySelectorAll("i:not(#t1"));
  ask("#\\31 23 at the end", () => attrs.querySelectorAll("#\\31 23"));

  const fragment = document.createDocumentFragment();
  make("p", { id: "f1" }, fragment);
  make("b", { id: "f2" }, make("div", { id: "f3" }, fragment));
  ask("fragment :scope > *", () => fragment.querySelectorAll(":scope > *"));
  ask("fragment :scope", () => fragment.querySelectorAll(":scope"));
  ask("fragment p:first-child", () => fragment.querySelectorAll(":first-child"));
  ask("fragment div > b", () => fragment.querySelectorAll("div > b"));
  ask("detached :first-child", () => document.createElement("div").matches(":first-child"));
  ask("detached :root", () => document.createElement("div").matches(":root"));
  ask("html :first-child", () => document.documentElement.matches(":first-child"));
  ask("html :only-child", () => document.documentElement.matches(":only-child"));
  ask("html :scope", () => document.documentElement.matches(":scope"));
  ask("body :scope", () => document.body.matches(":scope"));
  ask("html + anything", () => document.querySelectorAll("html + *, html ~ *").length);

  // pseudo-elements: valid, and match nothing
  ask("::before", () => root.querySelectorAll("p::before").length);
  ask(":after", () => root.querySelectorAll("p:after").length);
  ask("::-webkit-scrollbar", () => root.querySelectorAll("div::-webkit-scrollbar").length);
  ask("matches ::before", () => box.matches("section::before"));
  ask("::before:hover", () => root.querySelectorAll("p::before:hover").length);

  // what a browser rejects
  for (const bad of ["", " ", "a >", "> a", "a,", ",a", "a + ", ":not()", ":nth-child()", ":nth-child(- n)",
    ":nth-child(2 n)", ":nth-of-type(2 of .a)", ":has()", ":has(:has(a))", ":has(::before)", ":not(::before)",
    "p::before span", "p::before.a", "::nope", ":nope", "[a=1]", "[a=b c]", "[a=b x]", "#1", "..a", "a)", "[a",
    ":first-child()", ":not", "div:is", "a!b", "div/**/span", "::before:hover", "p:after:hover"]) {
    ask("rejects " + JSON.stringify(bad), () => root.querySelectorAll(bad).length);
  }
  return out;
}
