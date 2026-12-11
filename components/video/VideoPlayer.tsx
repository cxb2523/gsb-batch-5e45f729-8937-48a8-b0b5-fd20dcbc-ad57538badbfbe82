"use client";

import { MediaPlayer, MediaProvider, Poster } from "@vidstack/react";
import { DefaultAudioLayout, defaultLayoutIcons, DefaultVideoLayout } from "@vidstack/react/player/layouts/default";
import { useMemo } from "react";
import { useThumbnailTrack } from "@/components/video/useThumbnailTrack";
import type { ThumbnailCandidate } from "@/lib/thumbnail-probe";

export interface VideoPlayerProps {
    /**
     * Stable id of the video being played. Scopes thumbnail probing/caching
     * and keys the underlying player instance so a switch starts clean.
     */
    videoId: string;
    title: string;
    stream: string;
    poster: string;
    /** Current-pipeline thumbnail track (`<id>/sprite.vtt`). */
    thumbnailTrack: string;
    /**
     * Track preserved from the previous pipeline (`<id>/legacy/sprite.vtt`),
     * probed only when the current track is missing. Optional for callers
     * that only know the current URL.
     */
    legacyThumbnailTrack?: string;
    className?: string;
}

/**
 * Player shell. Every thumbnail resource handed to the layout is resolved
 * through a video-scoped, cancellable probe, so a mounted player only ever
 * shows the track that belongs to its own video:
 *
 * - the current track is preferred; the legacy track is the fallback;
 * - while probing, or after a switch before the new video's result lands,
 *   no (possibly foreign) track is passed to the layout;
 * - when neither track exists the slider keeps its native time-bubble state
 *   and an understandable, visible placeholder is shown; the stream itself
 *   is never gated on the probe, so playback always starts.
 *
 * `key={videoId}` on MediaPlayer forces a fresh player instance per video,
 * releasing the previous video's HLS buffers and thumbnail images instead of
 * letting them survive a switch inside the long-lived client tree.
 */
export default function VideoPlayer({
    videoId,
    title,
    stream,
    poster,
    thumbnailTrack,
    legacyThumbnailTrack,
    className,
}: VideoPlayerProps) {
    const candidates = useMemo<ThumbnailCandidate[]>(() => {
        const list: ThumbnailCandidate[] = [{ kind: "current", url: thumbnailTrack }];
        if (legacyThumbnailTrack && legacyThumbnailTrack !== thumbnailTrack) {
            list.push({ kind: "legacy", url: legacyThumbnailTrack });
        }
        return list;
    }, [thumbnailTrack, legacyThumbnailTrack]);

    const { status, url: thumbnailUrl } = useThumbnailTrack(videoId, candidates);

    // Only give the layout a track once it is known to exist AND to belong to
    // this video. `null` keeps the timeline in its native "time bubble only"
    // state: no empty thumbnail element and no broken/blank rail.
    const resolvedThumbnails = status === "ready" && thumbnailUrl ? thumbnailUrl : null;

    return (
        <div
            className="player-thumbnail-shell"
            data-video-id={videoId}
            data-thumbnail-status={status}
            data-thumbnail-url={resolvedThumbnails ?? ""}
        >
            <MediaPlayer
                key={videoId}
                autoPlay
                className={["player", className].filter(Boolean).join(" ")}
                title={title}
                src={stream}
                load="eager"
                aspectRatio="16 / 9"
            >
                <MediaProvider>
                    <Poster className="vds-poster" src={poster} alt="" />
                </MediaProvider>
                <DefaultAudioLayout icons={defaultLayoutIcons} />
                <DefaultVideoLayout icons={defaultLayoutIcons} thumbnails={resolvedThumbnails} />
            </MediaPlayer>

            {status === "unavailable" && (
                <p className="player-thumbnail-placeholder" role="status" data-thumbnail-placeholder="">
                    <span className="player-thumbnail-placeholder-icon" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <rect x="3" y="5" width="18" height="14" rx="2" />
                            <path d="m10 9 5 3-5 3V9Z" />
                            <path d="M3 15h18" />
                        </svg>
                    </span>
                    Thumbnail previews aren&apos;t available for this video.
                </p>
            )}
        </div>
    );
}
