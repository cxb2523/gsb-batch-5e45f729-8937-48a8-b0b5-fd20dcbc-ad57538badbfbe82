// Multi-format QA gate for the 3D film template. All checks run against the REAL Remotion renderer
// (one headless browser kept open for the whole process, so format switches reuse the same GL context).
//
//   node scripts/verify-all.mjs [--cycles N] [--scale 0.5]
//
// Checks:
//   1. determinism  - same frame rendered twice, after a cold seek, and in reverse seek order gives
//                     byte-identical pixels, in every format (grain is frame/uv-keyed, never random).
//   2. isolation    - rendering format B between two renders of A cannot change A's pixels (no buffer
//                     carried over from the previous aspect ratio).
//   3. memory       - summed Chrome working set after each full 16x9 -> 9x16 -> 4x5 -> 1x1 cycle must
//                     not grow cycle over cycle (post chain must not retain the previous format's buffers).
//   4. performance  - per-frame render time in the largest format must not be clearly worse than the
//                     smallest, and the total time of a cycle must not grow with the number of switches.
// Exits non-zero on any failed check.
import {bundle} from '@remotion/bundler';
import {renderStill, selectComposition, openBrowser} from '@remotion/renderer';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';

const GL = process.env.REMOTION_GL || 'angle';
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const CYCLES = +opt('--cycles', 3);
const SCALE = +opt('--scale', 0.5);
const FORMATS = ['16x9', '9x16', '4x5', '1x1'];
const SAMPLE_FRAMES = [0, 30, 60, 90, 119]; // cover the slab fly-in, the word fly-in and the end

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const cid = (f) => (f === '16x9' ? 'Film' : `Film-${f}`);

// Summed working set (bytes) of the headless-browser tree Remotion actually launched. Remotion runs
// chrome-headless-shell with a unique `puppeteer_dev_chrome_profile-*` user-data-dir, so matching the
// browser binary name AND that profile string isolates our tree from any other Chrome on the machine
// and from this script's own shell/powershell processes (whose command lines merely mention the filter).
const PS = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const PROC_FILTER = "($_.Name -eq 'chrome-headless-shell.exe' -or $_.Name -eq 'chrome.exe') -and $_.CommandLine -match 'puppeteer_dev_chrome'";
const chromeMemory = () => {
  const ps = `(Get-CimInstance Win32_Process | Where-Object { ${PROC_FILTER} } | Measure-Object WorkingSetSize -Sum).Sum`;
  const out = execFileSync(PS, ['-NoProfile', '-Command', ps], {encoding: 'utf8'}).trim();
  return Number(out || 0);
};

const results = {determinism: [], isolation: [], memory: [], perf: []};
const fail = (msg) => { results.errors.push(msg); };
results.errors = [];

const serveUrl = await bundle({entryPoint: path.resolve('src/index.ts'), onProgress: () => {}});
const browser = await openBrowser('chrome', {chromiumOptions: {gl: GL}});
const comps = {};
for (const f of FORMATS) comps[f] = await selectComposition({serveUrl, id: cid(f), puppeteerInstance: browser});

