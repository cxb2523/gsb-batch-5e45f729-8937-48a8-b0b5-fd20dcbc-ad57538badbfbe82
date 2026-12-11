/**
 * Unit tests for the bounded thumbnail track probe.
 *
 * Run: npm test
 * (Node >= 22.6 for TypeScript stripping; the repo engines field asks >= 20.9
 * for the Next app — this suite is dev-only and never part of the build.)
 */
import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
    MAX_CACHED_VIDEOS,
    MAX_FETCHES_PER_PROBE_RUN,
    MAX_FETCHES_PER_VIDEO,
    getCachedThumbnailProbe,
    getThumbnailProbeCacheSize,
    getThumbnailProbeFetchCount,
    probeThumbnailTrack,
    resetThumbnailProbeCache,
    type ThumbnailCandidate,
} from "../lib/thumbnail-probe";

interface FetchCall {
    url: string;
    init?: RequestInit;
}

function makeResponse(init: { status?: number } = {}): Response {
    const status = init.status ?? 200;
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.close();
        },
    });
    return new Response(body, { status, headers: { "content-type": "text/vtt" } });
}

/** Fetch mock whose responses come from a url -> status map. */
function mockFetch(statusByUrl: Map<string, number>, calls: FetchCall[]) {
    return mock.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        const status = statusByUrl.get(url) ?? 404;
        return makeResponse({ status });
    });
}

const candidates = (id: string): ThumbnailCandidate[] => [
    { kind: "current", url: `https://media.test/${id}/sprite.vtt` },
    { kind: "legacy", url: `https://media.test/${id}/legacy/sprite.vtt` },
];

