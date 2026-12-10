// Render chosen frames as PNG stills (never overwrites). Usage: node scripts/stills.mjs 0,30,60,119 [scale=0.5] [out=out/stills]
import {bundle} from '@remotion/bundler';
import {renderStill, selectComposition, openBrowser} from '@remotion/renderer';
import fs from 'node:fs'; import path from 'node:path';
const GL = process.env.REMOTION_GL || 'angle';
const [list = '0', scale = '0.5', out = 'out/stills'] = process.argv.slice(2);
fs.mkdirSync(out, {recursive: true});
const serveUrl = await bundle({entryPoint: path.resolve('src/index.ts'), onProgress: () => {}});
const browser = await openBrowser('chrome', {chromiumOptions: {gl: GL}});
const comp = await selectComposition({serveUrl, id: 'Film', puppeteerInstance: browser});
for (const f of list.split(',').map(Number)) {
  const o = path.join(out, `f${String(f).padStart(4, '0')}.png`);
  if (fs.existsSync(o)) { console.log('exists, skipped', o); continue; }
  await renderStill({composition: comp, serveUrl, frame: f, output: o, scale: +scale, puppeteerInstance: browser, imageFormat: 'png', chromiumOptions: {gl: GL}});
  console.log('ok', o);
}
await browser.close({silent: true});
