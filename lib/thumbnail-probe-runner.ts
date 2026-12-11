/**
 * React-free lifecycle orchestration for one thumbnail probe "run".
 *
 * The React hook (`components/video/useThumbnailTrack.ts`) invokes exactly
 * these functions inside its effect, so the cancellation/generation rules can
 * be unit-tested under plain Node without a DOM (see tests/).
 *
 * Each run owns its own AbortController and a `disposed` guard. `dispose()`
 * (called on video change or unmount) aborts in-flight fetches; a probe that
 * settles afterwards is ignored, so a late result from a previous video can
 * never overwrite the current video's state.
 */
import {
    getCachedThumbnailProbe,
    probeThumbnailTrack,
    isAbortError,
    type ThumbnailCandidate,
    type ThumbnailProbeResult,
    type ThumbnailProbeStatus,
} from "./thumbnail-probe";

export interface ThumbnailTrackState {
    status: ThumbnailProbeStatus;
    /** Resolved track URL, or null while loading / when no track exists. */
    url: string | null;
}

export interface ThumbnailProbeHandle {
    /** Abort in-flight fetches and stop delivering callbacks from this run. */
    dispose(): void;
}

export function toThumbnailTrackState(result: ThumbnailProbeResult): ThumbnailTrackState {
    return { status: result.status, url: result.url };
}

/** Initial state for a video: its cached outcome when known, else loading. */
export function initialThumbnailState(videoId: string): ThumbnailTrackState {
    const cached = getCachedThumbnailProbe(videoId);
    return cached ? toThumbnailTrackState(cached) : { status: "loading", url: null };
}

/**
 * Start one effect run for a single video.
 *
 * Returns `undefined` when the outcome is already in the bounded cache: the
 * cached state is applied synchronously and there is nothing to cancel.
 */
export function runThumbnailProbe(
    videoId: string,
    candidates: readonly ThumbnailCandidate[],
    apply: (state: ThumbnailTrackState) => void,
): ThumbnailProbeHandle | undefined {
    const cached = getCachedThumbnailProbe(videoId);
    if (cached) {
        apply(toThumbnailTrackState(cached));
        return undefined;
    }

    const controller = new AbortController();
    let disposed = false;

    probeThumbnailTrack(videoId, candidates, controller.signal)
        .then((result) => {
            if (disposed) return;
            apply(toThumbnailTrackState(result));
        })
        .catch((error: unknown) => {
            // Aborts are the normal consequence of switching away; never
            // surface them as a failed/loading UI.
            if (disposed || isAbortError(error)) return;
            // probeThumbnailTrack already swallows per-candidate errors; this
            // is a defensive last resort so the UI can never stick loading.
            apply({ status: "unavailable", url: null });
        });

    return {
        dispose() {
            disposed = true;
            controller.abort();
        },
    };
}
