import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Recorder, gifGeometry } from "../src/ui/recorder.js";

/** @typedef {{ width: number, height: number, indices: Uint8Array }} DecodedFrame */
/** @typedef {{ width: number, height: number, palette: Uint8Array, frames: DecodedFrame[] }} DecodedGif */

/**
 * @param {DecodedGif} gif
 * @param {number} index
 * @returns {[number, number, number]}
 */
const paletteRgb = (gif, index) => [
	gif.palette[index * 3],
	gif.palette[index * 3 + 1],
	gif.palette[index * 3 + 2],
];

/**
 * Minimal strict GIF decoder for the recorder's output: verifies the fixed logical
 * screen and that every frame is a full-screen image with decodable LZW indices.
 *
 * @param {Uint8Array} bytes
 * @returns {DecodedGif}
 */
function decodeGif(bytes) {
	let p = 0;
	const u8 = () => {
		if (p >= bytes.length) throw new Error("unexpected end of GIF");
		return bytes[p++];
	};
	const u16 = () => u8() | (u8() << 8);
	const ascii = (/** @type {number} */ n) =>
		String.fromCharCode(...Array.from({ length: n }, u8));
	const subBlocks = () => {
		/** @type {number[]} */
		const data = [];
		for (let size = u8(); size !== 0; size = u8()) {
			for (let i = 0; i < size; i++) data.push(u8());
		}
		return Uint8Array.from(data);
	};

	assert.equal(ascii(6), "GIF89a");
	const width = u16();
	const height = u16();
	const packed = u8();
	u8(); // background index
	u8(); // aspect
	assert.ok(packed & 0x80, "global color table present");
	const palette = Uint8Array.from({ length: 3 * (2 << (packed & 7)) }, u8);

	/** @type {DecodedFrame[]} */
	const frames = [];
	for (;;) {
		const introducer = u8();
		if (introducer === 0x3b) break;
		if (introducer === 0x21) {
			const label = u8();
			if (label === 0xf9) {
				assert.equal(u8(), 4);
				u8(); // packed
				u16(); // delay
				u8(); // transparent index
				assert.equal(u8(), 0, "GCE terminator");
			} else if (label === 0xff) {
				assert.equal(u8(), 11);
				ascii(11); // application id + auth code
				subBlocks();
			} else {
				subBlocks();
			}
		} else if (introducer === 0x2c) {
			u16(); // left
			u16(); // top
			const w = u16();
			const h = u16();
			assert.equal(u8() & 0x80, 0, "no local color table");
			const minCodeSize = u8();
			const indices = lzwDecode(subBlocks(), minCodeSize, w * h);
			frames.push({ width: w, height: h, indices });
		} else {
			throw new Error(`unknown GIF block 0x${introducer.toString(16)}`);
		}
	}
	assert.equal(p, bytes.length, "nothing after the trailer");
	return { width, height, palette, frames };
}

/**
 * @param {Uint8Array} data
 * @param {number} minCodeSize
 * @param {number} pixelCount
 */
