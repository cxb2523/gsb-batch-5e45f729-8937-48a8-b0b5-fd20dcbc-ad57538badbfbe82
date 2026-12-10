// A <script type="module"> on a runtime that names a page's scripts in its origin (migo-engine #998/#1004) is imported
// as `https://game/<path>`: its import.meta.url is there, and so is every URL it makes from it -- a Vite build's
// `new URL("x.wav", import.meta.url)` is a package file the adapter reads. Node stands in for the runtime's loader with
// module hooks that read an `https://game/` module from the package (here src/, where the fixtures are made) and keep
// its name, as the engine does.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const hooks = `
import { readFile } from "node:fs/promises";
let root;
export function initialize(data) { root = data.root; }
export async function resolve(specifier, context, next) {
  if (specifier.startsWith("https://game/")) return { url: specifier, shortCircuit: true };
  if (context.parentURL && context.parentURL.startsWith("https://game/") && /^\\.\\.?\\//.test(specifier)) {
    return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (!url.startsWith("https://game/")) return next(url, context);
  return { format: "module", source: await readFile(new URL("." + new URL(url).pathname, root)), shortCircuit: true };
}`;
register("data:text/javascript," + encodeURIComponent(hooks), { data: { root: pathToFileURL(src + "/").href } });

const dir = fs.mkdtempSync(path.join(src, ".module-origin-test-"));
const name = path.basename(dir);
try {
  fs.writeFileSync(path.join(dir, "main.js"), [
    `import { chunkUrl } from "./chunk.js";`,
    `globalThis.seen = { url: import.meta.url, chunkUrl, sound: new URL("ui-select.wav", import.meta.url).href };`,
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "chunk.js"), "export const chunkUrl = import.meta.url;\n");

  // The runtime's classic-script evaluator: its presence says the page's scripts are named in the page's origin.
  globalThis[Symbol.for("migo.evaluateScript")] = (code) => (0, eval)(code);
  globalThis.migo = {
    getFileSystemManager: () => ({ readFileSync: (file) => fs.readFileSync(path.join(src, file), "utf8") }),
  };
  const { default: document } = await import("../src/document.js");
  const { packagePath } = await import("../src/resource.js");
  const { withinPackage } = await import("../src/origin.js");

  const loaded = [];
  const node = document.createElement("script");
  node.type = "module";
  node.onload = () => loaded.push("load");
  node.onerror = (e) => loaded.push("error " + e);
  node.src = `./${name}/main.js`;
  document.body.appendChild(node);
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.deepEqual(loaded, ["load"]);
  assert.equal(globalThis.seen.url, `https://game/${name}/main.js`);
  assert.equal(globalThis.seen.chunkUrl, `https://game/${name}/chunk.js`, "its imports are named there too");
  assert.equal(globalThis.seen.sound, `https://game/${name}/ui-select.wav`);
  // ... which the resource layer reads as the package's file beside the module.
  assert.equal(packagePath(withinPackage(globalThis.seen.sound)), `${name}/ui-select.wav`);
  console.log("script-module-origin ok");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
