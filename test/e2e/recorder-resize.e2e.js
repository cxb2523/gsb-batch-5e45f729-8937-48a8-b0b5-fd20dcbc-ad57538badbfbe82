// Focused browser probe for the recording requirements:
// - A1/A5: resize the window and change devicePixelRatio several times while a
//   recorder samples the real canvas; the exported GIF keeps its opening logical
//   screen, every frame has that size, decodes in the browser and stays compact.
// - A2/A3: concurrent and repeated stop triggers through the real App produce exactly
//   one result and one set of download links; closing recycles the object URLs.
// Run with `npm run test:e2e` (or directly: node --test test/e2e/recorder-resize.e2e.js).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chromium } from "playwright-core";
import { startServer } from "../../scripts/serve.js";

/** @typedef {import('playwright-core').Page} Page */
/** @typedef {import('playwright-core').Browser} Browser */
/** @typedef {import('playwright-core').BrowserContext} BrowserContext */

/** @type {{ url: string, close: () => Promise<void> }} */
let server;
/** @type {Browser} */
let browser;

async function launchBrowser() {
	try {
		return await chromium.launch({ args: ["--js-flags=--expose-gc"] });
	} catch {
		return chromium.launch({ channel: "chrome", args: ["--js-flags=--expose-gc"] });
	}
}

before(async () => {
	server = await startServer({ port: 0 });
	browser = await launchBrowser();
});

after(async () => {
	await browser?.close();
	await server?.close();
});

/**
 * @param {import('playwright-core').BrowserContextOptions} [options]
 */
async function openApp(options) {
	const context = await browser.newContext(options);
	const page = await context.newPage();
	/** @type {string[]} */
	const errors = [];
	page.on("pageerror", (e) => errors.push(e.message.slice(0, 300)));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(m.text().slice(0, 300));
	});
	await page.goto(server.url);
	await page.waitForFunction(
		() => /** @type {any} */ (window).nbody?.client.bodies.length > 0,
		null,
		{ timeout: 15000 },
	);
	return { page, context, errors };
}

/**
 * Walks a GIF container just enough to report the logical screen and every image
 * descriptor's size (no LZW decode; pixel correctness is covered by unit tests and by
 * the browser's own Image decoder in the page).
 *
 * @param {Uint8Array} b
 * @returns {{ width: number, height: number, frames: { width: number, height: number }[] }}
 */
function inspectGif(b) {
	let p = 0;
	const u8 = () => b[p++];
	const u16 = () => u8() | (u8() << 8);
	assert.equal(String.fromCharCode(...b.subarray(0, 6)), "GIF89a");
	p = 6;
	const width = u16();
	const height = u16();
	const packed = u8();
	u8(); // background index
	u8(); // pixel aspect
	const tableEntries = 2 << (packed & 7);
	p += tableEntries * 3;
	/** @type {{ width: number, height: number }[]} */
	const frames = [];
	for (;;) {
		const introducer = u8();
		if (introducer === 0x3b) break;
		if (introducer === 0x21) {
			const label = u8();
			if (label === 0xf9) {
				assert.equal(u8(), 4);
				p += 4; // packed + delay + transparent index
				assert.equal(u8(), 0, "GCE terminator");
			} else {
				const first = u8(); // block size (11 for application extensions)
				p += first;
				for (let size = u8(); size !== 0; size = u8()) p += size;
			}
		} else if (introducer === 0x2c) {
			u16(); // left
			u16(); // top
			const w = u16();
			const h = u16();
			u8(); // packed (no local table expected)
			u8(); // LZW minimum code size
			frames.push({ width: w, height: h });
			for (let size = u8(); size !== 0; size = u8()) p += size;
		} else {
			throw new Error(`unknown GIF block 0x${introducer.toString(16)} at ${p - 1}`);
		}
	}
	return { width, height, frames };
}

/**
 * Runs `n` manually-timed samples against the page's standalone probe recorder.
 *
 * @param {Page} page
 * @param {number} n
 * @returns {Promise<number[]>} Per-call milliseconds.
 */
async function sampleBatch(page, n) {
	return page.evaluate(async (count) => {
		const rec = /** @type {any} */ (window).__probe;
		/** @type {number[]} */
		const times = [];
		for (let f = 0; f < count; f++) {
			const t0 = performance.now();
			rec.captureFrame(performance.now());
			times.push(performance.now() - t0);
			await new Promise((resolve) => setTimeout(resolve, 105));
		}
		return times;
	}, n);
}

