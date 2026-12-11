import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Config, CoordinateTransformer, ViewportState, type ICamera, type Rect } from "@canvas-tile-engine/core";
import { CanvasDraw } from "@canvas-tile-engine/renderer-shared/canvas2d";
import { DrawContext, Layer } from "@canvas-tile-engine/renderer-shared/scene";
import {
    createBrowserCanvasDraw,
    type BrowserContext2D,
    type BrowserOffscreenCanvas,
} from "../../src/modules/createCanvasDraw";
import { RendererCanvas } from "../../src/RendererCanvas";

// Static caches must render at the device pixel ratio the visible canvas is
// backed at, or the blit upscales a CSS-resolution bitmap (issue #262). Node
// has no OffscreenCanvas, so a recording fake stands in for it.

type Call = { name: string; args: unknown[] };

/** A 2D context that records every method call and keeps assigned properties. */
function recordingContext() {
    const calls: Call[] = [];
    const props = new Map<PropertyKey, unknown>();
    const ctx = new Proxy({} as Record<PropertyKey, unknown>, {
        get(_target, key) {
            if (key === "calls") {
                return calls;
            }
            if (props.has(key)) {
                return props.get(key);
            }
            // Leave optional members (roundRect, measureText, canvas) absent.
            if (key === "roundRect" || key === "measureText" || key === "canvas" || key === "then") {
                return undefined;
            }
            return (...args: unknown[]) => {
                calls.push({ name: String(key), args });
            };
        },
        set(_target, key, value) {
            props.set(key, value);
            return true;
        },
    });
    return ctx as unknown as BrowserContext2D & { calls: Call[] };
}

class FakeOffscreenCanvas {
    static created: FakeOffscreenCanvas[] = [];
    readonly ctx = recordingContext();
    constructor(
        public width: number,
        public height: number,
    ) {
        FakeOffscreenCanvas.created.push(this);
    }
    getContext() {
        return this.ctx;
    }
}

/**
 * The browser factory with a release hook standing in for a platform's
 * explicit dispose (the real browser has none; @napi-rs/canvas does). Every
 * released bitmap is recorded so memory reclamation can be asserted.
 */
function createOffscreenWithRelease(released: unknown[]) {
    const factory = (width: number, height: number) => {
        const canvas = new FakeOffscreenCanvas(width, height);
        return {
            canvas: canvas as unknown as BrowserOffscreenCanvas,
            ctx: canvas.ctx as unknown as BrowserContext2D,
        };
    };
    const release = (canvas: BrowserOffscreenCanvas) => released.push(canvas);
    return { factory, release };
}

// 10 world units at scale 10: 100 CSS px, edges on whole pixels, covering
// world [-4.5, 5.5] (cell-centered). The cache adds a one-raster-pixel
// antialiasing guard on each side: 0.5 CSS px at ratio 2.
const rect: Rect = { x: 0, y: 0, size: 10, style: { fillStyle: "#ff0000" } };

/** Blit rects are float math; compare them up to rounding noise. */
function expectNear(actual: unknown[], expected: number[]) {
    expect(actual).toHaveLength(expected.length);
    expected.forEach((value, i) => expect(actual[i]).toBeCloseTo(value, 9));
}

