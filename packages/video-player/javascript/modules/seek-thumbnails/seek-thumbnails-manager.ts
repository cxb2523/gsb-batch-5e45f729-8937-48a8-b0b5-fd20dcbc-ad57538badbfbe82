import videojs from 'video.js';
import type Player from 'video.js/dist/types/player';
import type { IKPlayerOptions, SourceOptions } from '../../interfaces';
import { prepareSeekThumbnailVttSrc } from '../../utils';

const log = videojs.log.createLogger('videojs-seek-thumbnail');

/**
 * Cue parsed from WebVTT.
 */
type WebVTTCue = {
  startTime: number;
  endTime: number;
  settings: Record<string, string>;
  text: string;
};

interface ThumbnailFrame {
  startTime: number;
  endTime: number;
  url: URL;
}

export interface SeekThumbnailInitOptions {
  /** Abort signal for the VTT/URL requests of this initialization. */
  signal?: AbortSignal;
  /** Returns true once a newer source load or player disposal supersedes it. */
  isStale?: () => boolean;
}

interface ProgressControlLike {
  on(event: string, handler: (event: MouseEvent) => void): void;
  off(event: string, handler: (event: MouseEvent) => void): void;
  el(): HTMLElement;
}

/**
 * Owns the seek-thumbnail hover preview for ONE source.
 *
 * The factory is generation-aware: after every await it checks the abort
 * signal / stale predicate so a fetch that resolves after a source switch or
 * player disposal never creates a preview or attaches hover listeners.
 *
 * The instance is destroyed synchronously on the next source load and on
 * player disposal: its container is removed and only its own handlers are
 * unbound, so no hover response or background-driven UI write survives.
 */
export class SeekThumbnailsManager {
  private thumbnails_: ThumbnailFrame[] = [];
  private container_: HTMLDivElement | null = null;
  private thumbEl_: HTMLDivElement | null = null;
  private activeFrameKey_ = '';
  private mouseMoveHandler: ((e: MouseEvent) => void) | null = null;
  private mouseLeaveHandler: (() => void) | null = null;
  private playerDisposeHandler_: (() => void) | null = null;
  private player_: Player | null = null;
  private destroyed_ = false;

  /**
   * Build a new manager, fetch VTT, parse cues, create a container, and
   * attach hover handlers. Returns the newly created instance so the caller
   * can store it, or `null` when thumbnails are unavailable/stale.
   */
  static async initSeekThumbnails(
    player: Player,
    source: SourceOptions,
    playerOptions: IKPlayerOptions,
    initOptions: SeekThumbnailInitOptions = {}
  ): Promise<SeekThumbnailsManager | null> {
    const { signal, isStale } = initOptions;
    const isAborted = (): boolean =>
      Boolean(signal?.aborted || isStale?.() || player.isDisposed());

    try {
      // 1) Build the VTT URL (may sign via an async signer).
      const manifestUrl = await prepareSeekThumbnailVttSrc(source, playerOptions);
      if (isAborted()) return null;

      log.debug('Fetching VTT →', manifestUrl);
      const resp = await fetch(manifestUrl, signal ? { signal } : undefined);
      if (!resp.ok) {
        log.warn(`VTT fetch failed (${resp.status}); skipping seek thumbnails.`);
        return null;
      }
      const vttText = await resp.text();
      if (isAborted()) return null;

      // 2) Parse cues
      const cues = parseWebVTT(vttText);
      if (!cues.length) {
        log.warn('No cues in VTT; skipping thumbnails.');
        return null;
      }

      const thumbnails: ThumbnailFrame[] = [];
      for (const cue of cues) {
        try {
          thumbnails.push({
            startTime: cue.startTime,
            endTime: cue.endTime,
            url: new URL(cue.text.trim()),
          });
        } catch {
          // Skip cues whose sprite URL is invalid rather than failing the
          // whole thumbnail feature.
        }
      }
      if (!thumbnails.length) {
        log.warn('No valid thumbnail URLs in VTT; skipping thumbnails.');
        return null;
      }
      if (isAborted()) return null;

      // 3) Instantiate and wire the manager. This is the first moment the
      //    manager touches the DOM / attaches listeners.
      const manager = new SeekThumbnailsManager();
      manager.attach(player, thumbnails);
      return manager;
    } catch (err) {
      if ((err as { name?: string } | null)?.name === 'AbortError') {
        return null;
      }
      log.error('Error initializing seek thumbnails:', err);
      return null;
    }
  }