describe("recording resize and stop races", () => {
	it("keeps one fixed, proportionate, playable GIF through resize and DPR changes", async () => {
		const { page, context, errors } = await openApp({ viewport: { width: 900, height: 600 } });
		try {
			// A standalone Recorder on the real canvas: the app's own recorder stays idle,
			// so the rAF loop cannot double-sample this probe.
			const initial = await page.evaluate(async () => {
				const { Recorder } = await import(`${location.origin}/src/ui/recorder.js`);
				const app = /** @type {any} */ (window).nbody;
				const w = /** @type {any} */ (window);
				const rec = new Recorder();
				w.__probe = rec;
				rec.start(app.renderer.canvas, [13, 15, 20]);
				w.__fixedSize = rec.gifSize;
				return {
					gifSize: rec.gifSize,
					canvas: { w: app.renderer.canvas.width, h: app.renderer.canvas.height },
				};
			});
			assert.deepEqual(initial.gifSize, { width: 480, height: 320 });
			assert.equal(initial.canvas.w, 900); // headless DPR defaults to 1

			/** @type {number[]} */
			const times = [];
			times.push(...(await sampleBatch(page, 12)));

			await page.setViewportSize({ width: 520, height: 400 });
			await page.waitForTimeout(350); // ResizeObserver + renderer.resize
			times.push(...(await sampleBatch(page, 12)));

			// A device-pixel-ratio change without a CSS size change: the backing store doubles.
			await page.evaluate(() => {
				Object.defineProperty(window, "devicePixelRatio", {
					configurable: true,
					get: () => 2,
				});
				window.dispatchEvent(new Event("resize"));
			});
			await page.waitForTimeout(350);
			const dprCanvas = await page.evaluate(() => {
				const c = /** @type {any} */ (window).nbody.renderer.canvas;
				return { w: c.width, h: c.height };
			});
			assert.equal(dprCanvas.w, 1040, "DPR 2 doubles the backing width at 520 CSS px");
			times.push(...(await sampleBatch(page, 12)));

			await page.setViewportSize({ width: 1000, height: 500 }); // wide, different aspect
			await page.waitForTimeout(350);
			times.push(...(await sampleBatch(page, 12)));

			await page.setViewportSize({ width: 700, height: 900 }); // portrait
			await page.waitForTimeout(350);
			times.push(...(await sampleBatch(page, 12)));

			const result = await page.evaluate(async () => {
				const rec = /** @type {any} */ (window).__probe;
				const fixedSize = /** @type {any} */ (window).__fixedSize;
				const recording = await rec.stop();
				// The browser's own GIF decoder must accept the finished file.
				const url = URL.createObjectURL(recording.gif);
				const img = new Image();
				img.src = url;
				await img.decode();
				const bytes = new Uint8Array(await recording.gif.arrayBuffer());
				let binary = "";
				const CHUNK = 0x4000;
				for (let i = 0; i < bytes.length; i += CHUNK) {
					binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + CHUNK)));
				}
				URL.revokeObjectURL(url);
				return {
					fixedSize,
					natural: { width: img.naturalWidth, height: img.naturalHeight },
					seconds: recording.seconds,
					gifBytes: recording.gif.size,
					b64: btoa(binary),
				};
			});

			assert.deepEqual(result.fixedSize, { width: 480, height: 320 });
			assert.deepEqual(
				result.natural,
				{ width: 480, height: 320 },
				"browser decodes the fixed screen",
			);

			const bytes = Uint8Array.from(atob(result.b64), (c) => c.charCodeAt(0));
			const gif = inspectGif(bytes);
			assert.equal(gif.width, 480);
			assert.equal(gif.height, 320);
			assert.equal(
				gif.frames.length,
				60,
				`expected 60 sampled frames, got ${gif.frames.length}`,
			);
			for (const frame of gif.frames) {
				assert.deepEqual(
					frame,
					{ width: 480, height: 320 },
					"every frame shares the fixed screen",
				);
			}

			const avgBytesPerFrame = result.gifBytes / gif.frames.length;
			assert.ok(
				avgBytesPerFrame < 80_000,
				`GIF bloated: ${avgBytesPerFrame.toFixed(0)} avg bytes/frame`,
			);
			assert.ok(result.gifBytes < 20 * 1024 * 1024, "under the encoder's byte cap");

			const sorted = [...times].sort((a, b) => a - b);
			const median = sorted[Math.floor(sorted.length / 2)];
			const p95 = sorted[Math.floor(sorted.length * 0.95)];
			console.log(
				`[recorder-resize] ${gif.frames.length} frames, ${(result.gifBytes / 1024).toFixed(0)} KB, ` +
					`capture+encode ms best=${sorted[0].toFixed(1)} median=${median.toFixed(1)} p95=${p95.toFixed(1)} max=${sorted.at(-1)?.toFixed(1)}`,
			);
			// The strict encoder-only 50 ms budget is asserted deterministically in
			// test/gif.test.js; here the whole sample path must stay interactive.
			assert.ok(median < 50, `median capture frame ${median.toFixed(1)} ms`);
			assert.ok(p95 < 200, `p95 capture frame ${p95.toFixed(1)} ms`);
			assert.deepEqual(errors, []);
		} finally {
			await context.close();
		}
	});

	it("coalesces concurrent and repeated stops into one result and recycles URLs", async () => {
		const { page, context, errors } = await openApp({ viewport: { width: 800, height: 600 } });
		try {
			await page.keyboard.press("v");
			assert.ok(await page.locator("#rec-indicator").isVisible());
			await page.waitForTimeout(900);

			// Three stop triggers in one synchronous tick (manual stop + time limit +
			// a second press modelled together): exactly one finish must win.
			const race = await page.evaluate(async () => {
				const app = /** @type {any} */ (window).nbody;
				await Promise.all([
					app.toggleRecording(),
					app.toggleRecording(),
					app.toggleRecording(),
				]);
				const gifLink = /** @type {HTMLAnchorElement} */ (
					document.getElementById("recording-download-gif")
				);
				const videoLink = /** @type {HTMLAnchorElement} */ (
					document.getElementById("recording-download-video")
				);
				return {
					recording: app.recorder.recording,
					dialogOpen: /** @type {HTMLDialogElement} */ (
						document.getElementById("recording")
					)?.open,
					gifHidden: gifLink.hidden,
					gifHref: gifLink.href,
					videoHidden: videoLink.hidden,
					blobLinks: document.querySelectorAll('#recording a[href^="blob:"]').length,
				};
			});
			assert.equal(race.recording, false);
			assert.equal(race.dialogOpen, true);
			assert.equal(race.gifHidden, false);
			assert.match(race.gifHref, /^blob:/);
			assert.equal(race.videoHidden, false, "Chromium records video");
			assert.equal(race.blobLinks, 2, "exactly one video and one GIF link");

			// The GIF URL is still live for an <img> (not revoked by a duplicate finish).
			const decodes = await page.evaluate((href) => {
				const img = new Image();
				img.src = href;
				return img.decode().then(
					() => true,
					() => false,
				);
			}, race.gifHref);
			assert.ok(decodes, "the single GIF URL decodes");

			// Another stop trigger after the result is shown is a safe no-op at the App layer.
			await page.evaluate(() => /** @type {any} */ (window).nbody.toggleRecording());
			assert.equal(
				await page.locator('#recording a[href^="blob:"]').count(),
				2,
				"re-triggering stop adds no links",
			);

			// Closing revokes the object URLs and clears the stale targets.
			await page.locator("#recording-close").click();
			await page.locator("#recording").waitFor({ state: "hidden" });
			const afterClose = await page.evaluate(() => {
				const gifLink = /** @type {HTMLAnchorElement} */ (
					document.getElementById("recording-download-gif")
				);
				const videoLink = /** @type {HTMLAnchorElement} */ (
					document.getElementById("recording-download-video")
				);
				const gifImg = /** @type {HTMLImageElement} */ (
					document.getElementById("recording-gif")
				);
				return {
					gifHref: gifLink.getAttribute("href"),
					videoHref: videoLink.getAttribute("href"),
					gifSrc: gifImg.getAttribute("src"),
				};
			});
			assert.equal(afterClose.gifHref, null);
			assert.equal(afterClose.videoHref, null);
			assert.equal(afterClose.gifSrc, null);

			// A second recording cycle works and publishes a fresh single result.
			await page.keyboard.press("v");
			await page.waitForTimeout(700);
			await page.locator("#rec-indicator").click();
			await page.locator("#recording").waitFor({ state: "visible" });
			await page.waitForFunction(
				() =>
					/** @type {HTMLAnchorElement} */ (
						document.getElementById("recording-download-gif")
					).href.startsWith("blob:"),
				null,
				{ timeout: 10000 },
			);
			assert.equal(await page.locator('#recording a[href^="blob:"]').count(), 2);
			const gif = await page.evaluate(async () => {
				const img = /** @type {HTMLImageElement} */ (
					document.getElementById("recording-gif")
				);
				await img.decode();
				return { width: img.naturalWidth, height: img.naturalHeight };
			});
			assert.ok(gif.width > 100 && gif.height > 100, `second GIF ${gif.width}×${gif.height}`);
			assert.deepEqual(errors, []);
		} finally {
			await context.close();
		}
	});
});
