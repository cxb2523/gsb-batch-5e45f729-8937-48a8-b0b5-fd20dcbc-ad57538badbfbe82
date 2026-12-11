import { GifEncoder } from "./gif.js";

/** GIF frames per second (higher makes much bigger files). */
const GIF_FPS = 10;
/** Minimum spacing between sampled GIF frames, in milliseconds. */
const FRAME_INTERVAL_MS = 1000 / GIF_FPS;
/**
 * Longest edge of the GIF's fixed logical screen, in source (device) pixels at the
 * moment recording starts. The other edge follows the starting canvas aspect.
 * Keeping this screen fixed for the whole recording means a later window resize or a
 * device-pixel-ratio change can never change the GIF's dimensions or aspect ratio.
 */
const GIF_MAX_EDGE = 480;
/** GIF stops growing after this long or this many bytes; the video keeps going. */
const GIF_MAX_SECONDS = 30;
const GIF_MAX_BYTES = 20 * 1024 * 1024;
/** Recording stops automatically after this long. */
export const MAX_RECORDING_SECONDS = 120;
/**
 * How long to wait for a MediaRecorder's final `stop` event before finishing with the
 * chunks collected so far. Some implementations never emit it after an error.
 */
const MEDIA_STOP_TIMEOUT_MS = 2000;
const VIDEO_TYPES = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"];

/**
 * @typedef {object} Recording
 * @property {Blob | null} video WebM or MP4, when MediaRecorder is supported.
 * @property {Blob | null} gif
 * @property {number} seconds
 * @property {boolean} gifTruncated The GIF stopped early to stay a reasonable size.
 */

/**
 * Fixed GIF screen geometry for a source canvas of `width`×`height` device pixels.
 * The aspect ratio is preserved and the longest edge is capped at {@link GIF_MAX_EDGE},
 * never upscaling a smaller canvas. Every frame of one recording is letterboxed into
 * this same screen, whatever the source size becomes later.
 *
 * @param {number} width
 * @param {number} height
 * @returns {{ width: number, height: number } | null} Null when a side is not a positive number.
 */
export function gifGeometry(width, height) {
	if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
		return null;
	}
	const scale = Math.min(1, GIF_MAX_EDGE / width, GIF_MAX_EDGE / height);
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

/** @param {number | undefined | null} value */
const toByte = (value) => Math.min(255, Math.max(0, Math.round(Number(value) || 0)));

/**
 * Records the simulation canvas as a video (MediaRecorder) and, in parallel, as an
 * animated GIF sampled at {@link GIF_FPS}.
 *
 * The GIF logical screen is fixed from the canvas size when {@link Recorder.start} is
 * called. Each sampled frame is drawn "contain"-style into that screen, centred over a
 * full-screen background fill, so resizing the window or changing the device pixel
 * ratio mid-recording can neither stretch nor crop the picture: the exported GIF keeps
 * its opening size and ratio and every frame stays on the same logical screen.
 *
 * Stopping detaches all per-recording state synchronously before the (possibly async)
 * video flush, so frames arriving after the stop call are dropped and the encoder can
 * never receive a write after its file is finalised. A second {@link Recorder.stop}
 * returns `null` without side effects; concurrent stops resolve to one result.
 * Only the compressed GIF bytes are retained while recording; scratch buffers and the
 * offscreen canvas are released when the recording ends.
 */
export class Recorder {
	/** @type {HTMLCanvasElement | null} */
	#source = null;
	/** @type {MediaRecorder | null} */
	#media = null;
	/** @type {MediaStream | null} */
	#stream = null;
	/** @type {Blob[]} */
	#chunks = [];
	/** @type {GifEncoder | null} */
	#gif = null;
	/** @type {HTMLCanvasElement | null} */
	#gifCanvas = null;
	/** @type {CanvasRenderingContext2D | null} */
	#gifCtx = null;
	/** @type {{ width: number, height: number } | null} */
	#gifSize = null;
	/** @type {[number, number, number]} */
	#background = [13, 15, 20];
	#backgroundCss = "rgb(13, 15, 20)";
	#gifTruncated = false;
	#lastGifFrame = -Infinity;
	#startedAt = 0;
	/** @type {() => HTMLCanvasElement} */
	#createCanvas;