function lzwDecode(data, minCodeSize, pixelCount) {
	const clearCode = 1 << minCodeSize;
	const endCode = clearCode + 1;
	const prefix = new Int32Array(4096);
	const suffix = new Uint8Array(4096);
	const first = new Uint8Array(4096);
	const length = new Int32Array(4096);
	for (let i = 0; i < clearCode; i++) {
		suffix[i] = i;
		first[i] = i;
		length[i] = 1;
	}
	const out = new Uint8Array(pixelCount);
	let op = 0;
	let codeSize = minCodeSize + 1;
	let nextCode = endCode + 1;
	let prev = -1;
	let bitPos = 0;
	let ended = false;

	/** @param {number} code */
	const writeSequence = (code) => {
		const n = length[code];
		if (op + n > pixelCount) throw new Error("too many pixels");
		for (let i = n - 1, c = code; i >= 0; i--, c = prefix[c]) out[op + i] = suffix[c];
		op += n;
	};

	while (bitPos + codeSize <= data.length * 8) {
		let code = 0;
		for (let i = 0; i < codeSize; i++, bitPos++) {
			code |= ((data[bitPos >> 3] >> (bitPos & 7)) & 1) << i;
		}
		if (code === clearCode) {
			codeSize = minCodeSize + 1;
			nextCode = endCode + 1;
			prev = -1;
			continue;
		}
		if (code === endCode) {
			ended = true;
			break;
		}
		if (prev === -1) {
			if (code >= clearCode) throw new Error(`bad first code ${code}`);
			writeSequence(code);
			prev = code;
			continue;
		}
		let firstChar;
		if (code < nextCode) {
			writeSequence(code);
			firstChar = first[code];
		} else if (code === nextCode && nextCode < 4096) {
			firstChar = first[prev];
			writeSequence(prev);
			if (op >= pixelCount) throw new Error("too many pixels");
			out[op++] = firstChar;
		} else {
			throw new Error(`code ${code} out of range (next ${nextCode})`);
		}
		if (nextCode < 4096) {
			prefix[nextCode] = prev;
			suffix[nextCode] = firstChar;
			first[nextCode] = first[prev];
			length[nextCode] = length[prev] + 1;
			nextCode++;
			if (nextCode === 1 << codeSize && codeSize < 12) codeSize++;
		}
		prev = code;
	}
	assert.ok(ended, "end-of-information code present");
	assert.equal(op, pixelCount, "pixel count");
	return out;
}

/** @type {[number, number, number]} */
const BG = [13, 15, 20];

/**
 * A fake 2D context that really composites into an RGBA buffer: `fillRect` paints the
 * fill style and `drawImage` nearest-neighbour scales a source carrying `__rgba`.
 */
class FakeContext {
	/** @type {any} */
	canvas;
	/** @type {Uint8ClampedArray} */
	buffer;
	/** @type {string} */
	fillStyle = "rgb(0, 0, 0)";
	imageSmoothingEnabled = true;
	/** @type {string} */
	imageSmoothingQuality = "low";
	/** @type {{ x: number, y: number, w: number, h: number, color: [number, number, number] }[]} */
	fills = [];
	/** @type {{ x: number, y: number, w: number, h: number }[]} */
	draws = [];

	/** @param {any} canvas */
	constructor(canvas) {
		this.canvas = canvas;
		this.buffer = new Uint8ClampedArray(canvas.width * canvas.height * 4);
	}

	/**
	 * @param {string} style
	 * @returns {[number, number, number]}
	 */
	#parseColor(style) {
		const rgb = /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(style);
		if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
		const hex = /^#?([0-9a-f]{6})$/i.exec(style);
		if (hex) {
			const n = Number.parseInt(hex[1], 16);
			return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
		}
		return [0, 0, 0];
	}

	/**
	 * @param {number} x
	 * @param {number} y
	 * @param {number} w
	 * @param {number} h
	 */
	fillRect(x, y, w, h) {
		const color = this.#parseColor(this.fillStyle);
		this.fills.push({ x, y, w, h, color });
		const W = this.canvas.width;
		const H = this.canvas.height;
		for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++) {
			for (let xx = Math.max(0, x); xx < Math.min(W, x + w); xx++) {
				const o = (yy * W + xx) * 4;
				this.buffer[o] = color[0];
				this.buffer[o + 1] = color[1];
				this.buffer[o + 2] = color[2];
				this.buffer[o + 3] = 255;
			}
		}
	}

	/**
	 * @param {any} src
	 * @param {number} dx
	 * @param {number} dy
	 * @param {number} dw
	 * @param {number} dh
	 */
	drawImage(src, dx, dy, dw, dh) {
		this.draws.push({ x: dx, y: dy, w: dw, h: dh });
		const rgba = /** @type {Uint8ClampedArray | undefined} */ (src.__rgba);
		if (!rgba || !(src.width > 0) || !(src.height > 0)) return;
		const W = this.canvas.width;
		const H = this.canvas.height;
		for (let yy = 0; yy < dh; yy++) {
			const dyInt = dy + yy;
			if (dyInt < 0 || dyInt >= H) continue;
			const sy = Math.min(src.height - 1, Math.floor(((yy + 0.5) * src.height) / dh));
			for (let xx = 0; xx < dw; xx++) {
				const dxInt = dx + xx;
				if (dxInt < 0 || dxInt >= W) continue;
				const sx = Math.min(src.width - 1, Math.floor(((xx + 0.5) * src.width) / dw));
				const so = (sy * src.width + sx) * 4;
				const do_ = (dyInt * W + dxInt) * 4;
				this.buffer[do_] = rgba[so];
				this.buffer[do_ + 1] = rgba[so + 1];
				this.buffer[do_ + 2] = rgba[so + 2];
				this.buffer[do_ + 3] = 255;
			}
		}
	}

	/**
	 * @param {number} _x
	 * @param {number} _y
	 * @param {number} w
	 * @param {number} h
	 */
	getImageData(_x, _y, w, h) {
		return { data: this.buffer, width: w, height: h };
	}
}

