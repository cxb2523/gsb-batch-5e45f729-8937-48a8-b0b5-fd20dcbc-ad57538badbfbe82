// @vitest-environment jsdom
//
// End-to-end DPR handling for RendererCanvas: the renderer owns an
// unconditional DprWatcher, so a ratio flip re-backs the visible canvas and
// the next frame re-records every static cache at the new ratio without any
// size watcher or opt-in event handler. This is the "browser zoom / another
// monitor" path that previously depended on a window-resize listener living
// inside the opt-in resize watchers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Config, CoordinateTransformer, ViewportState, type ICamera, type Rect } from "@canvas-tile-engine/core";
import { RendererCanvas } from "../src/RendererCanvas";

type Call = { name: string; args: unknown[] };

function recordingContext() {
    const calls: Call[] = [];
    const props = new Map<PropertyKey, unknown>();
    return new Proxy(
        { calls },
        {
            get(_target, key) {
                if (key === "calls") {
                    return calls;
                }
                if (props.has(key)) {
                    return props.get(key);
                }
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
        },
    ) as never;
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

const rect: Rect = { x: 0, y: 0, size: 10, style: { fillStyle: "#ff0000" } };

function fakeWindow(startDpr: number) {
    const listeners = new Set<() => void>();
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
                listeners.add(handler);
            }
        },
        removeEventListener: (event: string, handler: () => void) => {
            if (event === "resize") {
                listeners.delete(handler);
            }
        },
        fireResize: () => listeners.forEach((handler) => handler()),
        matchMedia: undefined,
    };
}

describe("RendererCanvas DPR changes", () => {
    beforeEach(() => {
        FakeOffscreenCanvas.created = [];
        vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("re-backs the canvas and re-records the static cache on a ratio flip", () => {
        const win = fakeWindow(1);
        vi.stubGlobal("window", win);

        const canvas = {
            style: {},
            width: 0,
            height: 0,
            dataset: {},
            childNodes: [],
            getContext: () => recordingContext(),
            addEventListener: () => {},
            removeEventListener: () => {},
            setAttribute: () => {},
            removeAttribute: () => {},
            hasAttribute: () => false,
            getBoundingClientRect: () => ({ left: 0, top: 0 }),
            ownerDocument: { defaultView: win, removeEventListener: () => {} },
        };
        const wrapper = {
            style: {},
            querySelector: () => canvas,
            addEventListener: () => {},
            removeEventListener: () => {},
            setAttribute: () => {},
            removeAttribute: () => {},
            hasAttribute: () => false,
        };
        const camera = { x: -4.5, y: -4.5, scale: 10 } as unknown as ICamera;
        const viewport = new ViewportState(100, 100);
        const renderer = new RendererCanvas();
        renderer.init({
            wrapper: wrapper as unknown as HTMLDivElement,
            camera,
            viewport,
            config: new Config({ scale: 10, size: { width: 100, height: 100 } }),
            transformer: new CoordinateTransformer(camera),
        });
        // No responsive mode and no eventHandlers.resize: the DPR watcher
        // still runs, because setupEvents starts it unconditionally.
        renderer.setupEvents();

        renderer.getDrawAPI().drawStaticRect([rect], "rect");
        renderer.render();
        expect([canvas.width, canvas.height]).toEqual([100, 100]);
        expect(FakeOffscreenCanvas.created.map((off) => off.width)).toEqual([102]);

        // Simulate a monitor switch with NO window resize: the fallback resize
        // listener would never fire in real life here, so drive the watcher
        // the same way a resolution media query would, by flipping the ratio.
        win.devicePixelRatio = 2;
        win.fireResize();

        // The visible canvas was re-backed at 2x...
        expect([canvas.width, canvas.height]).toEqual([200, 200]);
        expect(viewport.dpr).toBe(2);
        // ...and the next render re-recorded the static cache at 2x, so the
        // static layer is as sharp as the dynamic one on the HiDPI surface.
        expect(FakeOffscreenCanvas.created.map((off) => off.width)).toEqual([102, 202]);

        renderer.destroy();
        // After destroy, another flip reaches no listener and renders nothing.
        const count = FakeOffscreenCanvas.created.length;
        win.devicePixelRatio = 3;
        win.fireResize();
        expect(FakeOffscreenCanvas.created).toHaveLength(count);
    });
});
