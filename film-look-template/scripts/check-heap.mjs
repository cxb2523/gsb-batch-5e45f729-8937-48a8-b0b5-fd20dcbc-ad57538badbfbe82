// GL-resource and heap accumulation test for the requirement:
// "文字几何与材质在画幅或镜头参数变化时不得无限累积，渲染结束应释放干净".
//
// Loads the persistent probe entry (src/probe.tsx) in ONE headless page, so a single WebGL context
// stays alive while we seek frames and switch formats repeatedly - the condition under which
// geometry/material/texture accumulation would actually occur. After each full sweep we read the live
// Three.js renderer registries (renderer.properties.size, scene graph counts) and the JS heap.
// Correct behaviour: counts rise on first mount, then stay flat across further sweeps and switches.
import {bundle} from '@remotion/bundler';
import {openBrowser} from '@remotion/renderer';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const GL = process.env.REMOTION_GL || 'angle';
const SWEEPS = +(process.argv[process.argv.indexOf('--sweeps') + 1] || 5);
const FORMATS = ['16x9', '9x16', '4x5', '1x1'];
const FRAMES = [0, 30, 60, 90, 119];
const here = path.dirname(fileURLToPath(import.meta.url));

// Bundle the probe entry, then drop a standalone HTML host next to its bundle.js. The bundler's own
// index.html is the Remotion Studio page and fails to bootstrap outside Studio; the host page only
// loads bundle.js, which runs registerRoot and installs window.__probe.
const serveUrl = await bundle({entryPoint: path.resolve('src/probe.tsx'), onProgress: () => {}});
const bundleDir = serveUrl.startsWith('file://') ? fileURLToPath(serveUrl) : serveUrl;
fs.copyFileSync(path.join(here, 'probe-host.html'), path.join(bundleDir, 'probe-host.html'));
const hostUrl = serveUrl.endsWith('/') ? `${serveUrl}probe-host.html` : `${serveUrl}/probe-host.html`;
const browser = await openBrowser('chrome', {
  chromiumOptions: {gl: GL},
});
const page = await browser.newPage({
  context: {originalSource: () => ''}, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: () => undefined, onLog: null,
});
// Remotion's console handler assumes the render flow installed a source-map getter; supply a no-op so
// it short-circuits (this page is driven manually, not through renderStill/renderMedia).
page.setBrowserSourceMapGetter(() => null);
page.on('pageerror', (e) => console.error('page error:', e.message));
await page.setViewport({width: 960, height: 960, deviceScaleFactor: 1});
await page.goto({url: hostUrl, timeout: 30000, options: {waitUntil: 'load'}});

// Remotion's page wrapper has no waitForFunction; poll until the probe installs itself.
const waitFor = async (fn, {timeout = 30000, label = 'condition'} = {}) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.evaluate(fn)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
};
await waitFor(() => window.__probeReady === true, {label: 'probe ready'});
const probe = await page.evaluateHandle(() => window.__probe);

const call = (fn, ...args) => page.evaluate(async (p, name, a) => p[name](...a), probe, fn, args);
const measure = () => call('measure');
const mount = (f) => call('mount', f);
const seek = (frame) => call('seek', frame);

// First mount of every format populates the per-format caches; that first allocation is not a leak.
for (const f of FORMATS) {
  await mount(f);
  await waitFor(() => document.querySelector('canvas') != null, {label: `canvas for ${f}`});
  await new Promise((r) => setTimeout(r, 400));
}

const series = [];
for (let sweep = 0; sweep < SWEEPS; sweep++) {
  for (const f of FORMATS) {
    await mount(f);
    for (const frame of FRAMES) {
      await seek(frame);
      await new Promise((r) => setTimeout(r, 40)); // let the player render the seek
    }
  }
  const m = await measure();
  series.push({
    sweep,
    usedMB: m.heap ? Math.round(m.heap.used / 1048576) : null,
    totalMB: m.heap ? Math.round(m.heap.total / 1048576) : null,
    gpu: m.gpu,
  });
}

// After the sweeps, tear down the active format and confirm the GL tree is released.
const finalAfterUnmount = await page.evaluate(async (p) => {
  p.mount('16x9');
  await new Promise((r) => setTimeout(r, 300));
  const before = document.querySelector('canvas') != null;
  p.unmountActive();
  await new Promise((r) => setTimeout(r, 400));
  try { globalThis.gc?.(); } catch { /* no gc */ }
  return {canvasBeforeUnmount: before, canvasStillThere: document.querySelector('canvas') != null};
}, probe);

await browser.close({silent: true});
console.log(JSON.stringify({series, finalAfterUnmount}, null, 2));

// Trend checks. Live scene geometry/material/texture counts must not climb after the first sweep:
// a growing count while the same frames/format repeat is geometry/material accumulation.
const checkFlat = (key, label) => {
  const vals = series.map((s) => s.gpu && s.gpu[key]).filter((x) => x != null);
  if (vals.length < 2) return;
  const first = vals[0];
  const last = vals[vals.length - 1];
  if (last > first) {
    console.error(`FAIL: ${label} count grew ${first} -> ${last} across sweeps (resource accumulation)`);
    process.exit(1);
  }
};
checkFlat('sceneGeometries', 'geometry');
checkFlat('sceneMaterials', 'material');
checkFlat('sceneTextures', 'texture');

const used = series.map((s) => s.usedMB).filter((x) => x != null);
if (used.length >= 2) {
  const growth = (used[used.length - 1] - used[0]) / used[0];
  let uphill = 0;
  for (let i = 1; i < used.length; i++) if (used[i] > used[i - 1] * 1.1) uphill++;
  if (uphill === used.length - 1 && growth > 0.25) {
    console.error(`FAIL: JS heap climbs every sweep (${used.join(' -> ')} MB) - geometry/material accumulation`);
    process.exit(1);
  }
}
if (finalAfterUnmount.canvasStillThere) {
  console.error('FAIL: canvas still present after root.unmount() - GL tree not released');
  process.exit(1);
}
console.log('heap-accumulation: OK (geometry/material counts and heap flat across format/frame sweeps; GL tree released on unmount)');