/**
 * Builds a Recorder with an injectable GIF canvas factory and a controllable source.
 *
 * @param {{ width?: number, height?: number }} [source]
 */
function harness(source = {}) {
	const width = source.width ?? 480;
	const height = source.height ?? 300;
	/** @type {any} */
	const canvas = { width, height, __rgba: solidRgba(width, height, BG) };
	/** @type {FakeContext[]} */
	const contexts = [];
	/** @type {any[]} */
	const gifCanvases = [];
	const recorder = new Recorder({
		createCanvas: () => {
			/** @type {any} */
			const gifCanvas = { width: 0, height: 0 };
			gifCanvas.getContext = () => {
				const ctx = new FakeContext(gifCanvas);
				contexts.push(ctx);
				return ctx;
			};
			gifCanvases.push(gifCanvas);
			return gifCanvas;
		},
	});
	return { recorder, canvas, contexts, gifCanvases };
}

/**
 * @param {number} width
 * @param {number} height
 * @param {readonly [number, number, number]} color
 */
function solidRgba(width, height, color) {
	const rgba = new Uint8ClampedArray(width * height * 4);
	for (let i = 0; i < width * height; i++) {
		rgba[i * 4] = color[0];
		rgba[i * 4 + 1] = color[1];
		rgba[i * 4 + 2] = color[2];
		rgba[i * 4 + 3] = 255;
	}
	return rgba;
}

/**
 * @param {Recorder} recorder
 * @param {number} now
 */
const captureAt = (recorder, now) => recorder.captureFrame(now);

/** @param {Blob | null | undefined} blob */
async function decodeBlob(blob) {
	if (!blob) throw new Error("expected a GIF Blob");
	const bytes = new Uint8Array(await blob.arrayBuffer());
	return decodeGif(bytes);
}

describe("gifGeometry", () => {
	it("preserves aspect ratio and caps the longest edge at 480", () => {
		assert.deepEqual(gifGeometry(1600, 1000), { width: 480, height: 300 });
		assert.deepEqual(gifGeometry(1000, 1600), { width: 300, height: 480 });
		assert.deepEqual(gifGeometry(1920, 1080), { width: 480, height: 270 });
	});

	it("keeps smaller canvases at their own size instead of upscaling", () => {
		assert.deepEqual(gifGeometry(320, 200), { width: 320, height: 200 });
		assert.deepEqual(gifGeometry(480, 300), { width: 480, height: 300 });
	});

	it("stays positive for odd and extreme sizes", () => {
		assert.deepEqual(gifGeometry(1, 1000), { width: 1, height: 480 });
		assert.deepEqual(gifGeometry(1000, 1), { width: 480, height: 1 });
		assert.deepEqual(gifGeometry(3, 2), { width: 3, height: 2 });
	});

	it("returns null for sizes that cannot be sampled", () => {
		for (const [w, h] of [
			[0, 10],
			[10, 0],
			[-4, 10],
			[Number.NaN, 10],
			[10, Number.POSITIVE_INFINITY],
		]) {
			assert.equal(gifGeometry(w, h), null, `${w}×${h}`);
		}
	});

	it("gives identical screens to sources with the same aspect at any scale", () => {
		assert.deepEqual(gifGeometry(960, 600), gifGeometry(1440, 900));
		assert.deepEqual(gifGeometry(4000, 2500), gifGeometry(16000, 10000));
	});
});

