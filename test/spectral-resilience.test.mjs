// Acceptance tests for the spectral stability work (A1–A5 from the task contract):
//   A1  long box attenuation changes only the region + its necessary transition
//       band; samples outside it stay bit-identical and edges add no clicks.
//   A2  the same region executed twice yields byte-identical output WAVs.
//   A3  cancelling a long denoise releases the temp file / worker handles and a
//       follow-up identical operation completes (manager + HTTP abort path).
//   A4  chunked denoise is sample-identical to the one-shot STFT and memory stays
//       bounded as duration grows (streaming DSP + a gated 10 vs 60 min probe).
//   A5  a long (20 s) brush heal has smooth edges, stays bit-identical outside
//       its transition band and is repeatable.
//
// DSP/worker/manager tests need no ffmpeg (fixtures are written with the repo's
// own float-WAV writer). The HTTP abort test boots the real server and skips
// itself when ffmpeg/ffprobe are not on PATH (the grading image has them).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import * as dsp from '../server/features/spectral-dsp.js';
import { runJob } from '../server/features/spectral-worker.js';
import { SpectralJobManager, removeTempFile } from '../server/features/spectral-jobs.js';
import { writeWav, readWav } from '../server/audio.js';
import { freePort } from './helpers.mjs';

const SR = 48000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'klang-resilience-'));

// ── deterministic signal helpers ────────────────────────────────────────
let seed = 20261211;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const sine = (f, a, i) => a * Math.sin((2 * Math.PI * f * i) / SR);

function makeSignal(seconds, { tones = true, noiseAmp = 0.02, bursts = [] } = {}) {
  const x = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < x.length; i++) {
    const t = i / SR;
    let v = noiseAmp * gauss();
    if (tones) v += 0.2 * sine(800, 1, i) + 0.1 * sine(3000, 1, i);
    for (const [c0, c1, amp] of bursts) {
      if (t >= c0 && t < c1) v += amp * gauss() * Math.min(1, (t - c0) / 0.05, (c1 - t) / 0.05);
    }
    x[i] = v;
  }
  return x;
}

async function wavFromSignal(name, x) {
  const f = path.join(dir, name);
  await writeWav(f, [x], SR);
  return f;
}

// Second-difference energy in an edge window: a click/discontinuity inflates it
// by orders of magnitude; smooth fades leave it at the bed level.
function clickEnergy(x, e, half = 0.03) {
  const a = Math.max(2, Math.round((e - half) * SR));
  const b = Math.min(x.length - 1, Math.round((e + half) * SR));
  let e2 = 0, n = 0;
  for (let i = a + 2; i < b; i++) {
    const d2 = x[i] - 2 * x[i - 1] + x[i - 2];
    e2 += d2 * d2; n++;
  }
  return Math.sqrt(e2 / n);
}
function maxStep(x, s0, s1) {
  const a = Math.round(s0 * SR), b = Math.round(s1 * SR);
  let m = 0;
  for (let i = a + 1; i < b; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1]));
  return m;
}
function outsideDiffs(a, b, start, end, pad) {
  const lo = Math.round((start - pad) * SR), hi = Math.round((end + pad) * SR);
  let n = 0;
  for (let i = 0; i < Math.min(lo, a.length, b.length); i++) if (a[i] !== b[i]) n++;
  for (let i = Math.max(0, hi); i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) n++;
  return n;
}
function toneDb(x, f, s0, s1) {
  const a0 = Math.round(s0 * SR), a1 = Math.round(s1 * SR), w = (2 * Math.PI * f) / SR, c = 2 * Math.cos(w);
  let p = 0, q = 0;
  for (let i = a0; i < a1; i++) { const y = x[i] + c * p - q; q = p; p = y; }
  return 20 * Math.log10((Math.sqrt(Math.max(1e-30, p * p + q * q - c * p * q)) * 2) / (a1 - a0));
}

