"use client";

import { useEffect, useRef, useState } from "react";
import {
    initialThumbnailState,
    runThumbnailProbe,
    type ThumbnailTrackState,
} from "@/lib/thumbnail-probe-runner";
import type { ThumbnailCandidate } from "@/lib/thumbnail-probe";

export type { ThumbnailTrackState } from "@/lib/thumbnail-probe-runner";

/**
 * Applied state tagged with the video it belongs to. The tag is the residue
 * guard: after a video switch there is one render where `videoId` has already
 * changed but the effect for the new video has not applied its own state yet.
 * On that render the previous video's resolved track must not be handed to
 * the (remounted) player.
 */
interface TaggedThumbnailState {
    videoId: string;
    track: ThumbnailTrackState;
}

const LOADING_STATE: ThumbnailTrackState = { status: "loading", url: null };

/**
 * Resolve which thumbnail track belongs to `videoId`, probing the given
 * candidates (newest first) only on the first visit to that video.
 *
 * Guarantees (the cancellation/cache rules live in the framework-free
 * `lib/thumbnail-probe-runner` + `lib/thumbnail-probe`, unit-tested there):
 *
 * - Every video switch/unmount disposes the previous run: its fetches are
 *   aborted and any late result is dropped by the run guard.
 * - Returned state is tagged with its video; a tag differing from the current
 *   `videoId` is reported as neutral "loading", so a previous video's track
 *   can never render on the new player, even for one frame.
 * - Already-probed videos resolve from the bounded LRU cache with zero
 *   requests; re-entering the same video never re-probes its candidates.
 * - A fully failed/unavailable probe settles as `unavailable`, never as a
 *   perpetual loading state; the player itself is never gated on the probe.
 */
export function useThumbnailTrack(
    videoId: string,
    candidates: readonly ThumbnailCandidate[],
): ThumbnailTrackState {
    const [state, setState] = useState<TaggedThumbnailState>(() => ({
        videoId,
        track: initialThumbnailState(videoId),
    }));

    // Keep the latest candidates in a ref so the effect only re-runs when the
    // video actually changes, not when a parent re-renders with a new array.
    const candidatesRef = useRef(candidates);
    candidatesRef.current = candidates;

    useEffect(() => {
        const handle = runThumbnailProbe(videoId, candidatesRef.current, (track) => {
            setState({ videoId, track });
        });
        if (!handle) return undefined;

        // React cleanup covers in-app video switches and route unmounts. A
        // hard navigation / tab close (e.g. the user leaving the detail page
        // via the address bar) does not run React effects, so abort explicitly
        // on pagehide: the probe's signal is cancelled and no late candidate
        // request or callback can survive the teardown.
        const dispose = () => handle.dispose();
        if (typeof window !== "undefined") {
            window.addEventListener("pagehide", dispose);
        }

        return () => {
            if (typeof window !== "undefined") {
                window.removeEventListener("pagehide", dispose);
            }
            handle.dispose();
        };
    }, [videoId]);

    // Residue guard: never expose another video's resolved track. Until this
    // video's own run applies a tagged state, report a neutral loading state.
    return state.videoId === videoId ? state.track : LOADING_STATE;
}
