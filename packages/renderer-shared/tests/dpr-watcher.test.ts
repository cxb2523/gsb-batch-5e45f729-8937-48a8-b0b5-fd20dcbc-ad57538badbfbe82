import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ViewportState } from "@canvas-tile-engine/core";
import { DprWatcher } from "../src/dom/DprWatcher";

/**
 * A window double with a controllable devicePixelRatio, a resize listener
 * registry, and (optionally) matchMedia media queries whose `change` can be
 * fired by the test. jsdom itself has no matchMedia, so it is faked here.
 */
function fakeWindow(startDpr: number, options: { matchMedia?: boolean } = {}) {
    const mediaEnabled = options.matchMedia ?? true;
    const resizeListeners = new Set<() => void>();
    const queries = new Map<string, FakeMediaQuery>();
    let dpr = startDpr;
    return {
        get devicePixelRatio() {
            return dpr;
        },
        set devicePixelRatio(value: number) {
            dpr = value;
        },
        addEventListener: (event: string, handler: () => void) => {
            if (event === "resize") {
                resizeListeners.add(handler);
            }
        },
        removeEventListener: vi.fn((event: string, handler: () => void) => {
            if (event === "resize") {
                resizeListeners.delete(handler);
            }
        }),
        fireResize: () => resizeListeners.forEach((handler) => handler()),
        matchMedia: mediaEnabled
            ? vi.fn((query: string) => {
                  const media = new FakeMediaQuery(query, dpr);
                  queries.set(query, media);
                  return media;
              })
            : undefined,
        queries,
    };
}

class FakeMediaQuery {
    readonly listeners = new Set<() => void>();
    constructor(
        readonly query: string,
        readonly ratioAtCreation: number,
    ) {}
    get matches() {
        return true;
    }
    addEventListener(event: string, handler: () => void) {
        if (event === "change") {
            this.listeners.add(handler);
        }
    }
    removeEventListener(event: string, handler: () => void) {
        if (event === "change") {
            this.listeners.delete(handler);
        }
    }
    fireChange() {
        this.listeners.forEach((handler) => handler());
    }
}

function createCanvas() {
    return { width: 0, height: 0, style: {} as Record<string, string> } as unknown as HTMLCanvasElement;
}

describe("DprWatcher", () => {
    let originalWindow: typeof globalThis.window;

    beforeEach(() => {
        originalWindow = globalThis.window;
    });

    afterEach(() => {
        globalThis.window = originalWindow;
        vi.unstubAllGlobals();
    });

    describe("resize fallback (no matchMedia)", () => {
        it("re-backs every canvas at the new ratio and fires onChange once", () => {
            const win = fakeWindow(1, { matchMedia: false });
            vi.stubGlobal("window", win);
            const viewport = new ViewportState(1000, 800);
            const canvases = [createCanvas(), createCanvas()];
            const onChange = vi.fn();
            const watcher = new DprWatcher(viewport, canvases, onChange);

            watcher.start();
            win.devicePixelRatio = 2;
            win.fireResize();

            expect(viewport.dpr).toBe(2);
            for (const canvas of canvases) {
                expect(canvas.width).toBe(2000);
                expect(canvas.height).toBe(1600);
            }
            expect(onChange).toHaveBeenCalledTimes(1);
        });

        it("does nothing when the ratio is unchanged, so ordinary resizes do not re-back", () => {
            const win = fakeWindow(1, { matchMedia: false });
            vi.stubGlobal("window", win);
            const viewport = new ViewportState(1000, 800);
            const canvas = createCanvas();
            const onChange = vi.fn();
            const watcher = new DprWatcher(viewport, [canvas], onChange);

            watcher.start();
            win.fireResize();
            win.fireResize();

            expect(canvas.width).toBe(0);
            expect(onChange).not.toHaveBeenCalled();
        });

        it("catches repeated flips through resize", () => {
            const win = fakeWindow(1, { matchMedia: false });
            vi.stubGlobal("window", win);
            const viewport = new ViewportState(1000, 800);
            const canvas = createCanvas();
            const watcher = new DprWatcher(viewport, [canvas], () => {});

            watcher.start();
            win.devicePixelRatio = 2;
            win.fireResize();
            expect(canvas.width).toBe(2000);

            win.devicePixelRatio = 1;
            win.fireResize();
            expect(canvas.width).toBe(1000);
        });

        it("stop removes the resize listener", () => {
            const win = fakeWindow(1, { matchMedia: false });
            vi.stubGlobal("window", win);
            const watcher = new DprWatcher(new ViewportState(1000, 800), [createCanvas()], () => {});

            watcher.start();
            watcher.stop();

            expect(win.removeEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
        });
    });

    describe("resolution media query", () => {
        it("arms a query at the current ratio on start", () => {
            const win = fakeWindow(1.5);
            vi.stubGlobal("window", win);
            const watcher = new DprWatcher(new ViewportState(1000, 800), [createCanvas()], () => {});

            watcher.start();

            expect(win.matchMedia).toHaveBeenCalledWith("(resolution: 1.5dppx)");
            watcher.stop();
        });

        it("re-backs the canvases when the query reports a flip, then re-arms at the new ratio", () => {
            const win = fakeWindow(1);
            vi.stubGlobal("window", win);
            const viewport = new ViewportState(1000, 800);
            const canvas = createCanvas();
            const onChange = vi.fn();
            const watcher = new DprWatcher(viewport, [canvas], onChange);

            watcher.start();
            const firstQuery = [...win.queries.values()][0]!;

            // A monitor switch without a window resize: the media query fires
            // while devicePixelRatio already reads the new value.
            win.devicePixelRatio = 3;
            firstQuery.fireChange();

            expect(viewport.dpr).toBe(3);
            expect(canvas.width).toBe(3000);
            expect(canvas.height).toBe(2400);
            expect(onChange).toHaveBeenCalledTimes(1);

            // The old query is disarmed and a new one pins the new ratio.
            expect(firstQuery.listeners.size).toBe(0);
            expect([...win.queries.keys()]).toContain("(resolution: 3dppx)");

            // The re-armed query catches the next flip as well.
            const secondQuery = win.queries.get("(resolution: 3dppx)")!;
            win.devicePixelRatio = 2;
            secondQuery.fireChange();
            expect(canvas.width).toBe(2000);

            watcher.stop();
            expect(secondQuery.listeners.size).toBe(0);
        });

        it("ignores a media change whose ratio already matches (resize is the source of truth)", () => {
            const win = fakeWindow(2);
            vi.stubGlobal("window", win);
            const viewport = new ViewportState(1000, 800);
            const canvas = createCanvas();
            const onChange = vi.fn();
            const watcher = new DprWatcher(viewport, [canvas], onChange);

            watcher.start();
            const query = [...win.queries.values()][0]!;
            query.fireChange();

            expect(onChange).not.toHaveBeenCalled();
            expect(canvas.width).toBe(0);
        });
    });

    it("is inert without a window (headless/server environments)", () => {
        vi.stubGlobal("window", undefined);
        const onChange = vi.fn();
        const watcher = new DprWatcher(new ViewportState(1000, 800), [createCanvas()], onChange);

        expect(() => {
            watcher.start();
            watcher.stop();
        }).not.toThrow();
        expect(onChange).not.toHaveBeenCalled();
    });
});