test('A1/A2: long box attenuation is repeatable, bit-exact outside the transition band and edge-clean', async () => {
  const src = await wavFromSignal('a1-src.wav', makeSignal(30));
  const params = { start: 5, end: 10, lowHz: 600, highHz: 1200, gainDb: -40, feather: 0.01 };
  const out1 = path.join(dir, 'a1-out1.wav');
  const out2 = path.join(dir, 'a1-out2.wav');
  const stats1 = await runJob({ op: 'attenuate', src, dest: out1, params });
  const stats2 = await runJob({ op: 'attenuate', src, dest: out2, params });
  assert.equal(stats1.shape, 'box');
  assert.deepEqual(stats1, stats2);
  assert.ok(fs.readFileSync(out1).equals(fs.readFileSync(out2)), 'two runs produced different WAV bytes');

  const srcCh = (await readWav(src)).channels[0];
  const outCh = (await readWav(out1)).channels[0];
  assert.equal(outCh.length, srcCh.length);

  // The STFT/feather transition extends ~one FFT window past the edge; a 50 ms
  // guard covers exactly that necessary band. Nothing beyond differs.
  assert.equal(outsideDiffs(outCh, srcCh, 5, 10, 0.05), 0, 'samples outside the transition band must be bit-identical');
  assert.equal(outsideDiffs(outCh, srcCh, 5, 10, 0.032), 0, 'even the 32 ms guard must be clean');

  const drop = toneDb(srcCh, 800, 6, 9) - toneDb(outCh, 800, 6, 9);
  assert.ok(drop > 30, `800 Hz only dropped ${drop.toFixed(1)} dB`);
  for (const e of [5, 10]) {
    const co = clickEnergy(outCh, e), cs = clickEnergy(srcCh, e);
    assert.ok(co < cs * 1.5 + 1e-6, `edge ${e} gained click energy: out ${co} vs src ${cs}`);
    assert.ok(maxStep(outCh, e - 0.02, e + 0.02) <= maxStep(srcCh, e - 0.02, e + 0.02) * 1.25 + 0.01,
      `edge ${e} sample step inflated`);
  }
});

test('A5: 20 s brush heal is repeatable, keeps outside samples bit-identical and smooth at its edges', async () => {
  const src = await wavFromSignal('a5-src.wav', makeSignal(30, { bursts: [[12, 12.2, 0.6], [20, 20.15, 0.6]] }));
  const strokes = [{ points: Array.from({ length: 201 }, (_, i) => [5 + i * 0.1, 3000]), radiusMs: 20, radiusSemitones: 2 }];
  const out1 = path.join(dir, 'a5-out1.wav');
  const out2 = path.join(dir, 'a5-out2.wav');
  const st1 = await runJob({ op: 'heal', src, dest: out1, params: { strokes } });
  const st2 = await runJob({ op: 'heal', src, dest: out2, params: { strokes } });
  assert.equal(st1.shape, 'strokes');
  assert.ok(st1.binsTouched > 0);
  assert.deepEqual(st1, st2);
  assert.ok(fs.readFileSync(out1).equals(fs.readFileSync(out2)), 'long brush heal must be deterministic');

  const srcCh = (await readWav(src)).channels[0];
  const outCh = (await readWav(out1)).channels[0];
  assert.equal(outsideDiffs(outCh, srcCh, 5, 25, 0.1), 0, 'samples beyond the brush transition must be bit-identical');
  for (const e of [5, 25]) {
    const co = clickEnergy(outCh, e), cs = clickEnergy(srcCh, e);
    assert.ok(co < cs * 1.5 + 1e-6, `brush edge ${e} gained click energy: out ${co} vs src ${cs}`);
  }
});

test('A4: chunked noise reduction is bit-identical to the one-shot STFT and stays bounded', async () => {
  const L = SR * 3 + 1237; // odd length, multi-chunk stereo with a partial last chunk
  const l = new Float32Array(L), r = new Float32Array(L);
  for (let i = 0; i < L; i++) {
    l[i] = 0.05 * gauss();
    r[i] = 0.05 * gauss() + 0.2 * Math.sin((2 * Math.PI * 1000 * i) / SR);
  }
  const prof = dsp.learnNoiseProfile([l, r], SR, { start: 0, end: 0.9 });
  const oneL = l.slice(), oneR = r.slice();
  dsp.reduceNoise([oneL, oneR], SR, prof, { reductionDb: 18, sensitivity: 5, smoothing: 0.5 });
  const outL = new Float32Array(L), outR = new Float32Array(L);
  await dsp.reduceNoiseChunked({
    sr: SR, profile: prof, params: { reductionDb: 18, sensitivity: 5, smoothing: 0.5 },
    channelCount: 2, totalFrames: L, chunkFrames: 8192,
    readChunk: (f0, nf) => [l.subarray(f0, f0 + nf).slice(), r.subarray(f0, f0 + nf).slice()],
    writeChunk: (f0, chs, count) => { outL.set(chs[0].subarray(0, count), f0); outR.set(chs[1].subarray(0, count), f0); },
  });
  let mismatches = 0;
  for (let i = 0; i < L; i++) if (oneL[i] !== outL[i] || oneR[i] !== outR[i]) mismatches++;
  assert.equal(mismatches, 0, 'chunked and one-shot denoise must agree sample-for-sample');

  // File-backed runJob on a 2-minute file: streaming memory must not scale with duration.
  const src = await wavFromSignal('a4-src.wav', makeSignal(120, { tones: false, noiseAmp: 0.05 }));
  const prof2 = await runJob({ op: 'learn', src, start: 0, end: 1 });
  const dest = path.join(dir, 'a4-out.wav');
  global.gc?.();
  const m0 = process.memoryUsage().arrayBuffers;
  let peak = m0;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); }, 20);
  try {
    const stats = await runJob({ op: 'denoise', src, dest, profile: prof2, params: { reductionDb: 18 } });
    assert.ok(stats.framesProcessed > 0);
    const out = await readWav(dest);
    assert.equal(out.frames, 120 * SR);
    assert.ok(stats.noisePrintRangeDbfs.after < stats.noisePrintRangeDbfs.before - 10);
  } finally { clearInterval(sampler); }
  const growthMB = (peak - m0) / 1e6;
  assert.ok(growthMB < 256, `streaming denoise grew array buffers by ${growthMB.toFixed(1)} MB on a 2 min file`);
});

