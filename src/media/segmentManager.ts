import { HTMLVideoElementWithControlsList } from '../types';
import { mediaSourcesMatch } from './mediaSource';

type SegmentChangeCallback = (
  from: string,
  to: string,
  mainVideoTimestamp?: number,
  isPlaying?: boolean,
) => void;

type PendingMainPlayback = {
  currentTime: number;
  isPlaying: boolean;
};

type SourceSwapHooks = {
  /** Runs immediately before `load()`, while the new generation is current. */
  beforeLoad?: () => void;
  /** Runs on the loadedmetadata event of this swap, if it is still current. */
  onReady?: () => void;
  /**
   * Explicit segment-change payload. When omitted the swap is internal (e.g.
   * a silent stream-token renewal) and no callback is emitted.
   */
  notify?: {
    mainVideoTimestamp?: number;
    isPlaying?: boolean;
  };
};

/**
 * Manages switching between the main video and branch segments.
 *
 * Invariants maintained by this class:
 *  - At any moment playback is in exactly one mode: main video or segment.
 *  - While a segment is active, the main video source and its position are
 *    preserved and are the only state used when resuming the main video.
 *  - Every source swap goes through {@link SegmentManager.switchSource}, which
 *    owns the single `loadedmetadata` listener for that swap. A monotonically
 *    increasing generation id guarantees stale listeners (from a superseded
 *    swap) can never touch the element, so rapid/interleaved switches and
 *    token refreshes converge to one correct result.
 *  - All registered listeners are removable on destroy, leaving no residual
 *    timers or media callbacks behind.
 */
export class SegmentManager {
  private videoElement: HTMLVideoElementWithControlsList;
  private _mainVideoSrc: string | null = null;
  private _mainVideoCurrentTime: number = 0;
  private segmentChangeCallback?: SegmentChangeCallback;

  /** Bumped on every source swap; listeners capture the generation they belong to. */
  private sourceGeneration = 0;
  /** Pending main-video playback intent applied once metadata has loaded. */
  private pendingMainPlayback: PendingMainPlayback | null = null;
  /** All currently registered loadedmetadata wrappers, for removal on destroy. */
  private loadedMetadataListeners = new Set<EventListener>();
  private destroyed = false;

  constructor(videoElement: HTMLVideoElementWithControlsList) {
    this.videoElement = videoElement;
    this.bindEvents();
  }

  private bindEvents(): void {
    this.videoElement.addEventListener('ended', this.handleVideoEnded);
  }

  /** Whether a branch segment (not the main video) is currently active. */
  public isSegmentActive(): boolean {
    return this._mainVideoSrc !== null;
  }

  private handleVideoEnded = (): void => {
    if (this.destroyed || !this.isSegmentActive()) return;

    const resumeSrc = this._mainVideoSrc as string;
    const resumeTime = this._mainVideoCurrentTime;
    const segmentSrc = this.videoElement.src;

    console.log('Segment ended. Resuming main video:', resumeSrc);

    // Leaving segment mode: clear the saved main state before swapping so the
    // element can never simultaneously be considered "in segment" and "main".
    this._mainVideoSrc = null;
    this._mainVideoCurrentTime = 0;

    this.switchSource(segmentSrc, resumeSrc, {
      beforeLoad: () => {
        this.pendingMainPlayback = { currentTime: resumeTime, isPlaying: true };
      },
      // Preserve the original resume broadcast: the saved main position and a
      // playing intent, even though segment mode was already cleared.
      notify: { mainVideoTimestamp: resumeTime, isPlaying: true },
    });
  };

  /**
   * The only place the element source is replaced. Bumps the generation so
   * every pending listener from an earlier swap becomes inert, then registers
   * exactly one loadedmetadata listener for the new generation.
   */
  private switchSource(from: string, to: string, hooks: SourceSwapHooks = {}): void {
    const generation = ++this.sourceGeneration;
    this.videoElement.src = to;
    if (hooks.notify) {
      this.segmentChangeCallback?.(
        from,
        to,
        hooks.notify.mainVideoTimestamp,
        hooks.notify.isPlaying,
      );
    }
    hooks.beforeLoad?.();
    this.videoElement.load();

    const listener: EventListener = () => {
      this.loadedMetadataListeners.delete(listener);
      if (this.destroyed || generation !== this.sourceGeneration) return;

      const pending = this.pendingMainPlayback;
      this.pendingMainPlayback = null;
      if (pending) {
        this.videoElement.currentTime = pending.currentTime;
        if (pending.isPlaying) {
          this.videoElement.play().catch((error) => {
            console.error('Error resuming main video playback:', error);
          });
        }
      }
      hooks.onReady?.();
    };
    this.loadedMetadataListeners.add(listener);
    this.videoElement.addEventListener('loadedmetadata', listener, { once: true });
  }