beforeEach(() => {
    FakeOffscreenCanvas.created = [];
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("browser static cache pixel ratio", () => {
    function setup(pixelRatio: () => number) {
        const camera = { x: 0, y: 0, scale: 10 } as unknown as ICamera;
        const transformer = new CoordinateTransformer(camera);
        const layers = new Layer<DrawContext<BrowserContext2D>>();
        const draw = createBrowserCanvasDraw(layers, transformer, camera, pixelRatio);
        // Defaults to a 100 CSS px viewport starting at the rect's left edge.
        const render = (topLeft = { x: -4.5, y: -4.5 }) => {
            const ctx = recordingContext();
            layers.drawAll({
                ctx,
                camera,
                transformer,
                config: { size: { width: 100, height: 100 }, scale: 10 } as never,
                topLeft,
            });
            return ctx.calls.filter((call) => call.name === "drawImage");
        };
        return { draw, render };
    }

    it("allocates the offscreen at dpr x size and paints it in CSS px", () => {
        const { draw } = setup(() => 2);
        draw.drawStaticRect([rect], "rect");

        expect(FakeOffscreenCanvas.created).toHaveLength(1);
        const [offscreen] = FakeOffscreenCanvas.created;
        expect([offscreen.width, offscreen.height]).toEqual([202, 202]);
        // The scale comes before any painting, so item geometry stays in CSS px.
        expect(offscreen.ctx.calls[0]).toEqual({ name: "scale", args: [2, 2] });
        expect(offscreen.ctx.calls.find((call) => call.name === "rect")?.args).toEqual([0.5, 0.5, 100, 100]);
    });

    it("keeps the 1x path unchanged", () => {
        const { draw } = setup(() => 1);
        draw.drawStaticRect([rect], "rect");

        const [offscreen] = FakeOffscreenCanvas.created;
        expect([offscreen.width, offscreen.height]).toEqual([102, 102]);
        expect(offscreen.ctx.calls.some((call) => call.name === "scale")).toBe(false);
    });

    it("blits physical source pixels into a CSS-px destination", () => {
        const { draw, render } = setup(() => 2);
        draw.drawStaticRect([rect], "rect");

        const [blit] = render();
        expect(blit.args[0]).toBe(FakeOffscreenCanvas.created[0]);
        // The viewport's 100 CSS px are 200 cache pixels, starting past the
        // guard; the destination is the whole 100 CSS px viewport.
        expectNear(blit.args.slice(1), [1, 1, 200, 200, 0, 0, 100, 100]);
    });

    it("clamps the source to the physical cache size and the destination to match", () => {
        const { draw, render } = setup(() => 2);
        draw.drawStaticRect([rect], "rect");

        // Viewport starts at world 0: 91 cache pixels in, so only the last 111
        // of the 202 remain, which are 55.5 CSS px on screen.
        const [blit] = render({ x: 0, y: 0 });
        expectNear(blit.args.slice(1), [91, 91, 111, 111, 0, 0, 55.5, 55.5]);
    });

    it("re-records once on the next frame after the ratio changes", () => {
        let dpr = 1;
        const { draw, render } = setup(() => dpr);
        draw.drawStaticRect([{ ...rect, style: { fillStyle: "#00ff00" } }], "rect");
        expectNear(render()[0].args.slice(1, 5), [1, 1, 100, 100]);

        // Browser zoom / another monitor: the next frame re-records at 2x...
        dpr = 2;
        const [blit] = render();
        expect(FakeOffscreenCanvas.created.map((canvas) => canvas.width)).toEqual([102, 202]);
        expect(blit.args[0]).toBe(FakeOffscreenCanvas.created[1]);
        expectNear(blit.args.slice(1, 5), [1, 1, 200, 200]);
        // ...on a fresh context, so the per-pass fill memo does not skip the color.
        expect(FakeOffscreenCanvas.created[1].ctx.fillStyle).toBe("#00ff00");

        // ...and only once.
        render();
        expect(FakeOffscreenCanvas.created).toHaveLength(2);
    });

    it("records with the image smoothing in effect", () => {
        const { draw } = setup(() => 1);
        draw.drawStaticRect([rect], "smooth");
        draw.imageSmoothing = false;
        draw.drawStaticRect([rect], "pixelated");

        const [smooth, pixelated] = FakeOffscreenCanvas.created;
        // A fresh context smooths already, so only "off" is ever written.
        expect(smooth.ctx.imageSmoothingEnabled).not.toBe(false);
        expect(pixelated.ctx.imageSmoothingEnabled).toBe(false);
    });

    it("re-records for an export at a higher ratio and keeps the screen's bitmap", () => {
        const { draw, render } = setup(() => 1);
        draw.drawStaticRect([rect], "rect");
        const [screen] = FakeOffscreenCanvas.created;

        const [blit] = draw.withExportPixelRatio(4, () => render());

        // A one-off 4x bitmap confined to the exported 100-CSS-px view (the
        // rect fills it: 9.5 world units at scale 10, plus the raster guard),
        // blitted instead of the stretched 1x one...
        expect(FakeOffscreenCanvas.created).toHaveLength(2);
        const [, sharp] = FakeOffscreenCanvas.created;
        expect(sharp.width).toBeLessThanOrEqual(402);
        expect(sharp.width).toBeGreaterThan(380);
        expect(blit.args[0]).toBe(sharp);
        // ...and the next screen frame blits the old one, with nothing recorded again.
        expect(render()[0].args[0]).toBe(screen);
        expect(FakeOffscreenCanvas.created).toHaveLength(2);
    });

    it("reuses the export bitmap for repeated exports at the same ratio, then bounds the variants", () => {
        const { draw, render } = setup(() => 1);
        draw.drawStaticRect([rect], "rect");

        // First export at 4x records a view-sized bitmap.
        const first4x = draw.withExportPixelRatio(4, () => render())[0];
        expect(FakeOffscreenCanvas.created).toHaveLength(2);

        // A second export at the same ratio reuses it: no new offscreen.
        const second4x = draw.withExportPixelRatio(4, () => render())[0];
        expect(second4x.args[0]).toBe(first4x.args[0]);
        expect(FakeOffscreenCanvas.created).toHaveLength(2);

        // Two more ratios are retained; the per-layer LRU keeps only the two
        // most recent export bitmaps, so the count stops growing here.
        draw.withExportPixelRatio(3, () => render());
        expect(FakeOffscreenCanvas.created).toHaveLength(3);
        draw.withExportPixelRatio(2, () => render());
        expect(FakeOffscreenCanvas.created).toHaveLength(4);
        draw.withExportPixelRatio(5, () => render());
        expect(FakeOffscreenCanvas.created).toHaveLength(5);

        // The screen bitmap was never displaced by an export one.
        const [screenBlit] = render();
        expect(screenBlit.args[0]).toBe(FakeOffscreenCanvas.created[0]);
    });

    it("does not reuse an export bitmap that covers a different camera frame", () => {
        const { draw, render } = setup(() => 1);
        draw.drawStaticRect([{ ...rect, width: 100, height: 100 }], "big");

        // First frame at the default top-left, then a panned frame: same
        // ratio, but the bitmap for one cannot cover the other.
        const first = draw.withExportPixelRatio(4, () => render())[0];
        const panned = draw.withExportPixelRatio(4, () => render({ x: 0, y: 0 }))[0];

        expect(panned.args[0]).not.toBe(first.args[0]);
        expect(FakeOffscreenCanvas.created).toHaveLength(3);

        // Re-exporting the first frame again hits its own bitmap.
        const again = draw.withExportPixelRatio(4, () => render())[0];
        expect(again.args[0]).toBe(first.args[0]);
        expect(FakeOffscreenCanvas.created).toHaveLength(3);
    });

    it("releases replaced and cleared bitmaps through the platform hook", () => {
        const released: unknown[] = [];
        const camera = { x: 0, y: 0, scale: 10 } as unknown as ICamera;
        const transformer = new CoordinateTransformer(camera);
        const layers = new Layer<DrawContext<BrowserContext2D>>();
        const { factory, release } = createOffscreenWithRelease(released);
        const draw = new CanvasDraw<BrowserContext2D, HTMLImageElement, BrowserOffscreenCanvas>(
            layers,
            transformer,
            camera,
            factory,
            () => 1,
            release,
        );
        const render = (topLeft = { x: -4.5, y: -4.5 }) => {
            const ctx = recordingContext();
            layers.drawAll({
                ctx,
                camera,
                transformer,
                config: { size: { width: 100, height: 100 }, scale: 10 } as never,
                topLeft,
            });
            return ctx.calls.filter((call) => call.name === "drawImage");
        };

        draw.drawStaticRect([rect], "rect");
        const [screen] = FakeOffscreenCanvas.created;

        // An export bitmap is released when the LRU evicts it.
        draw.withExportPixelRatio(4, () => render());
        draw.withExportPixelRatio(3, () => render());
        draw.withExportPixelRatio(2, () => render());
        expect(released).toContain(FakeOffscreenCanvas.created[1]);

        // Clearing the cache releases the screen bitmap and every export one.
        draw.clearStaticCache("rect");
        expect(released).toContain(screen);
        for (const offscreen of FakeOffscreenCanvas.created) {
            expect(released).toContain(offscreen);
        }
    });

    it("keeps blitting a captured bitmap after its cache is cleared, without baking an orphan", () => {
        let dpr = 1;
        const { draw, render } = setup(() => dpr);
        draw.drawStaticRect([rect], "rect");
        const [first] = FakeOffscreenCanvas.created;

        // The map entry goes away while the layer keeps the bitmap it
        // captured (clearStaticCache does not remove layer callbacks).
        draw.clearStaticCache("rect");

        // A ratio flip must not allocate a replacement nobody owns: the
        // layer keeps blitting its captured bitmap.
        dpr = 2;
        const [blit] = render();
        expect(blit.args[0]).toBe(first);
        expect(FakeOffscreenCanvas.created).toHaveLength(1);
    });

    it("blits the screen's bitmap for an export at the same or a lower ratio", () => {
        const { draw, render } = setup(() => 2);
        draw.drawStaticRect([rect], "rect");

        draw.withExportPixelRatio(1, () => render());
        draw.withExportPixelRatio(2, () => render());

        expect(FakeOffscreenCanvas.created).toHaveLength(1);
    });

    it("exports a map too large for a full-ratio cache at the export ratio anyway", () => {
        const { draw, render } = setup(() => 3);
        // 200 world units at scale 10: 2000 CSS px, 36M physical px at 3x,
        // which exceeds the area cap, so the screen bitmap is ratio-capped.
        draw.drawStaticRect([{ ...rect, size: 200 }], "minimap");
        const [screenCache] = FakeOffscreenCanvas.created;
        expect(screenCache.width * screenCache.height).toBeLessThanOrEqual(16_777_216);

        // An export at 4x of the 100-CSS-px view: the one-off bitmap is
        // confined to that view, so it fits at the full export ratio instead
        // of inheriting the screen cache's capped, stretched resolution.
        const [blit] = draw.withExportPixelRatio(4, () => render());
        const exportBitmap = blit.args[0] as FakeOffscreenCanvas;
        expect(exportBitmap).not.toBe(screenCache);
        expect(exportBitmap.width).toBeLessThanOrEqual(402);
        expect(exportBitmap.width).toBeGreaterThan(380);

        // The screen frame keeps blitting its own bitmap afterwards.
        expect(render()[0].args[0]).toBe(screenCache);
    });

    it("lowers the ratio to fit the per-side cap instead of dropping the cache", () => {
        const { draw } = setup(() => 2);
        // A 1200 x 10 strip at scale 10: 12000 CSS px wide, 24000 px at 2x,
        // and small enough in area that only the per-side cap binds.
        draw.drawStaticRect([{ ...rect, width: 1200, height: 10 }], "strip");

        expect(FakeOffscreenCanvas.created).toHaveLength(1);
        const [offscreen] = FakeOffscreenCanvas.created;
        expect(offscreen.width).toBeLessThanOrEqual(16384);
        expect(offscreen.width).toBeGreaterThan(16000);
    });

    it("lowers the ratio to fit the area cap on high-DPR screens", () => {
        const { draw } = setup(() => 3);
        // 200 world units at scale 10: 2000x2000 CSS px, 36M px at 3x.
        draw.drawStaticRect([{ ...rect, size: 200 }], "minimap");

        const [offscreen] = FakeOffscreenCanvas.created;
        expect(offscreen.width * offscreen.height).toBeLessThanOrEqual(16_777_216);
        expect(offscreen.width).toBeGreaterThan(2002 * 2);
    });
});

describe("RendererCanvas static caches", () => {
    it("render at the viewport's devicePixelRatio", () => {
        vi.stubGlobal("window", { devicePixelRatio: 2 });
        const canvas = { style: {}, width: 0, height: 0, getContext: () => recordingContext() };
        const wrapper = { style: {}, querySelector: () => canvas };
        const camera = { x: 0, y: 0, scale: 10 } as unknown as ICamera;
        const viewport = new ViewportState(100, 100);
        const renderer = new RendererCanvas();
        renderer.init({
            wrapper: wrapper as unknown as HTMLDivElement,
            camera,
            viewport,
            config: new Config({ scale: 10, size: { width: 100, height: 100 } }),
            transformer: new CoordinateTransformer(camera),
        });

        expect([canvas.width, canvas.height]).toEqual([200, 200]);
        renderer.getDrawAPI().drawStaticRect([rect], "rect");
        const [offscreen] = FakeOffscreenCanvas.created;
        expect([offscreen.width, offscreen.height]).toEqual([202, 202]);
        renderer.destroy();
    });
});
