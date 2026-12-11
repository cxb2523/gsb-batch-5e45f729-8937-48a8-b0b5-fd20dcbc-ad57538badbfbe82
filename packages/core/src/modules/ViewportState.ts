/**
 * Holds mutable viewport size for runtime changes (resize, layout).
 * Also tracks device pixel ratio for HiDPI/Retina display support.
 */
export class ViewportState {
    private width: number;
    private height: number;
    private _dpr: number;

    constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        this._dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    }

    getSize() {
        return { width: this.width, height: this.height };
    }

    setSize(width: number, height: number) {
        this.width = width;
        this.height = height;
    }

    /**
     * Get the current device pixel ratio.
     * Used for HiDPI/Retina display rendering.
     */
    get dpr(): number {
        return this._dpr;
    }

    /**
     * Re-read the device pixel ratio (useful when the window moves between
     * displays or the browser zoom changes). Returns whether the value
     * actually changed, so callers can skip a canvas re-back when it did not.
     */
    updateDpr(): boolean {
        const next = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        if (next === this._dpr) {
            return false;
        }
        this._dpr = next;
        return true;
    }
}
