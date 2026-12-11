import { CoordinateTransformer, ICamera } from "@canvas-tile-engine/core";
import { CanvasDraw, OffscreenCanvasFactory } from "@canvas-tile-engine/renderer-shared/canvas2d";
import { DrawContext, Layer } from "@canvas-tile-engine/renderer-shared/scene";
import { createCanvas, type Canvas, type Image, type SKRSContext2D } from "@napi-rs/canvas";

/** The shared Canvas2D pipeline instantiated for the @napi-rs/canvas platform. */
export type ServerCanvasDraw = CanvasDraw<SKRSContext2D, Image, Canvas>;

const createOffscreen: OffscreenCanvasFactory<SKRSContext2D, Canvas> = (width, height) => {
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    return ctx ? { canvas, ctx } : null;
};

/**
 * Free the native backing store immediately on @napi-rs/canvas versions that
 * expose `dispose`; older versions have no explicit release, so there this is
 * a no-op and the LRU bound plus GC keep memory in check. Either way,
 * replaced and evicted bitmaps drop their reference at this point.
 */
const releaseOffscreen = (canvas: Canvas): void => {
    const disposable = canvas as Canvas & { dispose?: () => void };
    disposable.dispose?.();
};

/**
 * Wire the shared Canvas2D pipeline for the headless server: static caches
 * render to an in-memory @napi-rs/canvas surface, at the output's
 * `pixelRatio` so they match the main canvas's resolution.
 * @internal
 */
export function createServerCanvasDraw(
    layers: Layer<DrawContext<SKRSContext2D>>,
    transformer: CoordinateTransformer,
    camera: ICamera,
    pixelRatio: number,
): ServerCanvasDraw {
    return new CanvasDraw(layers, transformer, camera, createOffscreen, () => pixelRatio, releaseOffscreen);
}
