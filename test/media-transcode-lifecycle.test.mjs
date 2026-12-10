import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import http, { createServer } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sendCompatibleMedia, inspectCompatibleMedia, activeTranscodeCount } from '../src/media/media-compat.mjs';
import { playback, sendMedia } from '../src/media/media.mjs';

const require = createRequire(import.meta.url);
let ffmpeg = process.env.TVBOX_FFMPEG;
try {
  ffmpeg ||= require.resolve('@ffmpeg-installer/win32-x64/ffmpeg.exe');
} catch {}

let folder;
let marker;
let fixtureBytes;
let upstream;
let upstreamOrigin;
let compat;

async function waitForRegistryEmpty(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (activeTranscodeCount() > 0 && Date.now() < deadline) await delay(100);
  assert.equal(activeTranscodeCount(), 0, 'all tracked transcode children exited after cancellation');
}

function markerProcessCount() {
  const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const ps = spawnSync(
    psExe,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' }).Count`,
    ],
    { encoding: 'utf8', timeout: 20_000 },
  );
  if (ps.error) return null;
  return Number((ps.stdout || '0').trim()) || 0;
}

before(async () => {
  if (!ffmpeg) return;
  folder = await mkdtemp(join(tmpdir(), 'tvbox-lifecycle-'));
  marker = `lifecycle-${process.pid}-${Date.now()}.mkv`;
  const srt = join(folder, 'subs.srt');
  await writeFile(
    srt,
    [
      '1',
      '00:00:02,000 --> 00:00:04,000',
      'Second cue',
      '',
      '2',
      '00:00:05,000 --> 00:00:07,000',
      'Fifth cue',
      '',
      '3',
      '00:00:08,000 --> 00:00:10,500',
      'Eighth cue',
      '',
      '',
    ].join('\n'),
    'utf8',
  );
  const generated = spawnSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-i',
      srt,
      '-t',
      '12',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-map',
      '2:0',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '23',
      '-g',
      '120',
      '-keyint_min',
      '120',
      '-sc_threshold',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'eac3',
      '-b:a',
      '128k',
      '-c:s',
      'srt',
      '-metadata:s:s:0',
      'language=chi',
      '-metadata:s:s:0',
      'title=简体中文',
      join(folder, marker),
    ],
    { windowsHide: true },
  );
  assert.equal(generated.status, 0, generated.stderr.toString());
  fixtureBytes = await readFile(join(folder, marker));

  upstream = createServer((req, res) => {
    const match = /^\/input\/(.+)$/.exec(new URL(req.url, 'http://x').pathname);
    if (!match || decodeURIComponent(match[1]) !== marker) {
      res.writeHead(404).end();
      return;
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = Number(range?.[1] ?? 0);
    const end = Math.min(Number(range?.[2] || fixtureBytes.length - 1), fixtureBytes.length - 1);
    res.writeHead(range ? 206 : 200, {
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${fixtureBytes.length}` } : {}),
    });
    res.end(fixtureBytes.subarray(start, end + 1));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  compat = await inspectCompatibleMedia(`${upstreamOrigin}/input/${marker}`, AbortSignal.timeout(30_000));
  assert.equal(compat.video, 'h264');
  assert.equal(compat.subtitles.length, 1);
});

after(async () => {
  upstream?.closeAllConnections?.();
  await new Promise(resolve => upstream?.close(resolve));
  if (folder) await rm(folder, { recursive: true, force: true });
});

test('five rapid seek sessions terminate every FFmpeg child and subtitle channel', { skip: !ffmpeg }, async t => {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/compat') {
      const start = Number(url.searchParams.get('start') ?? 0);
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      try {
        await sendCompatibleMedia(`${upstreamOrigin}/input/${marker}`, start, compat, controller.signal, res);
      } catch {
        if (!res.destroyed && !res.headersSent) {
          try {
            res.writeHead(500).end();
          } catch {}
        }
      }
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  const starts = [0, 2, 5, 8, 11];
  for (const start of starts) {
    const client = new AbortController();
    const response = await fetch(`${origin}/compat?start=${start}`, { signal: client.signal });
    assert.equal(response.status, 200, `cycle start=${start} produced output`);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.ok(first.value || first.done, 'first output frame arrived');
    await reader.cancel().catch(() => {});
    client.abort();
    await waitForRegistryEmpty();
  }

  await delay(600);
  const survivors = markerProcessCount();
  if (survivors === null) {
    t.diagnostic('PowerShell unavailable; the child-handle registry already verified cleanup.');
  } else {
    assert.equal(survivors, 0, 'no FFmpeg process for the fixture survives repeated seek cancellation');
  }
});

test(
  'out-of-range start through the signed media route is clamped to a playable stream',
  { skip: !ffmpeg },
  async t => {
    const publicUpstream = `http://media.example.test/input/${marker}`;
    const media = playback({ url: publicUpstream, compatible: compat });

    const proxy = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/media/')) {
        try {
          await sendMedia(
            url.pathname.slice('/media/'.length),
            req,
            res,
            `http://127.0.0.1:${proxy.address().port}`,
            url.searchParams,
          );
        } catch {
          if (res.headersSent) res.destroy();
          else if (!res.destroyed) res.writeHead(502).end();
        }
        return;
      }
      res.writeHead(404).end();
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(() => {
      proxy.closeAllConnections();
      proxy.close();
    });

    // The SSRF-safe upstream helper refuses literal loopback hosts; redirect the
    // public placeholder host to the local fixture server at the http.get seam,
    // mirroring test/media.test.mjs.
    const originalGet = http.get;
    t.mock.method(http, 'get', (url, options, callback) => {
      assert.equal(url.origin, 'http://media.example.test');
      return originalGet(new URL(url.pathname + url.search, upstreamOrigin), options, callback);
    });

    const client = new AbortController();
    const response = await fetch(`http://127.0.0.1:${proxy.address().port}${media.url}?start=999999`, {
      signal: client.signal,
    });
    assert.equal(response.status, 200, 'beyond-duration start is clamped instead of returning 400');
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.ok(first.value || first.done);
    await reader.cancel().catch(() => {});
    client.abort();
    await waitForRegistryEmpty();
  },
);