  /**
   * Create the preview container and bind hover handlers. Safe to call once
   * per instance.
   */
  private attach(player: Player, thumbnails: ThumbnailFrame[]): void {
    if (this.destroyed_) return;
    this.player_ = player;
    this.thumbnails_ = thumbnails;

    const playerEl = player.el();

    // Remove any stale container (e.g. an orphan from a superseded init).
    const oldContainer = playerEl.querySelector('.thumbnail-preview');
    oldContainer?.remove();

    const container = document.createElement('div');
    container.className = 'thumbnail-preview';
    container.style.display = 'none';

    // Reuse a single thumbnail element; only its sprite frame is swapped on
    // hover, avoiding per-mousemove DOM churn (which caused jank).
    const thumbEl = document.createElement('div');
    thumbEl.className = 'thumbnail';
    Object.assign(thumbEl.style, {
      position: 'absolute',
      pointerEvents: 'none',
      backgroundRepeat: 'no-repeat',
      backgroundSize: 'auto',
      transform: 'translateX(-50%) translateY(-100%)',
      width: '160px',
      height: '90px',
      display: 'block',
    } as Partial<CSSStyleDeclaration>);
    container.appendChild(thumbEl);

    playerEl.appendChild(container);
    this.container_ = container;
    this.thumbEl_ = thumbEl;

    const progress = getProgressControl(player);
    if (!progress) {
      // Without the progress control there is nowhere to hover; clean up.
      this.destroy(player);
      return;
    }

    this.mouseMoveHandler = (event: MouseEvent) => this.handleMouseMove(event);
    this.mouseLeaveHandler = () => {
      if (this.container_ && !this.destroyed_) {
        this.container_.style.display = 'none';
      }
    };

    progress.on('mousemove', this.mouseMoveHandler);
    progress.on('mouseleave', this.mouseLeaveHandler);

    // Defense-in-depth: if the player is disposed without the plugin calling
    // destroy(), tear this manager down so no handler can write to the DOM.
    this.playerDisposeHandler_ = () => this.destroy(player);
    player.on('dispose', this.playerDisposeHandler_);

    log.debug('SeekThumbnailsManager initialized');
  }

  /**
   * Remove this manager's container + unbind only our handlers and the
   * player dispose listener. Idempotent.
   */
  public destroy(player?: Player): void {
    if (this.destroyed_) return;
    this.destroyed_ = true;

    if (this.container_) {
      this.container_.remove();
      this.container_ = null;
    }
    this.thumbEl_ = null;
    this.activeFrameKey_ = '';

    const targetPlayer = player ?? this.player_;
    const progress = targetPlayer ? getProgressControl(targetPlayer) : null;

    if (progress) {
      if (this.mouseMoveHandler) {
        progress.off('mousemove', this.mouseMoveHandler);
      }
      if (this.mouseLeaveHandler) {
        progress.off('mouseleave', this.mouseLeaveHandler);
      }
    }

    if (targetPlayer && this.playerDisposeHandler_) {
      try {
        targetPlayer.off('dispose', this.playerDisposeHandler_);
      } catch {
        // Player may already be torn down.
      }
    }

    this.mouseMoveHandler = null;
    this.mouseLeaveHandler = null;
    this.playerDisposeHandler_ = null;
    this.thumbnails_ = [];
    this.player_ = null;
  }

  /**
   * Live duration for this source. Uses the player's current duration when
   * available; otherwise falls back to the last VTT cue end (which belongs
   * to THIS source's thumbnail manifest, never a previous video).
   */
  private resolveDuration(player: Player): number {
    try {
      const duration = Number(player.duration());
      if (Number.isFinite(duration) && duration > 0) return duration;
    } catch {
      // fall through to VTT-derived duration
    }
    const lastEnd = this.thumbnails_.reduce((max, frame) => Math.max(max, frame.endTime || 0), 0);
    return Number.isFinite(lastEnd) && lastEnd > 0 ? lastEnd : 0;
  }

