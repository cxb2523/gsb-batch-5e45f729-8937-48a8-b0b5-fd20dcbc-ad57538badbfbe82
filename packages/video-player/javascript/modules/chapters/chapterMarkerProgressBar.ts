import videojs from 'video.js';
import type Player from 'video.js/dist/types/player';
import { CleanupRegistry } from '../../utils';

const Component = videojs.getComponent('Component');

export const CHAPTER_MARKER_COMPONENT_NAME = 'ChapterMarkersProgressBarControl';

export interface ChapterMarker {
  startTime: number;
  endTime: number;
  label: string;
}

interface ChapterMarkersProgressBarControlOptions {
  chapters?: ChapterMarker[];
  children?: any[];
  className?: string;
  [key: string]: unknown;
}

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

/**
 * Read the player's current duration. Returns 0 while the new source's
 * metadata is not available yet (never a previous source's duration).
 */
function readPlayerDuration(player: Player): number {
  let duration: number;
  try {
    duration = Number(player.duration());
  } catch {
    return 0;
  }
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

/**
 * Find the chapter active at `time`. The last chapter extends to the media
 * duration when its parsed end time is shorter (manual chapter objects only
 * declare start times).
 */
export function findChapterForTime(
  chapters: ChapterMarker[],
  time: number,
  duration?: number
): ChapterMarker | undefined {
  if (!chapters.length || !Number.isFinite(time)) return undefined;
  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i];
    const isLast = i === chapters.length - 1;
    const end = isLast && duration && Number.isFinite(duration)
      ? Math.max(chapter.endTime, duration)
      : chapter.endTime;
    if (time >= chapter.startTime && time < end) {
      return chapter;
    }
  }
  // At the exact end of the media, fall back to the last chapter.
  if (chapters.length && duration && time >= duration - 1e-3) {
    return chapters[chapters.length - 1];
  }
  return undefined;
}

/**
 * The class for chapter markers rendered on the progress bar.
 *
 * The component is created once per player and updated in place via
 * {@link setChapters}, so reloading the same source (or switching chapter
 * language) never stacks duplicate markers or hover tooltips. All DOM it
 * creates lives inside the progress holder and is removed on reset/dispose.
 */
export class ChapterMarkersProgressBarControl extends Component {
  private chapterTooltipContainer_: HTMLDivElement | null = null;
  private chapterBoundaries_: HTMLElement[] = [];
  private chapters_: ChapterMarker[] = [];
  private readonly playerRef_: Player;
  private readonly cleanup_ = new CleanupRegistry();
  private hoverAttached_ = false;
  private ariaObserver_: MutationObserver | null = null;
  private seekBarEl_: HTMLElement | null = null;
  private ariaSuffix_ = '';
  private disposed_ = false;
  // Cached hover-tooltip measurement so mousemove does not force a reflow
  // (offsetWidth) on every event; re-measure only when the chapter label changes.
  private tooltipLabel_ = '';
  private tooltipWidth_ = 0;

  constructor(player: Player, options: ChapterMarkersProgressBarControlOptions = {}) {
    super(player, options as any);
    this.playerRef_ = player;
    this.chapters_ = Array.isArray(options.chapters)
      ? options.chapters.map((chapter) => ({ ...chapter }))
      : [];

    // Re-position markers as soon as the (new) duration is known or changes.
    // Using the live player duration guarantees markers never use the old
    // source's duration after a source switch.
    this.cleanup_.registerVideoJsListener(player, 'durationchange', this.handleDurationChange_);
    this.cleanup_.registerVideoJsListener(player, 'loadedmetadata', this.handleDurationChange_);
    // A new source starts loading: drop every marker/tooltip immediately and
    // wait for the new duration + chapter data before rendering again.
    this.cleanup_.registerVideoJsListener(player, 'loadstart', this.handleLoadStart_);

    player.ready(() => {
      if (this.disposed_ || player.isDisposed()) return;
      this.renderMarkers_();
      this.attachHoverHandlers_();
      this.setupChapterToSeekBarValueText_();
    });
  }

