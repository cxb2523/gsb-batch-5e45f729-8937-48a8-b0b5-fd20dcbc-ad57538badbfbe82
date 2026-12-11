/* The real game bundle, driven through a sea-side switch with the real audio
 * graph built in the page.
 *
 * tools/coastcontinuity.mjs grades the Audio class against scripts generated
 * from the same world accessors main.js uses; this tool closes the remaining
 * integration gap: it boots the actual index.html + src/main.js bundle on a
 * seed, calls the REAL Game.coastState() through the flip cluster and the
 * tunnel, starts the real AudioContext, hands the car to the AI driver and
 * steps the simulation deterministically through the crossover while sampling
 * the Ambience's shared smoothed axis. It fails on any page error and on a
 * discontinuity in the wired state.
 *
 *   node tools/coastgame.mjs [--seed 22]
 */
import { chromium } from 'playwright';
import { serve, settleBoot } from './harness.mjs';
import { guard } from './tame.mjs';
import { finish } from './tame.mjs';

const args = process.argv.slice(2);
const flag = (k, d) => { const i = args.indexOf('--' + k); return i < 0 ? d : args[i + 1]; };
const SEED = Number(flag('seed', '22'));

const srv = serve();
await new Promise(r => srv.listen(0, r));
const origin = `http://localhost:${srv.address().port}`;
const browser = await chromium.launch({
  headless: true,
  args: [
    '--autoplay-policy=no-user-gesture-required',
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--renderer-process-limit=1',
    '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist', '--enable-webgl',
  ],
});
guard(browser, srv);
const errs = [];
let bad = 0;
const fail = m => { bad++; console.log('  ✗ ' + m); };
try {
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  page.on('pageerror', e => errs.push('[pageerror] ' + (e.stack || e.message || e)));
  page.on('console', m => { if (m.type() === 'error') errs.push('[console] ' + m.text()); });
  const url = `${origin}/#manual&seed=${SEED}&hud=0&cap=0`;
  console.log(`→ ${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.waitForFunction(() => !!window.__game, null, { timeout: 120000 });
  await settleBoot(page);

  const report = await page.evaluate(async () => {
    const g = window.__game;
    const out = { checks: [], wiring: null, tunnel: null, audio: null, drive: null };
    const check = (c, m) => out.checks.push({ c, m });

    check(typeof g.coastState === 'function', 'Game.coastState exists');
    check(!!g.opennessAt, 'Game.opennessAt is wired');
    const c = g.coast;
    check(!!(c && c.seaAxisAt && c.shoreDistanceSmoothAt && c.waterDistanceSmoothAt),
      'coast adapter exposes the continuous accessors');

    /* Sample the real Game.coastState across the seed-22 flip cluster. */
    const L = g.track.length;
    const rows = [];
    for (let s = 1880; s <= 2160; s += 2) {
      const f = g.track.frameAt(s);
      const st = g.coastState({ s, right: f.flatRight });
      if (st) rows.push({ s, side: st.oceanSide, open: st.openness, shore: st.shoreDistance });
    }
    let maxStep = 0, signChanges = 0;
    for (let i = 1; i < rows.length; i++) {
      maxStep = Math.max(maxStep, Math.abs(rows[i].side - rows[i - 1].side));
      if (rows[i].side * rows[i - 1].side < 0) signChanges++;
    }
    out.wiring = {
      n: rows.length, maxStep: +maxStep.toFixed(4), signChanges,
      openMin: +Math.min(...rows.map(r => r.open)).toFixed(2),
      openMax: +Math.max(...rows.map(r => r.open)).toFixed(2),
      around: rows.filter(r => r.s >= 1970 && r.s <= 2030).map(r => [r.s, +r.side.toFixed(2)]),
    };
    check(maxStep < 0.1, `coastState side steps at most ${maxStep.toFixed(4)} per 2 m sample`);
    check(signChanges >= 1, `the axis crosses sign in the flip cluster (${signChanges} crossings)`);
    check(rows.every(r => r.open >= 0 && r.open <= 1), 'openness stays in [0,1]');

    /* Tunnel openness dip on the real generator. */
    const tr = [];
    for (let s = 5000; s <= 5260; s += 4) {
      const f = g.track.frameAt(s);
      const st = g.coastState({ s, right: f.flatRight });
      if (st) tr.push({ s, open: st.openness });
    }
    const minT = tr.reduce((a, b) => (b.open < a.open ? b : a), tr[0]);
    out.tunnel = { minOpen: +minT.open.toFixed(2), atS: minT.s };
    check(minT.open < 0.3, `tunnel section drives openness to ${minT.open.toFixed(2)} at s=${minT.s}`);

    /* Build the real audio graph in this page (autoplay unrestricted). */
    const ctx = await g.audio.start();
    out.audio = { state: g.audio.ctx ? g.audio.ctx.state : 'none', hasAmbience: !!g.audio.ambience };
    check(g.audio.ctx && g.audio.ctx.state === 'running', `real AudioContext state=${out.audio.state}`);

    /* Count nodes created by the live graph during the deterministic drive.
       Gear barks and impacts are event allocation; the ambience itself is
       fully pooled/pre-built, so this is a bounded count, not a growth curve. */
    const ac = g.audio.ctx;
    let created = 0;
    for (const m of ['createOscillator', 'createGain', 'createBiquadFilter',
      'createStereoPanner', 'createBufferSource', 'createConvolver']) {
      const orig = ac[m].bind(ac);
      ac[m] = (...a) => { created++; return orig(...a); };
    }

    /* Place the AI just before the flip cluster and step the real game. */
    g.begin();
    g.goTo(1850 / L);
    g.player.vx = 0; g.player.vy = 0; g.player.r = 0;
    g.autopilot(true, 0.92);
    const series = [];
    for (let i = 0; i < 14 * 120; i++) {
      g.step(1 / 120);
      if (i % 12 === 0) {
        series.push({
          t: +(i / 120).toFixed(2),
          s: +g.player.s.toFixed(0),
          v: +g.player.kmh.toFixed(0),
          side: +g.audio.ambience.side.toFixed(3),
          open: +g.audio.ambience.open.toFixed(3),
        });
      }
    }
    let maxSideJump = 0, sideSign = 0, prevSide = null;
    let startupJump = 0;
    for (const p of series) {
      if (prevSide !== null) {
        const d = Math.abs(p.side - prevSide);
        /* The first sample is taken after a single 1/120 step from the
           constructor's side=0, so its delta is the deliberate startup
           convergence, not a running transition; grade only t >= 0.5 s. */
        if (p.t < 0.5) startupJump = Math.max(startupJump, d);
        else maxSideJump = Math.max(maxSideJump, d);
        if (p.side * prevSide < 0 && p.t >= 0.5) sideSign++;
      }
      prevSide = p.side;
    }
    out.drive = {
      endS: +g.player.s.toFixed(0), speedEnd: series.at(-1).v,
      maxSideJump: +maxSideJump.toFixed(3), startupJump: +startupJump.toFixed(3),
      sideSign, created,
      series: series.filter((_, i) => i % 4 === 0),
    };
    check(g.player.s > 1980, `AI drove through the crossover: s ${1850} -> ${g.player.s.toFixed(0)}`);
    check(sideSign >= 1, `the shared ambience axis crossed sign during the drive (${sideSign})`);
    check(maxSideJump < 0.35, `ambience.side moves smoothly (max post-startup 0.1 s jump ${maxSideJump})`);
    check(created < 120, `node creations during 14 s of driving bounded at ${created} (event voices only)`);
    return out;
  }, SEED);

  console.log('\n  wiring across the flip cluster (seed ' + SEED + '):');
  console.log(`    samples ${report.wiring.n}  max per-2m side step ${report.wiring.maxStep}  sign crossings ${report.wiring.signChanges}`);
  console.log(`    openness range ${report.wiring.openMin}..${report.wiring.openMax}   tunnel min ${report.tunnel.minOpen} @s=${report.tunnel.atS}`);
  console.log('    side trace s:side around crossover: ' + report.wiring.around.map(([s, v]) => `${s}:${v}`).join('  '));
  console.log(`  audio context: ${report.audio.state}`);
  console.log(`  deterministic AI drive: s->${report.drive.endS} m, end ${report.drive.speedEnd} km/h,`
    + ` axis sign crossings ${report.drive.sideSign}, max 0.1s jump ${report.drive.maxSideJump}, nodes created ${report.drive.created}`);
  console.log('    sampled axis: ' + report.drive.series.map(p => `${p.t}s@${p.s}:${p.side}/${p.open}`).join('  '));
  for (const { c, m } of report.checks) if (!c) fail(m);

  if (errs.length) {
    console.log('\n─── page errors ───');
    [...new Set(errs)].slice(0, 15).forEach(e => console.log(' ', e));
    bad++;
  }
} catch (e) {
  console.error('\n✗ coastgame probe threw:', e && e.stack || e);
  bad++;
} finally {
  await browser.close().catch(() => {});
  srv.close();
}

console.log('');
if (bad) { console.log(`  ✗ coastgame: ${bad} problem(s)`); finish(1); }
console.log('  ✓ real bundle boots, coastState is continuous through the switch and tunnel,');
console.log('    the live audio graph follows the drive with no page errors.');
finish(0);
