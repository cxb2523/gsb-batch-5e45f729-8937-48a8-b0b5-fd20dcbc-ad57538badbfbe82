/**
 * Bounded client-side probing for the thumbnail track that belongs to a video.
 *
 * The processed bucket can hold several generations of preview assets:
 *
 * - current pipeline: `<id>/sprite.vtt` (+ `sprite.jpg`), used by the player's
 *   timeline thumbnail rail and its hover preview;
 * - backfilled videos keep the previous track at `<id>/legacy/sprite.vtt`;
 * - some videos have no usable track at all.
 *
 * We cannot know which generation a video belongs to without asking the
 * bucket, so the player probes an ordered candidate list (newest first) and
 * uses the first URL that answers. The probing is bounded on three levels:
 *
 * 1. Per probe run: at most {@link MAX_FETCHES_PER_PROBE_RUN} `fetch()` calls
 *    (a HEAD that the bucket rejects with 405/501 is retried once as GET).
 * 2. Per video id: at most {@link MAX_FETCHES_PER_VIDEO} fetches across all
 *    runs, including runs that were aborted by a video switch. This is the
 *    hard ceiling that keeps repeated rapid switching from growing requests
 *    without bound.
 * 3. Per session: every finished outcome (including "nothing exists") is
 *    cached per video and the cache is LRU-bounded to
 *    {@link MAX_CACHED_VIDEOS} entries, so re-entering a video issues no
 *    requests and memory stays bounded.
 *
 * Every fetch receives the caller's `AbortSignal`; when a run is cancelled the
 * in-flight requests are aborted and the probe rejects with an AbortError
 * WITHOUT caching, so a later visit can probe again.
 */

/** One possible thumbnail track, tried in priority order. */
export interface ThumbnailCandidate {
    /** Resource generation, carried into the resolved result for diagnostics. */
    kind: "current" | "legacy";
    url: string;
}

export type ThumbnailProbeStatus = "idle" | "loading" | "ready" | "unavailable";

/** A finished probe. `unavailable` videos carry no URL/kind. */
export interface ThumbnailProbeResult {
    status: Exclude<ThumbnailProbeStatus, "idle" | "loading">;
    url: string | null;
    kind: ThumbnailCandidate["kind"] | null;
}

/**
 * Hard ceiling on fetch calls inside one probe invocation. With the shipped
 * two-candidate list the worst case is four requests (each candidate's HEAD
 * rejected as 405/501 then retried as GET).
 */
export const MAX_FETCHES_PER_PROBE_RUN = 4;

/**
 * Cumulative fetch ceiling for one video across every probe run in the
 * session. Finished probes are served from the cache and never count here;
 * this only caps pathological cycles of probe → switch-abort → re-probe.
 */
export const MAX_FETCHES_PER_VIDEO = 8;

/** How many videos' finished outcomes are remembered at once (LRU). */
export const MAX_CACHED_VIDEOS = 64;

/** Status codes meaning "this bucket does not implement HEAD"; retry as GET. */
const RETRY_AS_GET_STATUSES = new Set([405, 501]);

/** LRU cache of finished probe outcomes, keyed by video id. */
const outcomes = new Map<string, ThumbnailProbeResult>();

/** Cumulative fetch count per video id (includes aborted runs). */
const fetchCounts = new Map<string, number>();

const UNAVAILABLE_RESULT: ThumbnailProbeResult = { status: "unavailable", url: null, kind: null };

function storeResult(videoId: string, result: ThumbnailProbeResult): ThumbnailProbeResult {
    // Re-insert so the entry becomes the most recently used.
    outcomes.delete(videoId);
    outcomes.set(videoId, result);
    while (outcomes.size > MAX_CACHED_VIDEOS) {
        const oldestKey = outcomes.keys().next().value;
        if (oldestKey === undefined) break;
        outcomes.delete(oldestKey);
        fetchCounts.delete(oldestKey);
    }
    return result;
}

/** Synchronous cache read; returns undefined when the video still needs probing. */
export function getCachedThumbnailProbe(videoId: string): ThumbnailProbeResult | undefined {
    const entry = outcomes.get(videoId);
    if (!entry) return undefined;
    // Touch on read so actively revisited videos survive LRU eviction.
    outcomes.delete(videoId);
    outcomes.set(videoId, entry);
    return entry;
}