  /**
   * Replace the displayed chapter set. Called on initial load and on every
   * subtitle-language switch. The progress bar itself stays interactive even
   * when the list is empty.
   */
  setChapters(chapters: ChapterMarker[]): void {
    if (this.disposed_) return;
    this.chapters_ = Array.isArray(chapters)
      ? chapters.map((chapter) => ({ ...chapter }))
      : [];
    this.ariaSuffix_ = '';
    // Hide any tooltip belonging to the previous language/source right away.
    if (this.chapterTooltipContainer_) {
      this.chapterTooltipContainer_.style.display = 'none';
      this.chapterTooltipContainer_.textContent = '';
    }
    this.renderMarkers_();
    this.applySeekBarAriaValueText_();
  }

  /** Remove all marker DOM and chapter data (used on source teardown). */
  reset(): void {
    this.setChapters([]);
  }

  isDisposed(): boolean {
    return this.disposed_ || super.isDisposed();
  }

  private handleLoadStart_ = (): void => {
    if (this.disposed_) return;
    this.chapters_ = [];
    this.ariaSuffix_ = '';
    this.clearMarkerDom_();
  };

  private handleDurationChange_ = (): void => {
    if (this.disposed_) return;
    this.renderMarkers_();
    this.applySeekBarAriaValueText_();
  };

  private getProgressHolder_(): HTMLElement | null {
    const playerEl = this.playerRef_.el();
    if (!playerEl) return null;
    return playerEl.querySelector<HTMLElement>('.vjs-progress-holder');
  }

  /**
   * Remove previously rendered boundary markers and the tooltip container.
   * Unlike the old implementation this never disposes the Component itself,
   * so the hover/ARIA wiring stays alive across chapter-language updates.
   */
  private clearMarkerDom_(): void {
    this.chapterBoundaries_.forEach((boundary) => {
      boundary.remove();
    });
    this.chapterBoundaries_ = [];

    if (this.chapterTooltipContainer_) {
      this.chapterTooltipContainer_.remove();
      this.chapterTooltipContainer_ = null;
    }
    this.tooltipLabel_ = '';
    this.tooltipWidth_ = 0;
  }

  /**
   * Creates the visual elements for chapter markers and a single tooltip
   * container, positioned with the player's current valid duration.
   */
  private renderMarkers_(): void {
    if (this.disposed_) return;

    const duration = readPlayerDuration(this.playerRef_);
    // No valid duration for the current source yet: leave the bar clean.
    // durationchange/loadedmetadata will trigger a re-render.
    if (!duration) {
      this.clearMarkerDom_();
      return;
    }

    const playheadWell = this.getProgressHolder_();
    if (!playheadWell) return;

    this.clearMarkerDom_();

    // No chapters for the current source/language: leave the progress bar
    // completely free of chapter DOM (the bar itself stays fully usable).
    if (this.chapters_.length === 0) return;

    // A single tooltip container is reused for all hover positions.
    const tooltip = document.createElement('div');
    tooltip.className = 'vjs-chapter-tooltip-container';
    tooltip.style.display = 'none';
    playheadWell.appendChild(tooltip);
    this.chapterTooltipContainer_ = tooltip;

    this.chapters_.forEach((chapter, idx) => {
      // Only boundary markers between chapters are drawn.
      if (idx === 0) return;
      if (!Number.isFinite(chapter.startTime) || chapter.startTime < 0) return;
      if (chapter.startTime > duration) return;

      const leftPct = clamp01(chapter.startTime / duration) * 100;
      const boundary = document.createElement('div');
      boundary.className = 'vjs-chapter-boundary';
      boundary.style.left = `${leftPct}%`;
      boundary.setAttribute('aria-hidden', 'true');
      playheadWell.appendChild(boundary);
      this.chapterBoundaries_.push(boundary);
    });
  }

  /**
   * Attaches mouse move and leave handlers to the progress control.
   */
  private attachHoverHandlers_(): void {
    if (this.hoverAttached_) return;

    const playerWithControlBar = this.playerRef_ as unknown as {
      controlBar?: {
        progressControl?: {
          on(event: string, handler: (event: MouseEvent) => void): void;
          off(event: string, handler: (event: MouseEvent) => void): void;
          el(): HTMLElement;
        };
      };
    };
    const progressControl = playerWithControlBar.controlBar?.progressControl;
    if (!progressControl || typeof progressControl.on !== 'function') return;

    progressControl.on('mousemove', this.handleMouseMove_);
    progressControl.on('mouseleave', this.handleMouseLeave_);
    this.cleanup_.register(() => {
      progressControl.off('mousemove', this.handleMouseMove_);
      progressControl.off('mouseleave', this.handleMouseLeave_);
    });
    this.hoverAttached_ = true;
  }

