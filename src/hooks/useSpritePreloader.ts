import { useEffect, useRef } from 'react';
import { PreviewThumbnail } from '../utils/parseThumbnailsVtt';
import { preloadImage, PreloadHandle } from '../utils/preloadImage';

/**
 * Warms up every sprite sheet of the current source on its first hover.
 *
 * - A sprite URL is downloaded once for the whole page: resolved images stay
 *   cached, so hovering, leaving and hovering again never reloads anything.
 * - Loads are owned by the source that requested them; when the source is
 *   superseded (or the component unmounts) its in-flight loads are cancelled,
 *   so rapid source switches cannot pile up orphaned downloads.
 * - Leaving the track does not cancel anything, so a re-hover shows the
 *   already-ready frames immediately.
 */
export function useSpritePreloader(
  isThumbActive: boolean,
  previewThumbnails: PreviewThumbnail[] | undefined
): void {
  const handles = useRef<PreloadHandle[]>([]);
  const startedFor = useRef<PreviewThumbnail[] | undefined>(undefined);

  // Source lifecycle: adopt its sprite URLs while this source is current and
  // release (cancel if in-flight and unowned) them once it is superseded.
  useEffect(() => {
    startedFor.current = undefined;
    handles.current = [];

    return () => {
      handles.current.forEach((handle) => handle.cancel());
      handles.current = [];
    };
  }, [previewThumbnails]);

  // Hover lifecycle: the actual download starts on the first hover only.
  useEffect(() => {
    if (
      !isThumbActive ||
      !previewThumbnails ||
      startedFor.current === previewThumbnails
    ) {
      return;
    }

    startedFor.current = previewThumbnails;

    handles.current = Array.from(
      new Set(previewThumbnails.map(({ url }) => url))
    ).map((url) => preloadImage(url));
  }, [isThumbActive, previewThumbnails]);
}