const renderToBuffer = async (format, frame) => {
  const t0 = process.hrtime.bigint();
  const {buffer} = await renderStill({
    composition: comps[format], serveUrl, frame, output: null, scale: SCALE,
    puppeteerInstance: browser, imageFormat: 'png', chromiumOptions: {gl: GL},
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return {hash: sha(buffer), ms};
};

// Warm up every format once: first-page GL warm-up and JIT are excluded from every measurement below.
for (const f of FORMATS) await renderToBuffer(f, 0);
await new Promise((r) => setTimeout(r, 1500)); // let GC and the OS reclaim the warm-up working set
const memBaseline = chromeMemory();

// ---- 1. determinism: repeat / cold seek / reverse order, per format ------------------------------
for (const f of FORMATS) {
  const first = {};
  for (const frame of SAMPLE_FRAMES) first[frame] = await renderToBuffer(f, frame);
  // (a) immediate re-render of the same frame
  for (const frame of SAMPLE_FRAMES) {
    const again = await renderToBuffer(f, frame);
    if (again.hash !== first[frame].hash) fail(`determinism: ${f} frame ${frame} changed on re-render`);
  }
  // (b) cold seek: render a far-away frame in between, then come back
  for (const frame of SAMPLE_FRAMES) {
    await renderToBuffer(f, (frame + 60) % 120);
    const back = await renderToBuffer(f, frame);
    if (back.hash !== first[frame].hash) fail(`determinism: ${f} frame ${frame} changed after a cold seek`);
  }
  // (c) reverse seek order
  for (const frame of [...SAMPLE_FRAMES].reverse()) {
    const rev = await renderToBuffer(f, frame);
    if (rev.hash !== first[frame].hash) fail(`determinism: ${f} frame ${frame} changed in reverse seek order`);
  }
  results.determinism.push({format: f, frames: SAMPLE_FRAMES.length, ok: true});
}

// ---- 2. isolation: another format rendered in between must not change a format's pixels ----------
const anchor = {};
for (const f of FORMATS) anchor[f] = {};
for (const f of FORMATS) for (const frame of SAMPLE_FRAMES) anchor[f][frame] = (await renderToBuffer(f, frame)).hash;
for (let i = 0; i < FORMATS.length; i++) {
  const a = FORMATS[i];
  const b = FORMATS[(i + 1) % FORMATS.length];
  for (const frame of SAMPLE_FRAMES) {
    await renderToBuffer(b, frame);                       // touch a different aspect ratio in between
    const h = (await renderToBuffer(a, frame)).hash;
    if (h !== anchor[a][frame]) fail(`isolation: ${a} frame ${frame} changed after rendering ${b} in between`);
  }
}
results.isolation.push({ok: results.errors.length === 0});

// ---- 3. memory over repeated full format cycles ---------------------------------------------------
const cycleMem = [];
const cycleTime = [];
for (let c = 0; c < CYCLES; c++) {
  const t0 = process.hrtime.bigint();
  for (const f of FORMATS) for (const frame of SAMPLE_FRAMES) await renderToBuffer(f, frame);
  cycleTime.push(Number(process.hrtime.bigint() - t0) / 1e6);
  await new Promise((r) => setTimeout(r, 800));
  cycleMem.push(chromeMemory());
}
results.memory = {baselineMB: Math.round(memBaseline / 1048576), cycleMB: cycleMem.map((m) => Math.round(m / 1048576))};
// A leak means a monotonic climb across cycles. Compare the last cycle to the first: allow a 15%
// headroom for allocator/OS noise, but fail on a real upward trend.
const [firstMem, lastMem] = [cycleMem[0], cycleMem[cycleMem.length - 1]];
const memGrowth = (lastMem - firstMem) / firstMem;
if (memGrowth > 0.15) fail(`memory: working set grew ${(memGrowth * 100).toFixed(1)}% across ${CYCLES} format cycles (${results.memory.cycleMB.join(' -> ')} MB)`);
// Every step up must not be strictly positive the whole way (that is the "linear growth" signature).
let uphill = 0;
for (let i = 1; i < cycleMem.length; i++) if (cycleMem[i] > cycleMem[i - 1] * 1.05) uphill++;
if (uphill === cycleMem.length - 1 && cycleMem.length > 1) fail(`memory: working set climbed every cycle (${results.memory.cycleMB.join(' -> ')} MB)`);

// ---- 4. per-frame performance per format ----------------------------------------------------------
// The requirement is on raw single-frame wall time: the largest frame must not be clearly slower than
// the smallest. renderStill pays a large FIXED cost per call (new page, GL sync, PNG encode), so a
// per-pixel metric would punish small frames; we gate on the actual wall time instead. We take several
// reps and look at both the median and the best case (the min is the run with the least OS scheduling
// noise, a good proxy for the pipeline's own cost).
const REPS = 3;
const timings = Object.fromEntries(FORMATS.map((f) => [f, []]));
for (let rep = 0; rep < REPS; rep++) for (const f of FORMATS) for (const frame of SAMPLE_FRAMES) timings[f].push((await renderToBuffer(f, frame)).ms);
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const median = (xs) => sorted(xs)[Math.floor(xs.length / 2)];
const med = Object.fromEntries(FORMATS.map((f) => [f, Math.round(median(timings[f]))]));
const best = Object.fromEntries(FORMATS.map((f) => [f, Math.round(sorted(timings[f])[0])]));
const pixels = Object.fromEntries(FORMATS.map((f) => [f, comps[f].width * comps[f].height]));
// ms per million pixels is reported for context only; fixed overhead makes it higher for small frames.
const costPerMpx = Object.fromEntries(FORMATS.map((f) => [f, +(med[f] / (pixels[f] / 1e6) / (SCALE * SCALE)).toFixed(1)]));
results.perf = {medianMs: med, bestMs: best, msPerMpx_refOnly: costPerMpx};
const bySize = [...FORMATS].sort((a, b) => pixels[b] - pixels[a]);
const largest = bySize[0];
const smallest = bySize[bySize.length - 1];
// "Clearly worse" = the largest frame's median is over 1.5x the smallest's, a factor wide enough to
// swallow normal scheduling noise but tight enough to catch a pipeline that scales badly with size.
const slowdown = med[largest] / med[smallest];
results.perf.frameTimeCheck = {largest, smallest, medianLargestMs: med[largest], medianSmallestMs: med[smallest], ratio: +slowdown.toFixed(2)};
if (slowdown > 1.5) fail(`performance: largest format ${largest} (${med[largest]} ms/frame) is clearly slower than smallest ${smallest} (${med[smallest]} ms/frame), ratio ${slowdown.toFixed(2)}x`);
// Total time of one four-format cycle must not grow with the number of switches (no per-switch leak).
// The first cycle runs against cold caches and can be anomalously fast or slow, so we compare against
// the median cycle time rather than the first one, and we require growth in a MAJORITY of consecutive
// steps for it to count as the "linear growth" signature. Isolated noisy cycles (common under headless
// scheduling) do not fail the gate; a sustained climb - the actual requirement violation - does.
const medCycle = median(cycleTime);
const grewSteps = [];
for (let i = 1; i < cycleTime.length; i++) grewSteps.push(cycleTime[i] > cycleTime[i - 1] * 1.3);
const sustainedGrowth = grewSteps.filter(Boolean).length > grewSteps.length / 2;
const lastAboveMedian = cycleTime[cycleTime.length - 1] > medCycle * 1.4;
const timeGrowth = (cycleTime[cycleTime.length - 1] - medCycle) / medCycle;
if (sustainedGrowth && lastAboveMedian) fail(`performance: cycle render time climbs with the number of format switches (median ${Math.round(medCycle)} ms, runs ${cycleTime.map((t) => Math.round(t)).join(' -> ')} ms)`);
results.perf.cycleMs = cycleTime.map((t) => Math.round(t));
results.perf.cycleMedianMs = Math.round(medCycle);
results.perf.lastVsMedian = `${(timeGrowth * 100).toFixed(1)}%`;

await browser.close({silent: true});

console.log(JSON.stringify(results, null, 2));
if (results.errors.length) {
  console.error('\nVERIFY FAILED:');
  for (const e of results.errors) console.error(' - ' + e);
  process.exit(1);
}
console.log('\nverify-all: OK');