  private handleMouseLeave_ = (): void => {
    if (this.chapterTooltipContainer_) {
      this.chapterTooltipContainer_.style.display = 'none';
    }
  };

  private handleMouseMove_ = (event: MouseEvent): void => {
    if (this.disposed_) return;

    const tooltip = this.chapterTooltipContainer_;
    const progressHolder = this.getProgressHolder_();
    if (!tooltip || !progressHolder) return;

    const duration = readPlayerDuration(this.playerRef_);
    if (!duration) {
      tooltip.style.display = 'none';
      return;
    }

    // Map the pointer against the actual seekable holder (not the whole
    // progress control, which includes horizontal padding), so marker
    // positions and chapter hit-testing share the same coordinate system.
    const holderRect = progressHolder.getBoundingClientRect();
    if (!holderRect.width) return;

    const pct = clamp01((event.clientX - holderRect.left) / holderRect.width);
    const time = pct * duration;
    const chapter = findChapterForTime(this.chapters_, time, duration);

    if (!chapter) {
      tooltip.style.display = 'none';
      return;
    }

    // Update text and measure only when the hovered chapter changes; reusing
    // the cached width avoids a forced reflow on every mousemove event.
    if (this.tooltipLabel_ !== chapter.label) {
      tooltip.textContent = chapter.label;
      tooltip.style.display = 'block';
      this.tooltipWidth_ = tooltip.offsetWidth || tooltip.scrollWidth;
      this.tooltipLabel_ = chapter.label;
    } else if (tooltip.style.display !== 'block') {
      tooltip.style.display = 'block';
    }

    const tooltipHalfWidth = this.tooltipWidth_ / 2;
    const holderWidth = holderRect.width;

    // Keep the tooltip fully inside the progress holder (and therefore inside
    // the player) at both ends. For labels wider than the holder, centre it.
    const preferredCenter = pct * holderWidth;
    const minCenter = Math.min(tooltipHalfWidth, holderWidth / 2);
    const maxCenter = Math.max(holderWidth - tooltipHalfWidth, holderWidth / 2);
    const clampedCenter = Math.max(minCenter, Math.min(maxCenter, preferredCenter));
    const leftPct = (clampedCenter / holderWidth) * 100;

    tooltip.style.left = `${leftPct}%`;
  };

  /**
   * Appends the current chapter to the seek bar's aria-valuetext ("0:05 of
   * 1:00, Chapter: Intro"), so keyboard and screen-reader users get the
   * chapter name that mouse users see in the hover tooltip (WCAG 1.3.1,
   * 2.1.1). Video.js rewrites the attribute as time moves, so we re-append
   * whenever it changes.
   */
  private setupChapterToSeekBarValueText_(): void {
    const seekBarEl = (this.playerRef_ as any).getChild?.('ControlBar')
      ?.getChild?.('ProgressControl')
      ?.getChild?.('SeekBar')
      ?.el?.() as HTMLElement | undefined;
    if (!seekBarEl || typeof MutationObserver === 'undefined') return;

    this.seekBarEl_ = seekBarEl;

    const observer = new MutationObserver(() => this.applySeekBarAriaValueText_());
    observer.observe(seekBarEl, { attributes: true, attributeFilter: ['aria-valuetext'] });
    this.ariaObserver_ = observer;

    this.cleanup_.register(() => {
      observer.disconnect();
      this.ariaObserver_ = null;
      // Remove our suffix if the seek bar still exists.
      const current = seekBarEl.getAttribute('aria-valuetext') || '';
      if (this.ariaSuffix_ && current.endsWith(this.ariaSuffix_)) {
        seekBarEl.setAttribute('aria-valuetext', current.slice(0, -this.ariaSuffix_.length));
      }
      this.ariaSuffix_ = '';
      this.seekBarEl_ = null;
    });

    this.applySeekBarAriaValueText_();
  }