describe("probeThumbnailTrack", () => {
    beforeEach(() => {
        resetThumbnailProbeCache();
    });

    it("uses the current track when it exists, with a single HEAD", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mockFetch(
            new Map([["https://media.test/v1/sprite.vtt", 200]]),
            calls,
        ) as unknown as typeof fetch;

        const result = await probeThumbnailTrack("v1", candidates("v1"));

        assert.equal(result.status, "ready");
        assert.equal(result.url, "https://media.test/v1/sprite.vtt");
        assert.equal(result.kind, "current");
        assert.equal(calls.length, 1);
        assert.equal(calls[0].init?.method, "HEAD");
        assert.equal(getThumbnailProbeFetchCount("v1"), 1);
    });

    it("falls back to the legacy track when the current one is missing", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mockFetch(
            new Map([["https://media.test/v2/legacy/sprite.vtt", 200]]),
            calls,
        ) as unknown as typeof fetch;

        const result = await probeThumbnailTrack("v2", candidates("v2"));

        assert.equal(result.status, "ready");
        assert.equal(result.kind, "legacy");
        assert.equal(result.url, "https://media.test/v2/legacy/sprite.vtt");
        assert.equal(calls.length, 2);
        assert.deepEqual(calls.map((c) => c.init?.method), ["HEAD", "HEAD"]);
    });

    it("reports unavailable (not a throw) when every candidate is missing", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mockFetch(new Map(), calls) as unknown as typeof fetch;

        const result = await probeThumbnailTrack("v3", candidates("v3"));

        assert.deepEqual(result, { status: "unavailable", url: null, kind: null });
        assert.equal(calls.length, 2);
    });

    it("retries a HEAD rejected with 405 as one GET", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mock.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({ url: String(input), init });
            const method = init?.method ?? "GET";
            return makeResponse({ status: method === "HEAD" ? 405 : 200 });
        }) as unknown as typeof fetch;

        const result = await probeThumbnailTrack("v4", candidates("v4"));

        assert.equal(result.status, "ready");
        assert.equal(result.url, "https://media.test/v4/sprite.vtt");
        assert.equal(calls.length, 2);
        assert.deepEqual(calls.map((c) => c.init?.method), ["HEAD", "GET"]);
    });

    it("caches a ready outcome so re-entry issues no requests", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mockFetch(
            new Map([["https://media.test/v5/sprite.vtt", 200]]),
            calls,
        ) as unknown as typeof fetch;

        const first = await probeThumbnailTrack("v5", candidates("v5"));
        const second = await probeThumbnailTrack("v5", candidates("v5"));

        assert.equal(first.url, second.url);
        assert.equal(calls.length, 1);
        assert.equal(getThumbnailProbeFetchCount("v5"), 1);
        assert.equal(getCachedThumbnailProbe("v5")?.status, "ready");
    });

    it("caches negative outcomes so a missing video is not re-probed", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mockFetch(new Map(), calls) as unknown as typeof fetch;

        await probeThumbnailTrack("v6", candidates("v6"));
        const again = await probeThumbnailTrack("v6", candidates("v6"));

        assert.equal(again.status, "unavailable");
        assert.equal(calls.length, 2);
    });

    it("bounds the cache with LRU eviction and clears evicted counters", async () => {
        globalThis.fetch = mock.fn(async () => makeResponse({ status: 404 })) as unknown as typeof fetch;

        for (let i = 0; i < MAX_CACHED_VIDEOS + 3; i++) {
            await probeThumbnailTrack(`v${i}`, candidates(`v${i}`));
        }

        assert.equal(getThumbnailProbeCacheSize(), MAX_CACHED_VIDEOS);
        assert.equal(getCachedThumbnailProbe("v0"), undefined);
        assert.equal(getThumbnailProbeFetchCount("v0"), 0);
        assert.equal(getCachedThumbnailProbe(`v${MAX_CACHED_VIDEOS + 2}`)?.status, "unavailable");
    });

    it("never exceeds the per-run fetch budget even with many candidates", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mockFetch(new Map(), calls) as unknown as typeof fetch;
        const many: ThumbnailCandidate[] = Array.from({ length: 10 }, (_, i) => ({
            kind: i === 0 ? "current" : "legacy",
            url: `https://media.test/v7/c${i}.vtt`,
        }));

        const result = await probeThumbnailTrack("v7", many);

        assert.equal(result.status, "unavailable");
        assert.equal(calls.length, MAX_FETCHES_PER_PROBE_RUN);
    });

    it("caps HEAD+GET retries inside the per-run budget across candidates", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mock.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            calls.push({ url, init });
            const method = init?.method ?? "GET";
            if (method === "HEAD") {
                // The bucket does not implement HEAD for any object.
                return makeResponse({ status: 405 });
            }
            // GET retries: the current track is genuinely missing, the
            // legacy backup exists.
            return makeResponse({ status: url.includes("/legacy/") ? 200 : 404 });
        }) as unknown as typeof fetch;

        const result = await probeThumbnailTrack("v8", candidates("v8"));

        // Candidate 1: HEAD + GET (2, GET misses); candidate 2: HEAD + GET (2,
        // GET hits) -> the run hits the 4-fetch cap exactly and resolves legacy.
        assert.equal(result.status, "ready");
        assert.equal(result.kind, "legacy");
        assert.equal(calls.length, MAX_FETCHES_PER_PROBE_RUN);
        assert.deepEqual(calls.map((c) => c.init?.method), ["HEAD", "GET", "HEAD", "GET"]);
    });

    it("treats a network error as a missing candidate and continues", async () => {
        const calls: FetchCall[] = [];
        globalThis.fetch = mock.fn(async (input: RequestInfo | URL) => {
            calls.push({ url: String(input) });
            if (String(input) === "https://media.test/v9/sprite.vtt") {
                throw new TypeError("Failed to fetch");
            }
            return makeResponse({ status: 200 });
        }) as unknown as typeof fetch;

        const result = await probeThumbnailTrack("v9", candidates("v9"));

        assert.equal(result.kind, "legacy");
        assert.equal(calls.length, 2);
    });

    it("aborts in-flight fetches, passes the signal through, and does not cache", async () => {
        const signals: AbortSignal[] = [];
        globalThis.fetch = mock.fn((_input: RequestInfo | URL, init?: RequestInit) => {
            const signal = init?.signal ?? undefined;
            if (signal) signals.push(signal);
            return new Promise<Response>((_resolve, reject) => {
                signal?.addEventListener("abort", () => {
                    reject(new DOMException("Aborted", "AbortError"));
                });
            });
        }) as unknown as typeof fetch;

        const controller = new AbortController();
        const promise = probeThumbnailTrack("v10", candidates("v10"), controller.signal);
        controller.abort();

        await assert.rejects(promise, (error: unknown) => {
            return error instanceof Error && error.name === "AbortError";
        });
        assert.equal(signals[0]?.aborted, true);
        assert.equal(getCachedThumbnailProbe("v10"), undefined);
    });

    it("enforces the cumulative per-video fetch ceiling across aborted runs", async () => {
        // Every run issues one HEAD and then hangs until aborted.
        globalThis.fetch = mock.fn((_input: RequestInfo | URL, init?: RequestInit) => {
            const signal = init?.signal as AbortSignal;
            return new Promise<Response>((_resolve, reject) => {
                signal.addEventListener("abort", () =>
                    reject(new DOMException("Aborted", "AbortError")),
                );
            });
        }) as unknown as typeof fetch;

        for (let i = 0; i < MAX_FETCHES_PER_VIDEO; i++) {
            const controller = new AbortController();
            const promise = probeThumbnailTrack("v11", candidates("v11"), controller.signal);
            controller.abort();
            await assert.rejects(promise, /AbortError/);
        }
        assert.equal(getThumbnailProbeFetchCount("v11"), MAX_FETCHES_PER_VIDEO);
        assert.equal(getCachedThumbnailProbe("v11"), undefined);

        // A later run with a healthy server must not issue any more requests:
        // the cumulative budget is exhausted and the video settles unavailable.
        const calls: FetchCall[] = [];
        globalThis.fetch = mockFetch(
            new Map([["https://media.test/v11/sprite.vtt", 200]]),
            calls,
        ) as unknown as typeof fetch;

        const result = await probeThumbnailTrack("v11", candidates("v11"));
        assert.equal(result.status, "unavailable");
        assert.equal(calls.length, 0);
        assert.equal(getCachedThumbnailProbe("v11")?.status, "unavailable");
    });
});