describe("Recorder geometry and sampling", () => {
	it("fixes the GIF screen at the size recording starts with", () => {
		const { recorder, canvas } = harness({ width: 800, height: 600 });
		recorder.start(canvas, BG);
		assert.equal(recorder.recording, true);
		assert.deepEqual(recorder.gifSize, { width: 480, height: 360 });
	});

	it("keeps the fixed screen and only writes inside it after repeated resizes", () => {
		const { recorder, canvas, contexts } = harness();
		recorder.start(canvas, BG);
		captureAt(recorder, 100);
		canvas.width = 520;
		canvas.height = 400;
		captureAt(recorder, 200);
		canvas.width = 1040;
		canvas.height = 800; // DPR change, same CSS aspect
		captureAt(recorder, 300);
		canvas.width = 1000;
		canvas.height = 500; // different aspect
		captureAt(recorder, 400);

		assert.deepEqual(recorder.gifSize, { width: 480, height: 300 });
		const ctx = contexts[0];
		assert.equal(ctx.draws.length, 4);
		for (const call of ctx.draws) {
			assert.ok(call.w >= 1 && call.h >= 1, JSON.stringify(call));
			assert.ok(call.x >= 0 && call.y >= 0, JSON.stringify(call));
			assert.ok(call.x + call.w <= 480, JSON.stringify(call));
			assert.ok(call.y + call.h <= 300, JSON.stringify(call));
		}
	});

	it("contain-fits a changed aspect with centred letterbox bands", () => {
		const { recorder, canvas, contexts } = harness();
		recorder.start(canvas, BG);
		captureAt(recorder, 100); // 480×300 source, 1:1 fill

		canvas.width = 300;
		canvas.height = 480; // 3:2 → 2:3 portrait
		canvas.__rgba = solidRgba(300, 480, [0, 0, 255]);
		captureAt(recorder, 200);
		const portrait = contexts[0].draws[1];
		assert.equal(portrait.y, 0);
		assert.equal(portrait.h, 300);
		assert.ok(Math.abs(portrait.w - (300 * 300) / 480) <= 1, `width ${portrait.w}`);
		assert.ok(
			portrait.x > 0 && portrait.x + portrait.w < 480,
			`centred: ${JSON.stringify(portrait)}`,
		);

		canvas.width = 960;
		canvas.height = 600; // back to 8:5
		canvas.__rgba = solidRgba(960, 600, [0, 255, 0]);
		captureAt(recorder, 300);
		assert.deepEqual(contexts[0].draws[2], { x: 0, y: 0, w: 480, h: 300 });
	});

	it("paints the exact background over the whole screen before every frame", () => {
		const { recorder, canvas, contexts } = harness();
		recorder.start(canvas, BG);
		captureAt(recorder, 100);
		captureAt(recorder, 200);
		const fills = contexts[0].fills;
		assert.equal(fills.length, 2);
		for (const fill of fills) {
			assert.deepEqual([fill.x, fill.y, fill.w, fill.h], [0, 0, 480, 300]);
			assert.deepEqual(fill.color, BG);
		}
	});

	it("samples at the GIF rate and ignores calls inside the interval", () => {
		const { recorder, canvas, contexts } = harness();
		recorder.start(canvas, BG);
		recorder.captureFrame(50); // first call is always due
		assert.equal(contexts[0].draws.length, 1);
		recorder.captureFrame(75); // 25 ms later: throttled
		assert.equal(contexts[0].draws.length, 1);
		recorder.captureFrame(149); // 99 ms after 50: still inside 100 ms
		assert.equal(contexts[0].draws.length, 1);
		recorder.captureFrame(150); // exactly one interval: due
		assert.equal(contexts[0].draws.length, 2);
	});

	it("skips a zero-sized canvas and keeps the fixed screen when it recovers", () => {
		const { recorder, canvas, contexts } = harness();
		recorder.start(canvas, BG);
		captureAt(recorder, 100);
		canvas.width = 0;
		canvas.height = 0;
		captureAt(recorder, 200); // no draw
		canvas.width = 640;
		canvas.height = 400;
		captureAt(recorder, 300);
		assert.deepEqual(recorder.gifSize, { width: 480, height: 300 });
		assert.equal(contexts[0].draws.length, 2);
	});

	it("creates the screen lazily when recording starts on a zero-sized canvas", () => {
		const { recorder, canvas, gifCanvases } = harness({ width: 0, height: 0 });
		recorder.start(canvas, BG);
		assert.equal(recorder.gifSize, null);
		assert.equal(gifCanvases.length, 0, "no GIF canvas until a frame has a usable size");
		canvas.width = 320;
		canvas.height = 200;
		captureAt(recorder, 100);
		assert.deepEqual(recorder.gifSize, { width: 320, height: 200 });
		assert.equal(gifCanvases.length, 1);
	});

	it("ignores captureFrame before start and after stop", async () => {
		const { recorder, canvas, contexts } = harness();
		recorder.captureFrame(1); // no source: no throw, no canvas
		recorder.start(canvas, BG);
		captureAt(recorder, 100);
		const stopping = recorder.stop();
		assert.equal(recorder.recording, false);
		captureAt(recorder, 200); // late frame must not be encoded
		const recording = await stopping;
		assert.ok(recording?.gif);
		assert.equal(contexts[0].draws.length, 1);
	});
});

