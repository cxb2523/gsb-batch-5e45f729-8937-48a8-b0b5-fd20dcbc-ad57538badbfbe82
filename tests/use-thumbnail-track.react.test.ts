/**
 * Integration test for useThumbnailTrack with real React rendering
 * (react-test-renderer, no DOM). Exercises render -> effect -> switch ->
 * cleanup -> re-entry through the actual hook, including the one-frame
 * residue guard that must never expose another video's track.
 *
 * Run with: npm test
 */
import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import React from "react";
// react-test-renderer is CommonJS and exposes act/create on the module object.
import TestRenderer from "react-test-renderer";
import { useThumbnailTrack } from "../components/video/useThumbnailTrack";
import {
    resetThumbnailProbeCache,
    type ThumbnailCandidate,
} from "../lib/thumbnail-probe";

function candidates(id: string): ThumbnailCandidate[] {
    return [
        { kind: "current", url: `https://media.test/${id}/sprite.vtt` },
        { kind: "legacy", url: `https://media.test/${id}/legacy/sprite.vtt` },
    ];
}

/**
 * Renders the hook state as text and records every render. The render log is
 * the authoritative witness for the "first render after a switch" guard:
 * react-test-renderer's toJSON() inside an act callback still reads the
 * previous commit, but the component function has already run with the new
 * video id and the guarded state.
 */
function createSpyProbe(renderLog: string[]) {
    function SpyProbe({ videoId }: { videoId: string }) {
        const state = useThumbnailTrack(videoId, candidates(videoId));
        const text = `${videoId}|${state.status}|${state.url ?? "-"}`;
        renderLog.push(text);
        return React.createElement("div", null, text);
    }
    return SpyProbe;
}

function treeText(root: any): string {
    const json = root.toJSON();
    if (json == null) return "";
    const walk = (node: any): string => {
        if (typeof node === "string") return node;
        if (Array.isArray(node)) return node.map(walk).join("");
        return walk(node.children);
    };
    return walk(json);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const actFn = (TestRenderer as any).act;
const actSync = (fn: () => void) => actFn(fn);
async function actAsync(fn: () => Promise<void> | void) {
    await actFn(async () => {
        await fn();
    });
}

describe("useThumbnailTrack (real React)", () => {
    beforeEach(() => {
        resetThumbnailProbeCache();
    });

    it("shows each video's own track across switches with no residue", async () => {
        globalThis.fetch = mock.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            const exists =
                url === "https://media.test/a/sprite.vtt" ||
                url === "https://media.test/b/legacy/sprite.vtt";
            return new Response(new Uint8Array([1]), { status: exists ? 200 : 404 });
        }) as unknown as typeof fetch;

        const renderLog: string[] = [];
        const SpyProbe = createSpyProbe(renderLog);
        let root: any;
        await actAsync(() => {
            root = TestRenderer.create(React.createElement(SpyProbe, { videoId: "a" }));
        });
        assert.match(treeText(root), /^a\|ready\|https:\/\/media\.test\/a\/sprite\.vtt$/);

        // Switch to B. The first B render must be the neutral loading state:
        // the tagged-state guard must never hand A's resolved track to B.
        actSync(() => {
            root.update(React.createElement(SpyProbe, { videoId: "b" }));
        });
        const firstBRender = renderLog.find((text) => text.startsWith("b|"));
        assert.equal(
            firstBRender,
            "b|loading|-",
            `first B render must be neutral loading, got: ${firstBRender}`,
        );
        assert.ok(!firstBRender!.includes("media.test/a/"), "A track leaked onto B");

        // Let B's probe settle: its current track 404s, legacy exists.
        await actAsync(async () => {
            for (let i = 0; i < 6; i++) await tick();
        });
        assert.match(
            treeText(root),
            /^b\|ready\|https:\/\/media\.test\/b\/legacy\/sprite\.vtt$/,
        );

        // Switch back to A: served from cache; the effect applies it and the
        // guard/tag machinery renders A's own track with no new requests.
        actSync(() => {
            root.update(React.createElement(SpyProbe, { videoId: "a" }));
        });
        assert.match(treeText(root), /^a\|ready\|https:\/\/media\.test\/a\/sprite\.vtt$/);
        const aRendersAfterReturn = renderLog
            .filter((text) => text.startsWith("a|"))
            .slice(-1)[0];
        assert.match(aRendersAfterReturn!, /^a\|ready\|https:\/\/media\.test\/a\//);

        // A video with no track settles to unavailable, not a perpetual load.
        await actAsync(async () => {
            root.update(React.createElement(SpyProbe, { videoId: "none" }));
            for (let i = 0; i < 6; i++) await tick();
        });
        assert.match(treeText(root), /^none\|unavailable\|-$/);

        actSync(() => {
            root.unmount();
        });
    });

    it("drops superseded runs through React cleanup and ends on the final video", async () => {
        // Every fetch hangs until its signal aborts.
        const signals: AbortSignal[] = [];
        globalThis.fetch = mock.fn((_input: RequestInfo | URL, init?: RequestInit) => {
            const signal = init?.signal as AbortSignal;
            signals.push(signal);
            return new Promise<Response>((_resolve, reject) => {
                signal.addEventListener("abort", () =>
                    reject(new DOMException("Aborted", "AbortError")),
                );
            });
        }) as unknown as typeof fetch;

        const renderLog: string[] = [];
        const SpyProbe = createSpyProbe(renderLog);
        let root: any;
        await actAsync(() => {
            root = TestRenderer.create(React.createElement(SpyProbe, { videoId: "r1" }));
        });
        assert.equal(renderLog.at(-1), "r1|loading|-");

        // Rapid updates; each switch runs the previous effect's cleanup,
        // which disposes (aborts) that run's probe.
        actSync(() => {
            root.update(React.createElement(SpyProbe, { videoId: "r2" }));
        });
        actSync(() => {
            root.update(React.createElement(SpyProbe, { videoId: "r3" }));
        });
        assert.equal(renderLog.find((text) => text.startsWith("r3|")), "r3|loading|-");
        assert.ok(signals[0]?.aborted, "r1's probe fetch must be aborted on switch");
        assert.ok(signals[1]?.aborted, "r2's probe fetch must be aborted on switch");

        // The abandoned r3 run is still bound to the hanging mock promise;
        // switch to a fresh final video whose probe uses a healthy fetch mock.
        globalThis.fetch = mock.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            return new Response(new Uint8Array([1]), {
                status: url.includes("/f1/") ? 200 : 404,
            });
        }) as unknown as typeof fetch;

        await actAsync(async () => {
            root.update(React.createElement(SpyProbe, { videoId: "f1" }));
            for (let i = 0; i < 6; i++) await tick();
        });
        assert.match(treeText(root), /^f1\|ready\|https:\/\/media\.test\/f1\/sprite\.vtt$/);

        actSync(() => {
            root.unmount();
        });
    });
});