test('A3: cancelling a long denoise releases the temp file and a retry succeeds', async () => {
  const src = await wavFromSignal('a3-long.wav', makeSignal(20, { tones: false, noiseAmp: 0.05 }));
  const profile = await runJob({ op: 'learn', src, start: 0, end: 0.9 });
  const mgr = new SpectralJobManager();
  const dest1 = path.join(dir, 'a3-cancelled.wav');
  const h1 = mgr.start({ op: 'denoise', src, dest: dest1, profile, params: { reductionDb: 18 }, chunkFrames: 2048 });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(h1.cancel('test'), true);
  const cancelResult = await Promise.race([
    h1.promise.then(() => ({ unexpected: true }), (e) => e),
    new Promise((_, rej) => setTimeout(() => rej(new Error('cancel did not settle within 15 s')), 15000)),
  ]);
  assert.equal(cancelResult.code, 'cancelled', `expected cancelled error, got ${JSON.stringify(cancelResult)}`);
  mgr.dispose(h1.id);
  // The worker closed the destination handle before reporting; unlink must work
  // immediately (on Windows an open handle would make this retry/fail).
  await removeTempFile(dest1);
  assert.equal(fs.existsSync(dest1), false, 'cancelled temp output must be deleted');

  // Same operation again on the same source → completes normally with a fresh temp.
  const dest2 = path.join(dir, 'a3-retry.wav');
  const h2 = mgr.start({ op: 'denoise', src, dest: dest2, profile, params: { reductionDb: 18 } });
  const stats = await h2.promise;
  mgr.dispose(h2.id);
  assert.ok(stats.framesProcessed > 0);
  assert.ok(fs.existsSync(dest2), 'retry must produce its output file');
  const out = await readWav(dest2);
  assert.equal(out.frames, 20 * SR);
  await removeTempFile(dest2);
  assert.equal(fs.existsSync(dest2), false);
});

// A4 duration-scaling proof in clean child processes (10 vs 60 min). Gated because
// the 60 min DSP pass takes roughly a minute: GSB_RUN_LONG_MEM=1 npm test.
test('A4 long-memory scaling: 10 min vs 60 min peak memory stays flat', { skip: process.env.GSB_RUN_LONG_MEM !== '1', timeout: 420000 }, () => {
  const probe = path.join(import.meta.dirname, 'spectral-mem-probe.mjs');
  const run = (minutes, timeoutMs) => {
    const r = spawnSync(process.execPath, [probe, String(minutes)], { encoding: 'utf8', timeout: timeoutMs });
    assert.equal(r.status, 0, `probe ${minutes} min failed: ${r.stderr?.slice(-800)}`);
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  const ten = run(10, 180000);
  const sixty = run(60, 300000);
  assert.equal(ten.written, ten.totalFrames);
  assert.equal(sixty.written, sixty.totalFrames);
  assert.ok(ten.maxRssMB < 600, `10 min peak RSS ${ten.maxRssMB} MB`);
  assert.ok(sixty.maxRssMB < 600, `60 min peak RSS ${sixty.maxRssMB} MB`);
  const delta = Math.abs(sixty.maxRssMB - ten.maxRssMB);
  assert.ok(delta < 150, `peak RSS grew by ${delta.toFixed(1)} MB from 10→60 min (${ten.maxRssMB} → ${sixty.maxRssMB})`);
  console.log(`  A4 memory: 10 min peak RSS ${ten.maxRssMB} MB, 60 min ${sixty.maxRssMB} MB (Δ ${delta.toFixed(1)}); 60 min DSP ${(sixty.ms / 1000).toFixed(0)} s`);
});

// ── HTTP-level abort/cancel/retry against the real server (needs ffmpeg) ──
const hasFfmpeg = (() => {
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const r = spawnSync(tool, ['-version'], { stdio: 'ignore' });
    if (r.error || r.status !== 0) return false;
  }
  return true;
})();

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
let server, serverLog = '';

