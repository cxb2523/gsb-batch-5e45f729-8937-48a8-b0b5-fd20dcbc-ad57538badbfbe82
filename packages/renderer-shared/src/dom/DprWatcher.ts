import { ViewportState } from "@canvas-tile-engine/core";

/**
 * Watches the browser's device pixel ratio and re-backs the canvas when it
 * changes — browser zoom and dragging the window onto a display with another
 * density both flip `window.devicePixelRatio`.
 *
 * Detection uses a resolution media query (`resolution: Xdppx`) with a
 * `resize` listener as fallback, instead of the resize event alone. A monitor
 * switch does not always resize the window, and on some browsers the resize
 * event lands before the new `devicePixelRatio` is observable; either way the
 * static bitmaps would stay at the old ratio and only the lazy blit path
 * would eventually notice, which looked like a blur that recovered
 * unpredictably. The media query fires exactly when the ratio flips, so the
 * re-back and the static-cache re-record always happen on one frame.
 *
 * The query is pinned to the ratio currently in effect and re-armed after
 * every flip (the old listener is removed first): a static query can only
 * signal the first flip, since its match state never toggles again.
 *
 * No `matchMedia` (jsdom, React Native, an old browser): the resize fallback
 * keeps the previous behavior. No DOM at all: the watcher simply does nothing.
 * @internal
 */
export class DprWatcher {
    private mediaQuery?: MediaQueryList;
    private handleMediaChange?: () => void;
    private handleWindowResize?: () => void;

    /**
     * @param viewport Holds the ratio the renderers read each frame.
     * @param canvases Every backing canvas that must be re-sized to the new
     * physical resolution while keeping its CSS size.
     * @param onChange Invoked after a real ratio change, once the canvases
     * are re-backed; renderers use it to repaint so static caches re-record.
     */
    constructor(
        private viewport: ViewportState,
        private canvases: HTMLCanvasElement[],
        private onChange: () => void,
    ) {}

    start() {
        if (typeof window === "undefined") {
            return;
        }

        this.armMediaQuery();

        // Fallback / belt-and-braces: environments without matchMedia, and
        // any browser that observes the new ratio first through resize.
        this.handleWindowResize = () => this.sync();
        window.addEventListener("resize", this.handleWindowResize, { passive: true });
    }

    stop() {
        this.disarmMediaQuery();

        if (this.handleWindowResize) {
            window.removeEventListener("resize", this.handleWindowResize);
            this.handleWindowResize = undefined;
        }
    }

    /** Subscribe to the next DPR flip at the ratio currently in effect. */
    private armMediaQuery() {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
            return;
        }
        this.disarmMediaQuery();

        const mediaQuery = window.matchMedia(`(resolution: ${this.viewport.dpr}dppx)`);
        this.mediaQuery = mediaQuery;
        this.handleMediaChange = () => this.sync();
        mediaQuery.addEventListener("change", this.handleMediaChange);
    }

    private disarmMediaQuery() {
        if (this.mediaQuery && this.handleMediaChange) {
            this.mediaQuery.removeEventListener("change", this.handleMediaChange);
        }
        this.mediaQuery = undefined;
        this.handleMediaChange = undefined;
    }

    /** Re-read the ratio; re-back the canvases and notify only when it moved. */
    private sync() {
        if (!this.viewport.updateDpr()) {
            return;
        }
        // Re-arm against the new ratio before notifying, so the next flip is
        // caught even if the repaint below throws.
        this.armMediaQuery();

        const { width, height } = this.viewport.getSize();
        const dpr = this.viewport.dpr;
        for (const el of this.canvases) {
            el.width = Math.round(width * dpr);
            el.height = Math.round(height * dpr);
            // The CSS size is owned elsewhere (initStyles / the size watchers)
            // and stays in CSS pixels, so it is intentionally left untouched.
        }
        this.onChange();
    }
}