  /**
   * Switches to a branch segment, preserving the main video source and
   * position on first entry. Nested segment switches keep the originally
   * saved main position.
   */
  public playSegment(newSegmentUrl: string): void {
    if (this.destroyed) return;
    if (!this.isSegmentActive()) {
      this._mainVideoSrc = this.videoElement.src;
      this._mainVideoCurrentTime = this.videoElement.currentTime;
    }

    this.activateSegment(newSegmentUrl);
  }

  /**
   * Jumps directly to a segment with an externally supplied main-video anchor
   * (used by live sync). Overwrites the preserved main state.
   */
  public syncSegment(segmentUrl: string, mainVideoUrl: string, mainVideoTimestamp: number): void {
    if (this.destroyed) return;
    this._mainVideoSrc = mainVideoUrl;
    this._mainVideoCurrentTime = mainVideoTimestamp;
    this.activateSegment(segmentUrl);
  }

  /**
   * Returns the element to the main video (used by live sync). Any pending
   * segment resume is discarded and superseded listeners are invalidated.
   */
  public syncMainVideo(videoUrl: string): void {
    if (this.destroyed) return;
    const currentSrc = this.videoElement.src;
    this._mainVideoSrc = null;
    this._mainVideoCurrentTime = 0;
    this.pendingMainPlayback = null;
    if (mediaSourcesMatch(currentSrc, videoUrl)) return;

    this.switchSource(currentSrc, videoUrl, {
      // Matches the original live-sync return-to-main notification.
      notify: {},
    });
  }

  /**
   * Replaces the signed main-video URL after a stream token refresh.
   *
   * - While a segment is active the preserved main source is updated in place
   *   so the resume after the segment ends uses the renewed URL.
   * - While the main video is active its source is swapped immediately,
   *   preserving the current position and play/pause state.
   * No-op when the given URL does not identify the current main video.
   */
  public refreshMainVideoSource(currentUrl: string, refreshedUrl: string): void {
    if (this.destroyed) return;

    if (this.isSegmentActive()) {
      if (this._mainVideoSrc && mediaSourcesMatch(this._mainVideoSrc, currentUrl)) {
        this._mainVideoSrc = refreshedUrl;
      }
      return;
    }

    if (!mediaSourcesMatch(this.videoElement.src, currentUrl)) return;

    // If a main swap is already in flight (e.g. a segment just ended and its
    // metadata has not loaded yet), the element's currentTime is not meaningful.
    // Carry the pending intent forward so the renewed swap still converges on
    // the preserved position/state instead of resetting to zero.
    const currentTime = this.pendingMainPlayback
      ? this.pendingMainPlayback.currentTime
      : this.videoElement.currentTime;
    const wasPlaying = this.pendingMainPlayback
      ? this.pendingMainPlayback.isPlaying
      : !this.videoElement.paused;
    this.switchSource(currentUrl, refreshedUrl, {
      beforeLoad: () => {
        this.pendingMainPlayback = { currentTime, isPlaying: wasPlaying };
      },
      // A token renewal is transparent: no segment-change broadcast, so live
      // peers are not told to seek and no analytics event is duplicated.
    });
  }

  private activateSegment(newSegmentUrl: string): void {
    const currentSrc = this.videoElement.src;
    if (mediaSourcesMatch(currentSrc, newSegmentUrl)) return;

    this.switchSource(currentSrc, newSegmentUrl, {
      beforeLoad: () => {
        // Segments always start from their own beginning; any leftover main
        // playback intent from a superseded swap must not carry over.
        this.pendingMainPlayback = null;
      },
      onReady: () => {
        this.videoElement.play().catch((error) => {
          console.error('Error playing segment video:', error);
        });
        console.log('Playing segment video:', newSegmentUrl);
      },
      notify: { mainVideoTimestamp: this._mainVideoCurrentTime, isPlaying: true },
    });
  }

  public onSegmentChange(callback: SegmentChangeCallback): void {
    this.segmentChangeCallback = callback;
  }

  /**
   * Destroys the SegmentManager instance.
   * Removes every media listener so no residual callback can mutate the
   * element afterwards.
   */
  public destroy(): void {
    this.destroyed = true;
    this.videoElement.removeEventListener('ended', this.handleVideoEnded);
    for (const listener of this.loadedMetadataListeners) {
      this.videoElement.removeEventListener('loadedmetadata', listener);
    }
    this.loadedMetadataListeners.clear();
    this.pendingMainPlayback = null;
    this.segmentChangeCallback = undefined;
    this._mainVideoSrc = null;
    this._mainVideoCurrentTime = 0;
  }
}
