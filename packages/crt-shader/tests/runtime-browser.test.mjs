import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { build } = require('esbuild');
const { chromium } = require('playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const origin = process.env.CRT_TEST_ORIGIN || 'http://127.0.0.1:8767';

async function runtimePage(t) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./runtime-fixture.js', import.meta.url))],
    absWorkingDir: root, bundle: true, write: false, platform: 'browser', format: 'iife',
    nodePaths: (process.env.NODE_PATH || '').split(':').filter(Boolean),
  });
  const browser = await chromium.launch({ headless: true, channel: process.env.CRT_TEST_BROWSER_CHANNEL || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  t.after(() => assert.deepEqual(pageErrors, []));
  await page.route(`${origin}/runtime-fixture.html`, route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><script src="/runtime-fixture.bundle.js"></script>',
  }));
  await page.route(`${origin}/runtime-fixture.bundle.js`, route => route.fulfill({
    contentType: 'text/javascript', body: result.outputFiles[0].text,
  }));
  await page.goto(`${origin}/runtime-fixture.html`);
  await page.waitForFunction(() => !!window.runtimeFixture);
  return page;
}

test('a superseded request never paints; only the newest request for a canvas takes effect', async t => {
  const page = await runtimePage(t);
  const result = await page.evaluate(() => window.runtimeFixture.latestWins());
  assert.deepEqual(result.outcomes, ['AbortError', 'AbortError', 'AbortError', 'AbortError', 'resolved']);
  assert.ok(result.paintsMatchLatest, 'the canvas shows exactly its last request');
  assert.equal(result.queued, 0);
});

test('an aborted request ends before painting and the canvas renders again on reopen', async t => {
  const page = await runtimePage(t);
  const result = await page.evaluate(() => window.runtimeFixture.cancelBeforePaint());
  assert.equal(result.outcome, 'AbortError');
  assert.ok(result.untouched, 'a cancelled request leaves the canvas unpainted');
  assert.ok(result.reopens, 'the same canvas still renders after cancellation');
  assert.equal(result.queued, 0);
});

test('a pre-aborted request still supersedes the request it replaces', async t => {
  const page = await runtimePage(t);
  const result = await page.evaluate(() => window.runtimeFixture.preAbortedSupersedes());
  assert.equal(result.first, 'AbortError', 'the replaced request is cancelled');
  assert.equal(result.second, 'AbortError');
  assert.equal(result.queued, 0);
});

test('an invalid newer request also supersedes, so the older pending paint never lands', async t => {
  const page = await runtimePage(t);
  const result = await page.evaluate(() => window.runtimeFixture.invalidSupersedes());
  assert.equal(result.first, 'AbortError', 'the replaced request is cancelled');
  assert.equal(result.second, 'RangeError', 'an unknown preset rejects');
  assert.ok(result.staleSuppressed, 'the superseded request does not paint');
  assert.equal(result.queued, 0);
});

test('settings-only updates repaint without re-uploading the source image', async t => {
  const page = await runtimePage(t);
  const result = await page.evaluate(() => window.runtimeFixture.settingsReuseUpload());
  assert.equal(result.uploadsAfterTuning, 0, 'parameter changes reuse the uploaded texture');
  assert.equal(result.uploadsAfterImage, 1, 'only a new image is uploaded again');
  assert.ok(result.repainted, 'parameter changes still change the picture');
});

test('mixed rapid switching and closes end with last-request frames and blank closed canvases', async t => {
  const page = await runtimePage(t);
  const result = await page.evaluate(() => window.runtimeFixture.mixedSwitchAndClose());
  assert.deepEqual(result.errors, []);
  assert.equal(result.queued, 0);
  for (const entry of result.verdict) {
    if (entry.open) assert.ok(entry.match, `canvas ${entry.index} shows its final request`);
    else assert.ok(entry.blank, `closed canvas ${entry.index} is not repainted`);
  }
});

test('repeated work grows linearly and retained caches stay inside their budgets', async t => {
  const page = await runtimePage(t);
  const result = await page.evaluate(() => window.runtimeFixture.linearWork());
  assert.ok(result.linear, `second run repeats the same work: ${JSON.stringify(result)}`);
  assert.ok(result.within, `retained bytes stay bounded: ${JSON.stringify(result.second)}`);
});

test('disposing cancels every queued job with no errors or dangling waits', async t => {
  const page = await runtimePage(t);
  const result = await page.evaluate(() => window.runtimeFixture.disposeCancels());
  assert.ok(result.outcomes.every(name => name === 'AbortError' || name === 'resolved'));
  assert.ok(result.outcomes.includes('AbortError'));
  assert.ok(result.allBlank, 'no queued canvas is painted after dispose');
  assert.equal(result.queued, 0);
});