  /**
   * Handle hover over the progress bar: look up the nearest thumbnail for the
   * hovered time and render it, clamped inside the player bounds at both ends.
   */
  private handleMouseMove(event: MouseEvent): void {
    if (this.destroyed_) return;
    const player = this.player_;
    const container = this.container_;
    const thumbEl = this.thumbEl_;
    if (!player || !container || !thumbEl) return;

    const progress = getProgressControl(player);
    if (!progress) return;

    const progressEl = progress.el();
    // Map against the seekable holder when present (same coordinate system as
    // the chapter markers); fall back to the whole progress control.
    const anchorEl =
      progressEl.querySelector<HTMLElement>('.vjs-progress-holder') ?? progressEl;
    const anchorRect = anchorEl.getBoundingClientRect();
    if (!anchorRect.width) return;

    const pct = Math.max(0, Math.min(1, (event.clientX - anchorRect.left) / anchorRect.width));
    const duration = this.resolveDuration(player);
    if (!duration) {
      container.style.display = 'none';
      return;
    }
    const time = pct * duration;

    const frame = nearestThumbnail(this.thumbnails_, time);
    if (!frame) {
      container.style.display = 'none';
      return;
    }

    // Swap the sprite frame only when the selected cue changes.
    const frameKey = frame.url.toString();
    if (this.activeFrameKey_ !== frameKey) {
      applyThumbnailFrame(thumbEl, frame.url);
      this.activeFrameKey_ = frameKey;
    }

    // Position relative to the PLAYER container (the preview container is a
    // direct child of the player element). Account for the progress anchor's
    // offset from the player's left edge.
    const playerEl = player.el();
    const playerRect = playerEl.getBoundingClientRect();
    const playerWidth = (playerEl as HTMLElement).offsetWidth || playerRect.width;

    const anchorLeftOffset = anchorRect.left - playerRect.left;
    const hoverPositionInPlayer = anchorLeftOffset + pct * anchorRect.width;

    // Clamp using the actual rendered frame width so the thumbnail (which is
    // centered on `left` via its own translateX(-50%)) never crosses the
    // player's left/right boundary.
    const frameWidth = getThumbnailWidthFromUrl(frame.url);
    const halfWidth = frameWidth / 2;
    const minLeft = Math.min(halfWidth, playerWidth / 2);
    const maxLeft = Math.max(playerWidth - halfWidth, playerWidth / 2);
    const clampedLeft = Math.max(minLeft, Math.min(maxLeft, hoverPositionInPlayer));

    container.style.left = `${clampedLeft}px`;
    container.style.display = 'block';
  }
}

function getProgressControl(player: Player): ProgressControlLike | null {
  const playerWithControlBar = player as unknown as {
    controlBar?: { progressControl?: ProgressControlLike };
  };
  return playerWithControlBar.controlBar?.progressControl ?? null;
}

/**
 * Extracts the thumbnail width from the VTT URL hash, or returns a default.
 */
function getThumbnailWidthFromUrl(url: URL): number {
  const match = url.hash.match(/xywh=(\d+),(\d+),(\d+),(\d+)/);
  if (match && match[3]) {
    return parseInt(match[3], 10);
  }
  return 160;
}

/** Apply a sprite frame (image + crop position/size) to the reusable thumb. */
function applyThumbnailFrame(thumbEl: HTMLDivElement, url: URL): void {
  thumbEl.style.backgroundImage = `url(${url.toString()})`;

  const match = url.hash.match(/xywh=(\d+),(\d+),(\d+),(\d+)/);
  if (match) {
    const [, x, y, w, h] = match;
    thumbEl.style.width = `${w}px`;
    thumbEl.style.height = `${h}px`;
    thumbEl.style.backgroundPosition = `-${x}px -${y}px`;
  } else {
    thumbEl.style.width = '160px';
    thumbEl.style.height = '90px';
    thumbEl.style.backgroundPosition = 'center center';
  }
}

/** Find the cue whose startTime is closest to t */
function nearestThumbnail(
  list: ThumbnailFrame[],
  t: number
): ThumbnailFrame | null {
  if (!list.length) return null;
  let best = list[0];
  let bestDiff = Math.abs(best.startTime - t);
  for (const item of list) {
    const diff = Math.abs(item.startTime - t);
    if (diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  return best;
}

/** Parse a WebVTT text blob into cue objects */
function parseWebVTT(input: string): WebVTTCue[] {
  const raw = input
    .replace(/\r\n|\r|\n/g, '\n')
    .replace(/\n\n+/g, '\n\n')
    .split('\n\n');
  const cueChunks = raw.filter((chunk) =>
    /\d{2}:\d{2}:\d{2}\.\d+ --> \d{2}:\d{2}:\d{2}\.\d+/.test(chunk)
  );
  return cueChunks.map(parseCue);
}

/** Parse one cue block */
function parseCue(chunk: string): WebVTTCue {
  const lines = chunk.split('\n');
  const idx = lines.findIndex((line) => / --> /.test(line));
  const [startRaw, endRaw] = lines[idx].split('-->').map((s) => s.trim());
  return {
    startTime: parseTimestamp(startRaw),
    endTime: parseTimestamp(endRaw.split(/\s+/)[0]),
    settings: {}, // unused for now
    text: lines.slice(idx + 1).join('\n'),
  };
}

/** Convert "hh:mm:ss.mmm" → seconds */
function parseTimestamp(ts: string): number {
  const [h, m, s] = ts.split(':');
  return Number(h) * 3600 + Number(m) * 60 + parseFloat(s);
}
