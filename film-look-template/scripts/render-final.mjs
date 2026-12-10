// Final render with real camera motion blur: N passes of the same comp, each offset by a sub-frame (180 degree shutter = +-0.25 frame), averaged with ffmpeg.
// Never overwrites: pick a new name each time.
// Usage: node scripts/render-final.mjs --name film-v1 [--samples 5] [--scale 1] [--frames 40-90]
//   --samples 1  = no motion blur (fast check render).  --samples 5 = the delivery look (5x the render time).
// Example partial re-render of frames 40-90 only: node scripts/render-final.mjs --name part-b --frames 40-90
// Set REMOTION_GL=swangle on a machine without a graphics card (slower).
import {execSync} from 'node:child_process'; import fs from 'node:fs';
const a = process.argv.slice(2); const opt = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
const name = opt('--name', 'film-v1'); const N = Math.max(1, +opt('--samples', 5)); const scale = opt('--scale', '1'); const range = opt('--frames', '');
const GL = process.env.REMOTION_GL || 'angle'; const OUT = `out/${name}.mp4`;
if (fs.existsSync(OUT)) { console.error(`${OUT} exists. Pick a new name (film-v2 ...). Never overwrite a render.`); process.exit(1); }
const dir = `out/mb-${name}`; fs.mkdirSync(dir, {recursive: true});
const frames = range ? ` --frames=${range}` : '';
const tags = '--pixel-format=yuv420p --color-space=bt709';
const t0 = Date.now(); const files = [];
if (N === 1) {
  execSync(`npx remotion render src/index.ts Film ${OUT} --scale=${scale} --gl=${GL} --crf=14 ${tags}${frames}`, {stdio: 'inherit'});
} else {
  for (let k = 0; k < N; k++) {
    const sub = (k / (N - 1) - 0.5) * 0.5; const f = `${dir}/pass-${k}.mp4`; const props = `${dir}/props-${k}.json`; files.push(f);
    fs.writeFileSync(props, JSON.stringify({sub}));
    execSync(`npx remotion render src/index.ts Film ${f} --scale=${scale} --gl=${GL} --muted --crf=12 ${tags} --props=${props}${frames}`, {stdio: 'inherit'});
  }
  const inputs = files.map((f) => `-i ${f}`).join(' ');
  execSync(`ffmpeg -y ${inputs} -filter_complex "mix=inputs=${N}" -c:v libx264 -crf 17 -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 ${OUT}`, {stdio: 'inherit'});
}
console.log('done', OUT, 'render minutes', ((Date.now() - t0) / 60000).toFixed(1));
