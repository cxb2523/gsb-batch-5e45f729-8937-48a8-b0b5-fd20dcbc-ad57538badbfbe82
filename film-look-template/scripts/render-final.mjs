// Final render with real camera motion blur: N sub-frame passes of the same comp (180 degree shutter
// = +-0.25 frame), averaged into one frame sequence and encoded to MP4.
// Never overwrites: pick a new name each time.
// Usage: node scripts/render-final.mjs --name film-v1 [--format 16x9] [--samples 5] [--scale 1] [--frames 40-90]
//   --format 16x9|9x16|4x5|1x1 (default 16x9). Each format is its own composition (src/Root.tsx), same timeline.
//   --samples 1 = no motion blur (fast check, straight Remotion render). --samples 5 = the delivery look.
// Partial range example: node scripts/render-final.mjs --name part-b --frames 40-90
// Set REMOTION_GL=swangle on a machine without a graphics card (slower).
//
// Why the average happens in Node: the ffmpeg bundled with Remotion is a minimal build with no
// mix/blend/overlay filters, so sub-frame passes are rendered as PNGs, averaged with scripts/motion-blur.mjs
// (deterministic integer math over a dependency-free PNG codec), then stitched from an image sequence.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {bundle} from '@remotion/bundler';
import {renderStill, selectComposition, openBrowser, RenderInternals} from '@remotion/renderer';
import {averagePasses} from './motion-blur.mjs';

const a = process.argv.slice(2);
const opt = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
const name = opt('--name', 'film-v1');
const N = Math.max(1, +opt('--samples', 5));
const scale = +opt('--scale', '1');
const range = opt('--frames', '');
const format = opt('--format', '16x9');
const FORMATS = ['16x9', '9x16', '4x5', '1x1'];
if (!FORMATS.includes(format)) { console.error(`unknown --format ${format}; expected one of ${FORMATS.join(', ')}`); process.exit(1); }
const compId = format === '16x9' ? 'Film' : `Film-${format}`;
const GL = process.env.REMOTION_GL || 'angle';
const OUT = `out/${name}-${format}.mp4`;
if (fs.existsSync(OUT)) { console.error(`${OUT} exists. Pick a new name (film-v2 ...). Never overwrite a render.`); process.exit(1); }
const work = `out/mb-${name}-${format}`;
fs.mkdirSync(work, {recursive: true});
const tags = ['-pix_fmt', 'yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'];
const ffmpeg = RenderInternals.getExecutablePath({type: 'ffmpeg', indent: false, logLevel: 'error', binariesDirectory: null});
const t0 = Date.now();

const [rangeStart, rangeEnd] = range ? range.split('-').map(Number) : [null, null];

// Fast path: no blur. Remotion renders straight to MP4 with its own (filter-free-capable) encoder.
if (N === 1 && !range) {
  execFileSync('npx', ['remotion', 'render', 'src/index.ts', compId, OUT, `--scale=${scale}`, `--gl=${GL}`, '--crf=14',
    '--pixel-format=yuv420p', '--color-space=bt709'], {stdio: 'inherit', shell: process.platform === 'win32'});
  console.log('done', OUT, 'render minutes', ((Date.now() - t0) / 60000).toFixed(1));
  process.exit(0);
}

// Motion-blur path (also used for --frames with samples=1: average a single pass = identity).
const serveUrl = await bundle({entryPoint: path.resolve('src/index.ts'), onProgress: () => {}});
const browser = await openBrowser('chrome', {chromiumOptions: {gl: GL}});
const comp = await selectComposition({serveUrl, id: compId, puppeteerInstance: browser});
const firstFrame = rangeStart ?? 0;
const lastFrame = rangeEnd ?? comp.durationInFrames - 1;
const frameCount = lastFrame - firstFrame + 1;
const passDirs = Array.from({length: N}, (_, k) => { const d = path.join(work, `pass-${k}`); fs.mkdirSync(d, {recursive: true}); return d; });
const avgDir = path.join(work, 'avg');
fs.mkdirSync(avgDir, {recursive: true});

for (let k = 0; k < N; k++) {
  const sub = N === 1 ? 0 : (k / (N - 1) - 0.5) * 0.5; // 180-degree shutter: -0.25..+0.25 frame
  for (let f = firstFrame; f <= lastFrame; f++) {
    const o = path.join(passDirs[k], `element-${f}.png`);
    await renderStill({
      composition: comp, serveUrl, frame: f, output: o, scale, puppeteerInstance: browser,
      imageFormat: 'png', chromiumOptions: {gl: GL}, inputProps: {sub},
    });
  }
  console.log(`pass ${k + 1}/${N} rendered (sub ${sub.toFixed(3)})`);
}

// Average the N passes per frame. Each output frame is a pure function of its N input frames.
for (let f = firstFrame; f <= lastFrame; f++) {
  const passes = passDirs.map((d) => fs.readFileSync(path.join(d, `element-${f}.png`)));
  const avg = N === 1 ? passes[0] : averagePasses(passes);
  fs.writeFileSync(path.join(avgDir, `element-${f}.png`), avg);
}
await browser.close({silent: true});

// Stitch the averaged image sequence to MP4. Remotion's bundled ffmpeg supports sequence input +
// libx264 even though it lacks the blending filters. Sequence numbering starts at firstFrame, so a
// partial range uses start_number to keep the pattern aligned. The scale filter rounds both
// dimensions down to even numbers: yuv420p cannot encode an odd width/height (a fractional --scale
// on e.g. the 1350px-tall 4:5 comp yields 675), and at full scale the expression is a no-op.
const pattern = path.join(avgDir, 'element-%d.png');
const ffArgs = ['-y', '-framerate', String(comp.fps), '-start_number', String(firstFrame), '-i', pattern,
  '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
  '-c:v', 'libx264', '-crf', '17', ...tags, OUT];
execFileSync(ffmpeg, ffArgs, {stdio: 'inherit'});
console.log('done', OUT, `(${frameCount} frames, ${N} samples)`, 'render minutes', ((Date.now() - t0) / 60000).toFixed(1));