	/**
	 * @param {{ createCanvas?: () => HTMLCanvasElement }} [options]
	 *   createCanvas: factory for the offscreen GIF canvas (overridable for tests).
	 */
	constructor({ createCanvas } = {}) {
		this.#createCanvas =
			createCanvas ??
			(() => /** @type {HTMLCanvasElement} */ (document.createElement("canvas")));
	}

	/** The best supported video MIME type, or null without MediaRecorder support. */
	static videoType() {
		if (typeof MediaRecorder === "undefined") return null;
		return VIDEO_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
	}

	get recording() {
		return this.#source !== null;
	}

	/** The GIF's fixed logical screen size, or null before a usable size is known. */
	get gifSize() {
		return this.#gifSize ? { ...this.#gifSize } : null;
	}

	/** Seconds since recording started. */
	get seconds() {
		return this.recording ? (performance.now() - this.#startedAt) / 1000 : 0;
	}

	/**
	 * @param {HTMLCanvasElement} canvas
	 * @param {readonly [number, number, number]} [background] RGB of empty space (exact in the GIF palette).
	 */
	start(canvas, background) {
		if (this.recording) return;
		this.#source = canvas;
		this.#startedAt = performance.now();
		this.#lastGifFrame = -Infinity;
		this.#gifTruncated = false;
		this.#media = null;
		this.#stream = null;
		this.#gif = null;
		this.#gifCanvas = null;
		this.#gifCtx = null;
		this.#gifSize = null;
		this.#chunks = [];

		const bg = background ?? [13, 15, 20];
		this.#background = [toByte(bg[0]), toByte(bg[1]), toByte(bg[2])];
		this.#backgroundCss = `rgb(${this.#background[0]}, ${this.#background[1]}, ${this.#background[2]})`;

		// This recording's chunks, even if another starts before its last one arrives.
		/** @type {Blob[]} */
		const chunks = [];
		this.#chunks = chunks;

		const type = Recorder.videoType();
		if (type && typeof canvas.captureStream === "function") {
			/** @type {MediaStream | null} */
			let stream = null;
			try {
				stream = canvas.captureStream(60);
				const media = new MediaRecorder(stream, {
					mimeType: type,
					videoBitsPerSecond: 8_000_000,
				});
				media.addEventListener("dataavailable", (e) => {
					if (e.data && e.data.size > 0) chunks.push(e.data);
				});
				media.start(1000);
				this.#media = media;
				this.#stream = stream;
			} catch (error) {
				// The GIF still works without a video recording.
				console.warn("Video recording is unavailable; exporting the GIF only:", error);
				if (stream) for (const track of stream.getTracks()) track.stop();
				this.#media = null;
				this.#stream = null;
			}
		}

		// Fix the GIF screen from the canvas size at the start of this recording. If the
		// canvas is momentarily zero-sized (minimised window), the first sampled frame
		// creates it lazily from the size it has recovered to.
		const size = gifGeometry(canvas.width, canvas.height);
		if (size) this.#createGif(size);
	}

	/**
	 * Call once per rendered frame, after drawing. Samples a GIF frame when due.
	 *
	 * @param {number} now `performance.now()`
	 */
	captureFrame(now) {
		const source = this.#source;
		if (!source) return;
		if (now - this.#lastGifFrame < FRAME_INTERVAL_MS) return;
		this.#lastGifFrame = now;

		if (this.seconds > GIF_MAX_SECONDS || (this.#gif && this.#gif.byteLength > GIF_MAX_BYTES)) {
			this.#gifTruncated = true;
			return;
		}

		const sourceWidth = source.width;
		const sourceHeight = source.height;
		// A canvas resized to nothing (or not yet laid out) has no pixels to sample.
		if (
			!Number.isFinite(sourceWidth) ||
			!Number.isFinite(sourceHeight) ||
			sourceWidth < 1 ||
			sourceHeight < 1
		) {
			return;
		}

		const gif = this.#ensureGif(sourceWidth, sourceHeight);
		const canvas = this.#gifCanvas;
		const ctx = this.#gifCtx;
		const size = this.#gifSize;
		if (!gif || !canvas || !ctx || !size) return;

		try {
			// Opaque background first: it clears the previous frame's letterbox leftovers
			// and supplies the exact palette-0 color, so the bands compress to flat runs.
			ctx.fillStyle = this.#backgroundCss;
			ctx.fillRect(0, 0, size.width, size.height);

			// Contain-fit the current source into the fixed screen, preserving its aspect.
			const scale = Math.min(size.width / sourceWidth, size.height / sourceHeight);
			const drawWidth = Math.max(1, Math.round(sourceWidth * scale));
			const drawHeight = Math.max(1, Math.round(sourceHeight * scale));
			const x = Math.floor((size.width - drawWidth) / 2);
			const y = Math.floor((size.height - drawHeight) / 2);
			ctx.drawImage(source, x, y, drawWidth, drawHeight);

			const pixels = ctx.getImageData(0, 0, size.width, size.height).data;
			gif.addFrame(pixels);
		} catch (error) {
			// One unreadable frame (GPU reset, context loss) must not break the animation
			// loop or poison the encoder; the next due frame is tried normally.
			console.warn("Skipped a recording frame:", error);
		}
	}

	/**
	 * Ends the recording. It counts as stopped straight away (so `recording` is false
	 * and a second call returns `null`), though the video may take a moment to flush.
	 *
	 * @returns {Promise<Recording | null>} Null if it wasn't recording (including a
	 *   second/concurrent call while the first stop is still finishing).
	 */
	async stop() {
		if (!this.recording) return null;
		const seconds = this.seconds;
		const media = this.#media;
		const stream = this.#stream;
		const chunks = this.#chunks;
		const encoder = this.#gif;
		const gifTruncated = this.#gifTruncated;

		// Detach everything synchronously before yielding: any capture after this point
		// is a no-op, and the encoder is finalised below and never touched again.
		this.#source = null;
		this.#media = null;
		this.#stream = null;
		this.#chunks = [];
		this.#gif = null;
		this.#gifCanvas = null;
		this.#gifCtx = null;
		this.#gifSize = null;

		/** @type {Blob | null} */
		let gif = null;
		if (encoder && encoder.frameCount > 0) {
			// finish() is synchronous and also releases the encoder's scratch buffers.
			gif = new Blob([encoder.finish()], { type: "image/gif" });
		}

		/** @type {Blob | null} */
		let video = null;
		if (media) {
			if (media.state !== "inactive") await this.#stopMedia(media);
			if (chunks.length > 0) {
				video = new Blob(chunks, { type: media.mimeType || "video/webm" });
			}
		}
		// Release the canvas capture track; a later recording calls captureStream again.
		if (stream) for (const track of stream.getTracks()) track.stop();

		return { video, gif, seconds, gifTruncated };
	}

	/**
	 * Creates the fixed offscreen canvas, its cached 2D context and the matching encoder.
	 *
	 * @param {{ width: number, height: number }} size
	 */
	#createGif(size) {
		const canvas = this.#createCanvas();
		canvas.width = size.width;
		canvas.height = size.height;
		const ctx = canvas.getContext("2d", { willReadFrequently: true });
		if (!ctx) return;
		// High-quality downscaling keeps resized frames crisp; the destination is tiny.
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = "high";
		this.#gifCanvas = canvas;
		this.#gifCtx = ctx;
		this.#gifSize = { width: size.width, height: size.height };
		this.#gif = new GifEncoder(size.width, size.height, {
			delayMs: FRAME_INTERVAL_MS,
			background: this.#background,
		});
	}

	/**
	 * Creates the encoder on first use if recording began with a non-positive size.
	 *
	 * @param {number} width
	 * @param {number} height
	 * @returns {GifEncoder | null}
	 */
	#ensureGif(width, height) {
		if (this.#gif) return this.#gif;
		const size = gifGeometry(width, height);
		if (!size) return null;
		this.#createGif(size);
		return this.#gif;
	}

	/**
	 * Waits for a MediaRecorder to flush its final chunk, bounded by a timeout so a
	 * dead implementation can never stall the result dialog forever.
	 *
	 * @param {MediaRecorder} media
	 * @returns {Promise<void>}
	 */
	#stopMedia(media) {
		return new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				media.removeEventListener("stop", finish);
				media.removeEventListener("error", finish);
				resolve();
			};
			const timer = setTimeout(finish, MEDIA_STOP_TIMEOUT_MS);
			media.addEventListener("stop", finish);
			media.addEventListener("error", finish);
			try {
				media.stop();
			} catch {
				finish();
			}
		});
	}
}
