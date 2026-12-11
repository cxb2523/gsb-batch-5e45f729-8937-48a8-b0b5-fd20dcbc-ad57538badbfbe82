import { describe, expect, it, vi } from "vitest";
import { CoordinateTransformer, type ICamera, type Rect } from "@canvas-tile-engine/core";
import { createCanvas, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import { CanvasDraw, type OffscreenCanvasFactory } from "@canvas-tile-engine/renderer-shared/canvas2d";
import { Layer, type DrawContext } from "@canvas-tile-engine/renderer-shared/scene";

// End-to-end (real @napi-rs/canvas allocations) coverage for the export-time
// behavior of static caches: full-ratio view-confined bitmaps, LRU reuse, and
// explicit release of every replaced/evicted bitmap.
function setup() {
    const offscreenDispose = vi.fn();
    const cameraState = { x: -4.5, y: -4.5, scale: 10 };
    const camera = cameraState as unknown as ICamera;
    const transformer = new CoordinateTransformer(camera);
    const layers = new Layer<DrawContext<SKRSContext2D>>();
    const factory = vi.fn<OffscreenCanvasFactory<SKRSContext2D, Canvas>>((width, height) => {
        const canvas = createCanvas(width, height);
        // Older @napi-rs/canvas versions have no dispose; the release hook is
        // written to stay a no-op then. Fake the modern method for the test.
        (canvas as Canvas & { dispose: () => void }).dispose = offscreenDispose;
        return { canvas, ctx: canvas.getContext("2d") };
    });
    const release = (canvas: Canvas) => (canvas as Canvas & { dispose?: () => void }).dispose?.();
    const draw = new CanvasDraw<SKRSContext2D, Canvas, Canvas>(layers, transformer, camera, factory, () => 1, release);
    const render = (topLeft?: { x: number; y: number }) => {
        const canvas = createCanvas(100, 100);
        const ctx = canvas.getContext("2d");
        layers.drawAll({
            ctx,
            camera,
            transformer,
            config: { size: { width: 100, height: 100 }, scale: 10 } as never,
            topLeft: topLeft ?? { x: cameraState.x, y: cameraState.y },
        });
        return canvas;
    };
    return { draw, render, factory, offscreenDispose, cameraState };
}

const items: Rect[] = [
    { x: 0, y: 0, size: 10, style: { fillStyle: "#ff0000" } },
    // Far outside the 100-CSS-px view: must stay out of the export bitmap.
    { x: 100, y: 100, size: 10, style: { fillStyle: "#00ff00" } },
];

describe("static cache exports (real canvas)", () => {
    it("records a view-confined bitmap at the export ratio instead of stretching the screen one", () => {
        const { draw, render, factory } = setup();
        draw.drawStaticRect(items, "terrain");
        render();
        expect(factory).toHaveBeenCalledTimes(1);

        // A 4x export allocates one extra offscreen: view-sized (~402 px),
        // not a map-wide 4x bitmap of the 200-world-unit dataset.
        draw.withExportPixelRatio(4, () => render());
        expect(factory).toHaveBeenCalledTimes(2);
        const exportSize = factory.mock.calls[1]!;
        expect(exportSize[0]).toBeLessThanOrEqual(402);
        expect(exportSize[0]).toBeGreaterThan(380);

        // The screen frame afterwards needs no further recording.
        render();
        expect(factory).toHaveBeenCalledTimes(2);
    });

    it("reuses the export bitmap for identical frames and bounds retained variants", () => {
        const { draw, render, factory, offscreenDispose, cameraState } = setup();
        draw.drawStaticRect([items[0]!], "terrain");
        render();

        draw.withExportPixelRatio(4, () => render());
        draw.withExportPixelRatio(4, () => render());
        // The second identical export hit the LRU instead of recording again.
        expect(factory).toHaveBeenCalledTimes(2);

        // Two further frames push the oldest variant out of the LRU, and the
        // evicted bitmap is explicitly released rather than left to the GC.
        cameraState.x = 0;
        cameraState.y = 0;
        draw.withExportPixelRatio(3, () => render());
        cameraState.x = 1;
        cameraState.y = 1;
        draw.withExportPixelRatio(2, () => render());
        expect(offscreenDispose).toHaveBeenCalled();
    });

    it("releases the screen bitmap and its export variants when the cache is cleared", () => {
        const { draw, render, offscreenDispose } = setup();
        draw.drawStaticRect([items[0]!], "terrain");
        draw.withExportPixelRatio(4, () => render());
        const callsBefore = offscreenDispose.mock.calls.length;

        draw.clearStaticCache("terrain");

        // At least the screen bitmap plus the LRU-resident export bitmaps.
        expect(offscreenDispose.mock.calls.length).toBeGreaterThan(callsBefore);
    });
});