/** Number of fetch calls issued for this video since the cache was reset/evicted. */
export function getThumbnailProbeFetchCount(videoId: string): number {
    return fetchCounts.get(videoId) ?? 0;
}

/** Number of video outcomes currently held in the bounded cache. */
export function getThumbnailProbeCacheSize(): number {
    return outcomes.size;
}

/** Test-only: forget every cached outcome and fetch counter. */
export function resetThumbnailProbeCache(): void {
    outcomes.clear();
    fetchCounts.clear();
}

export function isAbortError(error: unknown): boolean {
    return (
        (error instanceof DOMException && error.name === "AbortError") ||
        (error instanceof Error && error.name === "AbortError")
    );
}

function toAbortError(reason: unknown): Error {
    if (reason instanceof Error) return reason;
    if (typeof DOMException !== "undefined") {
        return new DOMException("The thumbnail probe was aborted", "AbortError");
    }
    const error = new Error("The thumbnail probe was aborted");
    error.name = "AbortError";
    return error;
}

type ExistenceCheck = true | false | "retry-get" | "budget";

/**
 * Issue one existence request. Only response headers are needed: the body is
 * cancelled as soon as headers arrive so probing never downloads the track
 * (or, for a GET retry, the VTT body).
 *
 * `spendFetch` is the single budget gate: it returns false once any cap is
 * reached and no request is issued in that case.
 */
async function requestExistence(
    url: string,
    method: "HEAD" | "GET",
    signal: AbortSignal | undefined,
    spendFetch: () => boolean,
): Promise<ExistenceCheck> {
    if (!spendFetch()) return "budget";

    const response = await fetch(url, { method, signal, credentials: "same-origin" });
    // We only needed the headers; release the body/connection promptly.
    await response.body?.cancel().catch(() => undefined);

    if (method === "HEAD" && RETRY_AS_GET_STATUSES.has(response.status)) {
        return "retry-get";
    }
    return response.ok;
}

/** Check one candidate, allowing the documented HEAD→GET retry. */
async function candidateExists(
    url: string,
    signal: AbortSignal | undefined,
    spendFetch: () => boolean,
): Promise<boolean> {
    const head = await requestExistence(url, "HEAD", signal, spendFetch);
    if (head === "retry-get") {
        const get = await requestExistence(url, "GET", signal, spendFetch);
        return get === true;
    }
    return head === true;
}

/**
 * Probe the candidates for one video, newest first, resolving to the first
 * track that exists. Finished outcomes (including "unavailable") are cached,
 * so a repeated call for the same video issues no requests at all.
 *
 * Pass the caller's `AbortSignal`: aborting cancels in-flight fetches and the
 * returned promise rejects with an AbortError; nothing is cached, leaving a
 * later visit free to probe again (subject to the cumulative budget).
 *
 * Non-abort failures (network errors, CORS, unexpected responses) are treated
 * as "this candidate is not usable" and move on to the next candidate, so a
 * probe can never reject with a transient failure and leave the UI stuck.
 */
export async function probeThumbnailTrack(
    videoId: string,
    candidates: readonly ThumbnailCandidate[],
    signal?: AbortSignal,
): Promise<ThumbnailProbeResult> {
    const cached = getCachedThumbnailProbe(videoId);
    if (cached) return cached;

    let runFetches = 0;
    /** Non-counting check used to decide whether another candidate is worth trying. */
    function hasBudget(): boolean {
        return (
            runFetches < MAX_FETCHES_PER_PROBE_RUN &&
            (fetchCounts.get(videoId) ?? 0) < MAX_FETCHES_PER_VIDEO
        );
    }
    /** The single counting gate every actual fetch passes through. */
    const spendFetch = (): boolean => {
        if (!hasBudget()) return false;
        runFetches += 1;
        fetchCounts.set(videoId, (fetchCounts.get(videoId) ?? 0) + 1);
        return true;
    };

    for (const candidate of candidates) {
        if (signal?.aborted) throw toAbortError(signal.reason);
        if (!hasBudget()) break;

        try {
            const exists = await candidateExists(candidate.url, signal, spendFetch);
            if (exists) {
                return storeResult(videoId, {
                    status: "ready",
                    url: candidate.url,
                    kind: candidate.kind,
                });
            }
        } catch (error) {
            if (isAbortError(error)) throw error;
            // Network/CORS failures count like a missing object: try the
            // next (older) candidate instead of failing the whole probe.
        }
    }

    return storeResult(videoId, { ...UNAVAILABLE_RESULT });
}