describe("Recorder stop semantics", () => {
	it("exports one valid fixed-screen GIF through a resize sequence", async () => {
		const { recorder, canvas } = harness();
		recorder.start(canvas, BG);
		canvas.__rgba = solidRgba(480, 300, [255, 0, 0]);
		captureAt(recorder, 100);
		canvas.width = 300;
		canvas.height = 480;
		canvas.__rgba = solidRgba(300, 480, [0, 0, 255]);
		captureAt(recorder, 200);
		canvas.width = 960;
		canvas.height = 600;
		canvas.__rgba = solidRgba(960, 600, [0, 255, 0]);
		captureAt(recorder, 300);

		const recording = await recorder.stop();
		assert.ok(recording, "one result");
		assert.equal(recording.video, null, "no MediaRecorder in Node");
		assert.equal(recording.gif?.type, "image/gif");
		const gif = await decodeBlob(recording.gif);
		assert.equal(gif.width, 480);
		assert.equal(gif.height, 300);
		assert.equal(gif.frames.length, 3);
		for (const frame of gif.frames) {
			assert.equal(frame.width, 480);
			assert.equal(frame.height, 300);
			assert.equal(frame.indices.length, 480 * 300);
		}

		// Frame 2 was a portrait source letterboxed into the 480×300 screen: the corner
		// bands stay the exact background while the centred content is the blue source.
		const portrait = gif.frames[1];
		const px = (/** @type {number} */ x, /** @type {number} */ y) =>
			paletteRgb(gif, portrait.indices[y * 480 + x]);
		assert.deepEqual(px(0, 0), BG);
		assert.deepEqual(px(479, 0), BG);
		assert.deepEqual(px(0, 299), BG);
		assert.deepEqual(px(479, 299), BG);
		assert.deepEqual(px(240, 150), [0, 0, 255], "centred portrait content keeps its color");
		assert.deepEqual(px(10, 150), BG, "left letterbox band is background");
		// Frame 3 is a same-aspect larger source scaled to fill the whole screen.
		const full = gif.frames[2];
		assert.deepEqual(paletteRgb(gif, full.indices[150 * 480 + 240]), [0, 255, 0]);
	});

	it("a second stop is a safe no-op and concurrent stops yield one result", async () => {
		const { recorder, canvas } = harness();
		recorder.start(canvas, BG);
		captureAt(recorder, 100);
		const first = await recorder.stop();
		const second = await recorder.stop();
		assert.ok(first?.gif);
		assert.equal(second, null);

		const { recorder: r2, canvas: c2 } = harness();
		r2.start(c2, BG);
		captureAt(r2, 100);
		const [a, b] = await Promise.all([r2.stop(), r2.stop()]);
		assert.ok(a?.gif, "first concurrent stop owns the result");
		assert.equal(b, null, "the concurrent second stop is null");
	});

	it("start() while recording does nothing", () => {
		const { recorder, canvas, gifCanvases } = harness();
		recorder.start(canvas, BG);
		recorder.start(canvas, [255, 255, 255]);
		assert.deepEqual(recorder.gifSize, { width: 480, height: 300 });
		assert.equal(gifCanvases.length, 1);
	});

	it("starts a fresh recording with a screen fixed from the current canvas size", async () => {
		const { recorder, canvas, gifCanvases, contexts } = harness();
		recorder.start(canvas, BG);
		captureAt(recorder, 100);
		await recorder.stop();

		canvas.width = 640;
		canvas.height = 480;
		recorder.start(canvas, BG);
		assert.deepEqual(recorder.gifSize, { width: 480, height: 360 });
		assert.equal(gifCanvases.length, 2, "a fresh GIF canvas per recording");
		captureAt(recorder, 200);
		assert.equal(contexts[1].canvas.width, 480);
		assert.equal(contexts[1].canvas.height, 360);
		canvas.width = 800;
		canvas.height = 600;
		captureAt(recorder, 300);
		assert.deepEqual(recorder.gifSize, { width: 480, height: 360 });
		await recorder.stop();
	});

	it("encodes many sampled frames through the recorder within a loose budget", async () => {
		const { recorder, canvas } = harness({ width: 1280, height: 800 });
		// Give the source a noisy-but-deterministic pattern so quantization/LZW work.
		const rgba = new Uint8ClampedArray(1280 * 800 * 4);
		let seed = 12345;
		const rnd = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed / 4294967296;
		};
		for (let i = 0; i < 1280 * 800; i++) {
			rgba[i * 4] = rnd() * 255;
			rgba[i * 4 + 1] = rnd() * 255;
			rgba[i * 4 + 2] = rnd() * 255;
			rgba[i * 4 + 3] = 255;
		}
		canvas.__rgba = rgba;
		recorder.start(canvas, BG);
		const t0 = performance.now();
		for (let f = 0; f < 24; f++) captureAt(recorder, 1000 + f * 100);
		const elapsed = performance.now() - t0;
		const recording = await recorder.stop();
		assert.ok(recording?.gif, "perf recording produced a GIF");
		const gif = await decodeBlob(recording?.gif);
		assert.equal(gif.frames.length, 24);
		assert.equal(gif.width, 480);
		assert.equal(gif.height, 300);
		// The fake compositor's nearest-neighbour pass is also in this timing, so this
		// is a guard against gross regressions, not the encoder's strict 50 ms budget
		// (covered deterministically by test/gif.test.js).
		assert.ok(elapsed < 15000, `24 frames took ${elapsed.toFixed(0)} ms`);
	});
});
