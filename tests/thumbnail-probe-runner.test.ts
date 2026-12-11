/**
 * Lifecycle/race tests for the framework-free probe runner.
 *
 * These cover the "switch videos rapidly" guarantees without a DOM:
 * runThumbnailProbe is the exact function the React hook invokes in its
 * effect, with the same cancellation and callback guards.
 */
import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
    initialThumbnailState,
    runThumbnailProbe,
    type ThumbnailTrackState,
} from "../lib/thumbnail-probe-runner";
import {
    getThumbnailProbeFetchCount,
    resetThumbnailProbeCache,
    type ThumbnailCandidate,
} from "../lib/thumbnail-probe";

function candidates(id: string): ThumbnailCandidate[] {
    return [
        { kind: "current", url: `https://media.test/${id}/sprite.vtt` },
        { kind: "legacy", url: `https://media.test/${id}/legacy/sprite.vtt` },
    ];
}

function response(status: number): Response {
    return new Response(new Uint8Array([1]), { status });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("runThumbnailProbe", () => {
    beforeEach(() => {
        resetThumbnailProbeCache();
    });

    it("applies a ready result for the current track", async () => {
        globalThis.fetch = mock.fn(async () => response(200)) as unknown as typeof fetch;

        const applied: ThumbnailTrackState[] = [];
        runThumbnailProbe("v1", candidates("v1"), (s) => applied.push(s));
        await tick();

        assert.deepEqual(applied, [
            { status: "ready", url: "https://media.test/v1/sprite.vtt" },
        ]);
    });

    it("applies unavailable when every candidate is missing", async () => {
        globalThis.fetch = mock.fn(async () => response(404)) as unknown as typeof fetch;

        const applied: ThumbnailTrackState[] = [];
        runThumbnailProbe("v2", candidates("v2"), (s) => applied.push(s));
        await tick();

        assert.deepEqual(applied, [{ status: "unavailable", url: null }]);
    });

    it("aborts the previous video when switching so its late result never applies", async () => {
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

        const appliedA: ThumbnailTrackState[] = [];
        const appliedB: ThumbnailTrackState[] = [];

        // Open A, then immediately switch to B before A settles.
        const handleA = runThumbnailProbe("a", candidates("a"), (s) => appliedA.push(s));
        handleA?.dispose();
        const handleB = runThumbnailProbe("b", candidates("b"), (s) => appliedB.push(s));
        await tick();

        assert.equal(signals[0]?.aborted, true, "video A's fetch must be aborted");
        assert.deepEqual(appliedA, [], "the abandoned video never writes state");

        // B is abandoned too; then C loads normally.
        handleB?.dispose();
        globalThis.fetch = mock.fn(async () => response(200)) as unknown as typeof fetch;
        const appliedC: ThumbnailTrackState[] = [];
        runThumbnailProbe("c", candidates("c"), (s) => appliedC.push(s));
        await tick();

        assert.deepEqual(appliedB, [], "video B was also abandoned before settling");
        assert.deepEqual(appliedC, [
            { status: "ready", url: "https://media.test/c/sprite.vtt" },
        ]);
    });

    it("survives many rapid switches and ends on the final video's resource", async () => {
        globalThis.fetch = mock.fn(async (input) => {
            const url = String(input);
            return response(url === "https://media.test/final/sprite.vtt" ? 200 : 404);
        }) as unknown as typeof fetch;

        const seenByVideo = new Map<string, ThumbnailTrackState[]>();
        let handle: ReturnType<typeof runThumbnailProbe> | undefined;
        const ids = ["s1", "s2", "s3", "s4", "final"];

        for (const id of ids) {
            handle?.dispose();
            seenByVideo.set(id, []);
            handle = runThumbnailProbe(id, candidates(id), (state) =>
                seenByVideo.get(id)!.push(state),
            );
        }
        await tick();
        // Let any chained microtasks/timers settle.
        await tick();

        for (const id of ids.slice(0, -1)) {
            assert.deepEqual(seenByVideo.get(id), [], `${id} was superseded and applied nothing`);
        }
        assert.deepEqual(seenByVideo.get("final"), [
            { status: "ready", url: "https://media.test/final/sprite.vtt" },
        ]);
    });

    it("issues no requests when the video is cached and returns no handle", async () => {
        globalThis.fetch = mock.fn(async () => response(200)) as unknown as typeof fetch;

        const first: ThumbnailTrackState[] = [];
        const h1 = runThumbnailProbe("cached", candidates("cached"), (s) => first.push(s));
        await tick();
        h1?.dispose();
        assert.equal(getThumbnailProbeFetchCount("cached"), 1);

        // Re-enter the same video: cache path, synchronous apply, no handle.
        const second: ThumbnailTrackState[] = [];
        const handle = runThumbnailProbe("cached", candidates("cached"), (s) =>
            second.push(s),
        );

        assert.equal(handle, undefined, "cached runs need no disposable handle");
        assert.equal(getThumbnailProbeFetchCount("cached"), 1, "no re-probe on re-entry");
        assert.deepEqual(second, first);
    });

    it("settles to unavailable rather than throwing when fetch rejects", async () => {
        globalThis.fetch = mock.fn(async () => {
            throw new TypeError("Failed to fetch");
        }) as unknown as typeof fetch;

        const applied: ThumbnailTrackState[] = [];
        runThumbnailProbe("broken", candidates("broken"), (s) => applied.push(s));
        await tick();

        assert.deepEqual(applied, [{ status: "unavailable", url: null }]);
    });

    it("starts in loading for unknown videos and ready from cache for known ones", async () => {
        assert.deepEqual(initialThumbnailState("brand-new"), {
            status: "loading",
            url: null,
        });

        globalThis.fetch = mock.fn(async () => response(200)) as unknown as typeof fetch;
        runThumbnailProbe("known", candidates("known"), () => undefined);
        await tick();

        assert.deepEqual(initialThumbnailState("known"), {
            status: "ready",
            url: "https://media.test/known/sprite.vtt",
        });
    });

    it("applies an already-cached negative outcome without network", () => {
        // Seed a negative cache entry through the core directly.
        globalThis.fetch = mock.fn(async () => response(404)) as unknown as typeof fetch;
        return (async () => {
            const { probeThumbnailTrack } = await import("../lib/thumbnail-probe");
            await probeThumbnailTrack("neg", candidates("neg"));
            const applied: ThumbnailTrackState[] = [];
            const handle = runThumbnailProbe("neg", candidates("neg"), (s) => applied.push(s));
            assert.equal(handle, undefined);
            assert.deepEqual(applied, [{ status: "unavailable", url: null }]);
        })();
    });
});
