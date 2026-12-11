/**
 * URLs for the files the transcoder writes for each video
 * (see subatic-transcoding: HLS stream, sprite thumbnails, card previews, poster).
 * Server-only: PROCESSED_VIDEO_URL is not exposed to the browser.
 */
function processedVideoBaseUrl(): string {
    const url = process.env.PROCESSED_VIDEO_URL?.replace(/\/+$/, "");
    if (!url) {
        throw new Error("PROCESSED_VIDEO_URL is not defined");
    }
    return url;
}

export function videoMedia(id: string) {
    const base = `${processedVideoBaseUrl()}/${id}`;
    return {
        stream: `${base}/master.m3u8`,
        // Current pipeline writes sprite.vtt + sprite.jpg at the video root.
        thumbnailTrack: `${base}/sprite.vtt`,
        // Videos backfilled from the old pipeline keep their previous
        // sprite.vtt/sprite.jpg pair under /legacy for rollback
        // (see subatic-transcoding src/backfill.py: REPLACED_FILES backup).
        // Videos that were never re-transcoded still serve their original
        // root sprite.vtt, which is the same URL as thumbnailTrack above.
        legacyThumbnailTrack: `${base}/legacy/sprite.vtt`,
        poster: `${base}/poster.jpg`,
        previewShort: `${base}/short.webp`,
        previewLong: `${base}/long.mp4`,
        // Videos transcoded before the WebP/MP4 previews only have these.
        legacyPreviewShort: `${base}/short.gif`,
        legacyPreviewLong: `${base}/long.gif`,
    };
}

export type VideoMedia = ReturnType<typeof videoMedia>;