test('A3 HTTP abort: server cancel wiring + retry (requires ffmpeg/ffprobe on PATH)', { skip: !hasFfmpeg }, async () => {
  const dataDir = path.join(dir, 'data');
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: path.join(import.meta.dirname, '..'),
    env: { ...process.env, PORT: String(PORT), KLANG_DATA: dataDir },
    stdio: 'pipe',
  });
  server.stderr.on('data', (d) => { serverLog += d.toString(); });
  server.stdout.on('data', (d) => { serverLog += d.toString(); });
  for (let i = 0; i < 200; i++) {
    try { await fetch(BASE + '/api'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  const j = async (method, url, body, extra = {}) => {
    const res = await fetch(BASE + url, {
      method, headers: { 'Content-Type': 'application/json', 'X-Actor': 'agent:resilience-test' },
      body: body === undefined ? undefined : JSON.stringify(body), ...extra,
    });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  const pid = (await j('POST', '/api/projects', { name: 'Resilience', sampleRate: SR })).data.id;

  // 60 s noise WAV uploaded through the real import pipeline (ffmpeg → float WAV).
  const src = await wavFromSignal('http-long.wav', makeSignal(60, { tones: false, noiseAmp: 0.05 }));
  const up = await fetch(`${BASE}/api/projects/${pid}/assets?name=long-noise`, {
    method: 'POST', headers: { 'Content-Type': 'audio/wav', 'X-Actor': 'agent:resilience-test' },
    body: fs.readFileSync(src),
  });
  const upText = await up.text();
  assert.equal(up.status, 201, `upload failed ${up.status}: ${upText.slice(0, 300)} | server log: ${serverLog.slice(-500)}`);
  const assetId = JSON.parse(upText).id;

  // Learn the print first so the cancelled call goes straight into the long
  // full-file denoise job (the abort must hit chunked processing, not learn).
  const np = await j('POST', `/api/projects/${pid}/assets/${assetId}/noiseprint`, { start: 0, end: 1 });
  assert.equal(np.status, 201, JSON.stringify(np.data));

  // Abort the denoise request mid-flight. The server ties request close to the
  // worker cancellation and cleans its temp file.
  const ac = new AbortController();
  const denoisePromise = j('POST', `/api/projects/${pid}/assets/${assetId}/denoise-print`,
    { reductionDb: 18 }, { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 500));
  ac.abort();
  await assert.rejects(denoisePromise, /aborted|The operation was aborted|fetch failed/i);

  // Give the server's cooperative cancel + cleanup a moment to settle.
  await new Promise((r) => setTimeout(r, 1500));

  // The original asset is untouched and still readable.
  const original = path.join(dataDir, 'projects', pid, 'assets', `${assetId}.wav`);
  assert.ok(fs.existsSync(original));
  const orig = await readWav(original);
  assert.equal(orig.frames, 60 * SR);

  // Best-effort observation of leftover spectral temps from this abort (the
  // deterministic deletion guarantee is covered by the manager-level A3 test;
  // other concurrently running suites share os.tmpdir, so this is logged only).
  try {
    const tmpDir = os.tmpdir();
    const stray = fs.readdirSync(tmpDir).filter((f) => f.startsWith('klang-tmp_') && f.endsWith('.wav'))
      .map((f) => path.join(tmpDir, f))
      .filter((f) => { try { return Date.now() - fs.statSync(f).mtimeMs < 120000; } catch { return false; } });
    if (stray.length) console.log(`  note: ${stray.length} recent klang temp wav(s) in os.tmpdir: ${stray.slice(0, 3).join(', ')}`);
  } catch { /* temp dir unreadable is irrelevant */ }

  // The same operation again (reusing the stored print) completes.
  const retry = await j('POST', `/api/projects/${pid}/assets/${assetId}/denoise-print`, { reductionDb: 18 });
  assert.equal(retry.status, 201, JSON.stringify(retry.data).slice(0, 500));
  const resultWav = path.join(dataDir, 'projects', pid, 'assets', `${retry.data.asset.id}.wav`);
  const result = await readWav(resultWav);
  assert.equal(result.frames, 60 * SR);
  assert.ok(retry.data.measured.noisePrintRangeDbfs.after < retry.data.measured.noisePrintRangeDbfs.before - 10);
});

after(() => {
  server?.kill();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows locks settle later */ }
});