  private applySeekBarAriaValueText_(): void {
    const seekBarEl = this.seekBarEl_;
    if (!seekBarEl || this.disposed_) return;

    const current = seekBarEl.getAttribute('aria-valuetext') || '';
    const base = this.ariaSuffix_ && current.endsWith(this.ariaSuffix_)
      ? current.slice(0, -this.ariaSuffix_.length)
      : current;

    const time = this.playerRef_.currentTime() ?? 0;
    const duration = readPlayerDuration(this.playerRef_);
    const chapter = findChapterForTime(this.chapters_, time, duration || undefined);
    this.ariaSuffix_ = chapter
      ? `, ${this.playerRef_.localize('Chapter: {1}', [chapter.label])}`
      : '';

    const next = base + this.ariaSuffix_;
    if (next !== current) {
      seekBarEl.setAttribute('aria-valuetext', next);
    }
  }

  /**
   * On dispose, remove all created elements and detach every listener.
   */
  dispose(): void {
    if (this.disposed_) {
      return;
    }
    this.disposed_ = true;

    this.clearMarkerDom_();
    this.ariaObserver_?.disconnect();
    this.ariaObserver_ = null;
    this.cleanup_.dispose();
    this.hoverAttached_ = false;

    super.dispose();
  }
}

videojs.registerComponent(CHAPTER_MARKER_COMPONENT_NAME, ChapterMarkersProgressBarControl);

export default ChapterMarkersProgressBarControl;

/**
 * Parses a WebVTT string into an array of chapter marker objects,
 * each of which contains startTime, endTime, and label.
 *
 * Supports `HH:MM:SS.mmm` and `MM:SS.mmm` timestamps (with `.` or `,`
 * fractional separators), optional cue identifiers and multi-line labels.
 */
export function parseChaptersFromVTT(vttData: string): ChapterMarker[] {
  const chapters: ChapterMarker[] = [];

  // Normalize newlines and split into cue blocks.
  const rawBlocks = vttData.replace(/\r\n|\r|\n/g, '\n').split(/\n{2,}/);

  for (const block of rawBlocks) {
    const lines = block.trim().split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) continue;

    // A valid cue block has a line containing "-->".
    const timeLineIndex = lines.findIndex((line) => /-->/.test(line));
    if (timeLineIndex === -1) continue;

    const timeLine = lines[timeLineIndex];
    const [startRaw, endRaw] = timeLine.split('-->').map((part) => part.trim());
    // Drop any cue settings appended after the end timestamp.
    const endTimestamp = (endRaw.split(/\s+/)[0] || '').trim();
    const startTime = timestampToSeconds(startRaw.split(/\s+/)[0] || '');
    const endTime = timestampToSeconds(endTimestamp);

    // The label is every line after the timing line (join multi-line labels).
    const label = lines
      .slice(timeLineIndex + 1)
      .join(' ')
      .trim();

    // Only add if label is non-empty and times are valid.
    if (label && !isNaN(startTime) && !isNaN(endTime) && endTime > startTime) {
      chapters.push({ startTime, endTime, label });
    }
  }

  return chapters;
}

/** Convert "HH:MM:SS.mmm" or "MM:SS.mmm" → seconds. */
function timestampToSeconds(timestamp: string): number {
  if (!timestamp) return NaN;
  const parts = timestamp.split(':');
  if (parts.length < 2 || parts.length > 3) return NaN;

  const hoursRaw = parts.length === 3 ? parts[0] : '0';
  const minutesRaw = parts.length === 3 ? parts[1] : parts[0];
  const secondsMillisRaw = parts.length === 3 ? parts[2] : parts[1];

  const [secondsRaw, millisRaw] = secondsMillisRaw.replace(',', '.').split('.');
  const hours = parseInt(hoursRaw, 10);
  const minutes = parseInt(minutesRaw, 10);
  const seconds = parseInt(secondsRaw, 10);
  const millis = parseInt(millisRaw || '0', 10);

  if ([hours, minutes, seconds, millis].some((value) => Number.isNaN(value))) return NaN;

  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}
