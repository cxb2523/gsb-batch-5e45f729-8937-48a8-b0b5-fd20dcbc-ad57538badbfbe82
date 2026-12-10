import type Player from 'video.js/dist/types/player';
import type { SourceOptions, IKPlayerOptions } from '../../interfaces';
import {
  ChapterMarker,
  ChapterMarkersProgressBarControl,
  CHAPTER_MARKER_COMPONENT_NAME,
  parseChaptersFromVTT,
  findChapterForTime,
} from './chapterMarkerProgressBar';
import { prepareChaptersVttSrc, CleanupRegistry } from '../../utils';

/**
 * Data-only cache keyed by the exact chapter VTT URL.
 *
 * It is intentionally shared across players and sources (parsed chapter data is
 * immutable for a URL), but cached lists are NEVER applied to a player without
 * going through the active {@link ChapterController} session and generation
 * checks, so a stale fetch from an earlier source can never paint old chapters.
 */
const chapterUrlCache = new Map<string, ChapterMarker[]>();

// One controller per Video.js player.
const chapterControllers = new WeakMap<Player, ChapterController>();

/**
 * Tear down every chapter resource owned by a player's chapter controller.
 * Called from the ImageKit plugin's dispose hook so that player destruction
 * stops hover handling, timers and in-flight chapter requests from writing UI.
 */
export function disposeChapterController(player: Player): void {
  const controller = chapterControllers.get(player);
  if (controller) {
    controller.dispose();
    chapterControllers.delete(player);
  }
}

/**
 * Initialize chapter markers for the current source.
 *
 * Every call starts a new source session: all previous markers, tooltips,
 * chapter text tracks and subtitle-sync listeners are removed synchronously,
 * and any async result from an earlier session is discarded. Repeated calls
 * for the same source therefore never stack markers.
 */
export async function initChapterMarkers(
  player: Player,
  source: SourceOptions | SourceOptions[] | null,
  ikGlobalSettings: IKPlayerOptions
): Promise<void> {
  if (player.isDisposed()) return;

  let controller = chapterControllers.get(player);
  if (!controller || controller.isDisposed()) {
    controller = new ChapterController(player);
    chapterControllers.set(player, controller);
  }

  await controller.loadSource(source, ikGlobalSettings);
}

/** Remove all chapter-kind remote text tracks from the player. */
function removeChapterTextTracks(player: Player): void {
  const playerWithTextTracks = player as unknown as {
    remoteTextTracks(): TextTrackList;
    removeRemoteTextTrack(track: TextTrack): void;
  };
  const textTracks = playerWithTextTracks.remoteTextTracks();
  if (!textTracks) return;

  for (let i = textTracks.length - 1; i >= 0; i--) {
    if (textTracks[i].kind === 'chapters') {
      try {
        playerWithTextTracks.removeRemoteTextTrack(textTracks[i]);
      } catch {
        // The track list may already have been reset by a source change.
      }
    }
  }
}

/** Remove the chapter name display from the control-bar spacer. */
function removeChapterLabelDisplay(player: Player): void {
  const playerWithQuery = player as unknown as { $(selector: string): HTMLElement | null };
  const spacer = playerWithQuery.$('.vjs-control-bar .vjs-spacer') as HTMLElement | null;
  if (!spacer) return;
  spacer.classList.remove('vjs-control-bar-chapter-wrapper');
  const display = spacer.querySelector('.vjs-control-bar-chapter-display');
  if (display) {
    display.remove();
  }
}

/** Defensively remove chapter DOM that is not owned by the live marker component. */
function removeOrphanChapterDom(player: Player): void {
  const holder = player.el()?.querySelector('.vjs-progress-holder');
  if (!holder) return;
  holder.querySelectorAll('.vjs-chapter-boundary, .vjs-chapter-tooltip-container')
    .forEach((el) => el.remove());
}

/**
 * Per-player owner of the chapter UI lifecycle.
 *
 * Lifecycle rules enforced here:
 *  - A new source (`loadSource`) opens a new session and synchronously clears
 *    all old chapter UI; stale async continuations are rejected by session id.
 *  - Subtitle language switches are debounced and serialized by a switch
 *    sequence token, so only the last requested language is applied.
 *  - Missing/failed chapter data yields a clean progress bar (no markers,
 *    no stale names) instead of an error state.
 *  - `dispose()` removes listeners/timers, aborts fetches and tears down DOM.
 */
class ChapterController {
  private readonly player: Player;
  private sessionId_ = 0;
  private disposed_ = false;

  private marker_: ChapterMarkersProgressBarControl | null = null;
  private labelCleanup_: CleanupRegistry | null = null;
  private syncCleanup_: CleanupRegistry | null = null;
  private syncTimer_: ReturnType<typeof setTimeout> | null = null;
  private sessionAbort_: AbortController | null = null;

  /** Bumped for every language apply so superseded async switches are ignored. */
  private applySeq_ = 0;
  private currentLang_ = 'base';

  /** Chapter VTT URLs available for the current source, keyed by language. */
  private readonly languageUrls_ = new Map<string, string>();
  /** Resolved chapter lists for the current source, keyed by language. */
  private readonly languageLists_ = new Map<string, ChapterMarker[]>();
  /** In-flight per-language loads for the current source. */
  private readonly languageLoads_ = new Map<string, Promise<ChapterMarker[] | null>>();

  constructor(player: Player) {
    this.player = player;
  }

  isDisposed(): boolean {
    return this.disposed_;
  }

  async loadSource(
    source: SourceOptions | SourceOptions[] | null,
    ikGlobalSettings: IKPlayerOptions
  ): Promise<void> {
    // Synchronous reset happens before the first await so the old source's
    // markers/tooltip/label cannot survive the switch for even one frame.
    const session = this.beginSession_();

    if (!source) return;
    const src = Array.isArray(source) ? source[0] : source;
    if (!src || !src.chapters) return;

    try {
      if (typeof src.chapters === 'object' && 'url' in src.chapters) {
        // Method 2: explicit VTT URL.
        let vttUrl = src.chapters.url;
        if (ikGlobalSettings.signerFn) {
          vttUrl = await ikGlobalSettings.signerFn(vttUrl);
          if (!this.isCurrent_(session)) return;
        }

        const chapterList = await this.fetchChapters_(vttUrl);
        if (!this.isCurrent_(session)) return;

        if (chapterList && chapterList.length > 0) {
          this.languageUrls_.set('base', vttUrl);
          this.languageLists_.set('base', chapterList);
          this.applyLanguage_('base', chapterList, session);
        } else {
          this.clearChapterUi_();
        }
        return;
      }

      if (typeof src.chapters === 'object') {
        // Method 3: manual { [timeInSec]: title } map.
        const chapterList = this.buildManualChapters_(src.chapters as Record<number, string>);
        if (!this.isCurrent_(session)) return;

        if (chapterList.length > 0) {
          this.languageLists_.set('base', chapterList);
          this.applyLanguage_('base', chapterList, session);
        } else {
          this.clearChapterUi_();
        }
        return;
      }

      if (src.chapters === true) {
        // Method 1: ImageKit auto-generated chapters with translations.
        const { baseUrl, translatedUrls } = await prepareChaptersVttSrc(src, ikGlobalSettings);
        if (!this.isCurrent_(session)) return;

        this.languageUrls_.set('base', baseUrl);
        translatedUrls.forEach((url, langCode) => {
          this.languageUrls_.set(langCode, url);
        });

        const baseList = await this.fetchChapters_(baseUrl);
        if (!this.isCurrent_(session)) return;

        if (baseList && baseList.length > 0) {
          this.languageLists_.set('base', baseList);
          this.applyLanguage_('base', baseList, session);
        } else {
          // Base chapters are still generating or failed: keep the bar plain.
          // The subtitle sync is still wired so a translation that resolves
          // later can populate markers.
          this.clearChapterUi_();
        }

        // Pre-load translated chapter lists in the background. These writes
        // only populate the current session's data map; no UI is touched.
        translatedUrls.forEach((url, langCode) => {
          this.fetchChapters_(url)
            .then((list) => {
              if (list && list.length > 0 && this.isCurrent_(session)) {
                this.languageLists_.set(langCode, list);
              }
            })
            .catch(() => {
              // Fetch errors are already logged inside fetchChapters_.
            });
        });

        this.setupSubtitleChapterSync_(session);
      }
    } catch (error) {
      if (this.isCurrent_(session)) {
        this.player.log.error(
          `Failed to initialize chapters: ${error instanceof Error ? error.message : String(error)}`
        );
        this.clearChapterUi_();
      }
    }
  }

  /**
   * Start a new source session: invalidate all pending work and remove every
   * visible chapter artifact synchronously.
   */
  private beginSession_(): number {
    this.sessionId_ += 1;
    const session = this.sessionId_;
    // Invalidate any language switch whose async load is still in flight.
    this.applySeq_ += 1;

    if (this.syncTimer_ !== null) {
      clearTimeout(this.syncTimer_);
      this.syncTimer_ = null;
    }
    this.syncCleanup_?.dispose();
    this.syncCleanup_ = null;

    this.labelCleanup_?.dispose();
    this.labelCleanup_ = null;

    this.sessionAbort_?.abort();
    this.sessionAbort_ = new AbortController();

    this.languageUrls_.clear();
    this.languageLists_.clear();
    this.languageLoads_.clear();
    this.currentLang_ = 'base';

    removeChapterTextTracks(this.player);
    removeChapterLabelDisplay(this.player);
    this.marker_?.reset();
    removeOrphanChapterDom(this.player);

    return session;
  }

  private isCurrent_(session: number): boolean {
    return !this.disposed_ && session === this.sessionId_ && !this.player.isDisposed();
  }

  /**
   * Fetch and parse a chapter VTT. Results are cached by URL. A 202
   * (still generating), HTTP error or parse failure resolves to `null`;
   * an aborted fetch (source switched / player disposed) also resolves null.
   * The abort signal belongs to the current source session and is replaced on
   * every new session / disposal.
   */
  private async fetchChapters_(vttUrl: string): Promise<ChapterMarker[] | null> {
    const cached = chapterUrlCache.get(vttUrl);
    if (cached) return cached;

    const signal = this.sessionAbort_?.signal;
    try {
      const response = await fetch(vttUrl, signal ? { signal } : undefined);
      if (response.status === 202) {
        this.player.log(`Chapters for ${vttUrl} are still being generated`);
        return null;
      }
      if (!response.ok) {
        this.player.log.warn(`Chapter VTT fetch failed for ${vttUrl} with status: (${response.status})`);
        return null;
      }
      const data = await response.text();
      const chapterList = parseChaptersFromVTT(data);
      // Cache even an empty parse so a repeated request in the same page does
      // not hammer a URL that yields no chapters; a later source with a
      // different URL gets its own entry.
      chapterUrlCache.set(vttUrl, chapterList);
      return chapterList;
    } catch (error) {
      if ((error as { name?: string } | null)?.name === 'AbortError') {
        return null;
      }
      this.player.log.error(
        `Failed to fetch chapters for ${vttUrl}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }

  /** Build chapter markers from the manual `{ seconds: title }` map. */
  private buildManualChapters_(chapters: Record<number, string>): ChapterMarker[] {
    const entries = Object.entries(chapters)
      .map(([time, label]) => ({ startTime: Number(time), label: String(label) }))
      .filter((entry) => Number.isFinite(entry.startTime))
      .sort((a, b) => a.startTime - b.startTime);

    const duration = (() => {
      try {
        const value = Number(this.player.duration());
        return Number.isFinite(value) && value > 0 ? value : 0;
      } catch {
        return 0;
      }
    })();

    return entries.map((entry, index) => {
      const endTime =
        index < entries.length - 1
          ? entries[index + 1].startTime
          : duration || entry.startTime + 10;
      return { startTime: entry.startTime, endTime, label: entry.label };
    });
  }

  /**
   * Listen to subtitle/caption track changes and synchronize chapter language.
   * The listener is scoped to the current source session and removed on the
   * next source load or controller disposal.
   */
  private setupSubtitleChapterSync_(session: number): void {
    const registry = new CleanupRegistry();
    this.syncCleanup_ = registry;

    const scheduleSync = (): void => {
      if (!this.isCurrent_(session)) return;

      const targetLang = this.detectTargetChapterLang_();
      if (!targetLang) return;

      // No need to re-apply the language currently shown.
      if (targetLang === this.currentLang_ && this.languageLists_.has(targetLang)) {
        return;
      }

      if (this.syncTimer_ !== null) {
        clearTimeout(this.syncTimer_);
      }
      this.syncTimer_ = setTimeout(() => {
        this.syncTimer_ = null;
        if (!this.isCurrent_(session)) return;
        void this.switchToLanguage_(targetLang, session);
      }, 60);
    };

    // The TextTrackList instance is stable for the player's lifetime; video.js
    // swaps its tracks on source changes but keeps the list object.
    const textTracks = this.player.textTracks() as unknown as EventTarget | null;
    if (textTracks && typeof textTracks.addEventListener === 'function') {
      registry.registerEventListener(textTracks, 'change', scheduleSync as EventListener);
    }

    // Initial sync (e.g. a default translation track already showing).
    const initialTimer = setTimeout(scheduleSync, 0);
    registry.register(() => clearTimeout(initialTimer));
  }

  /**
   * Resolve the chapter language that matches the active subtitle track,
   * falling back to the source's base chapters when no matching translation
   * exists or subtitles are turned off.
   */
  private detectTargetChapterLang_(): string | null {
    const currentTextTracks = this.player.textTracks() as unknown as TextTrack[] | null;
    if (!currentTextTracks) return 'base';

    let activeLang: string | null = null;
    for (let i = 0; i < currentTextTracks.length; i++) {
      const track = currentTextTracks[i];
      if (
        track &&
        (track.kind === 'subtitles' || track.kind === 'captions') &&
        track.mode === 'showing'
      ) {
        activeLang = (track.language || 'en').toLowerCase();
        break;
      }
    }

    if (!activeLang) return 'base';
    if (this.languageUrls_.has(activeLang)) return activeLang;
    // The base auto-subtitle track often reports 'en' while the base chapter
    // track is stored under the internal 'base' key.
    if (this.languageUrls_.has('base')) return 'base';
    return activeLang;
  }

  /** Load (if needed) and apply the requested language, latest switch wins. */
  private async switchToLanguage_(langCode: string, session: number): Promise<void> {
    const seq = ++this.applySeq_;

    let chapterList = await this.ensureLanguageList_(langCode, session);

    if (!this.isCurrent_(session) || seq !== this.applySeq_) {
      return; // A newer switch (or source change) superseded this one.
    }

    // Missing/failed translation chapters: degrade to the base chapters when
    // available, otherwise render a clean bar. Never leave the previous
    // language's markers/names on screen.
    if ((!chapterList || chapterList.length === 0) && langCode !== 'base') {
      const baseList = this.languageLists_.get('base');
      if (baseList && baseList.length > 0) {
        chapterList = baseList;
        langCode = 'base';
      }
    }

    if (!chapterList || chapterList.length === 0) {
      this.clearChapterUi_();
      this.currentLang_ = langCode;
      return;
    }

    this.applyLanguage_(langCode, chapterList, session);
  }

  /** Resolve a language's chapter list, de-duplicating concurrent loads. */
  private ensureLanguageList_(
    langCode: string,
    session: number
  ): Promise<ChapterMarker[] | null> {
    const resolved = this.languageLists_.get(langCode);
    if (resolved) return Promise.resolve(resolved);

    const inflight = this.languageLoads_.get(langCode);
    if (inflight) return inflight;

    const url = this.languageUrls_.get(langCode);
    if (!url) return Promise.resolve(null);

    const load = this.fetchChapters_(url)
      .then((list) => {
        if (list && list.length > 0 && this.isCurrent_(session)) {
          this.languageLists_.set(langCode, list);
        }
        this.languageLoads_.delete(langCode);
        return list;
      })
      .catch(() => {
        this.languageLoads_.delete(langCode);
        return null;
      });

    this.languageLoads_.set(langCode, load);
    return load;
  }

  /** Ensure the single persistent marker component exists. */
  private ensureMarker_(): ChapterMarkersProgressBarControl | null {
    if (this.marker_ && !this.marker_.isDisposed()) {
      return this.marker_;
    }

    const existing = this.player.getChild(
      CHAPTER_MARKER_COMPONENT_NAME
    ) as ChapterMarkersProgressBarControl | undefined;
    if (existing && !existing.isDisposed()) {
      this.marker_ = existing;
      return existing;
    }

    if (existing) {
      try {
        existing.dispose();
      } catch {
        // ignore
      }
    }

    this.marker_ = this.player.addChild(CHAPTER_MARKER_COMPONENT_NAME, {
      chapters: [],
    }) as ChapterMarkersProgressBarControl;
    return this.marker_;
  }

  /**
   * Apply a chapter list for one language: replace the chapter text track
   * (Chapters menu + control-bar label) and update the persistent markers.
   */
  private applyLanguage_(
    langCode: string,
    chapterList: ChapterMarker[],
    session: number
  ): void {
    if (!this.isCurrent_(session) || chapterList.length === 0) return;

    this.currentLang_ = langCode;

    // Swap the chapter text track and label listeners for the new language.
    removeChapterTextTracks(this.player);
    this.labelCleanup_?.dispose();
    this.labelCleanup_ = null;
    removeChapterLabelDisplay(this.player);

    const marker = this.ensureMarker_();
    marker?.setChapters(chapterList);

    try {
      const trackElement = this.player.addRemoteTextTrack(
        {
          kind: 'chapters',
          default: true,
        },
        false
      ) as unknown as HTMLTrackElement;

      const track = trackElement?.track;
      if (track) {
        chapterList.forEach((chapter) => {
          const endTime =
            Number.isFinite(chapter.endTime) && chapter.endTime > chapter.startTime
              ? chapter.endTime
              : chapter.startTime + 1;
          try {
            track.addCue(new VTTCue(chapter.startTime, endTime, chapter.label));
          } catch {
            // Skip cues the platform rejects; markers still use chapterList.
          }
        });

        this.setupChapterLabelDisplay_(track, chapterList);
      }

      // Refresh the Chapters button menu.
      const controlBar = this.player.getChild('ControlBar');
      const chaptersButton = controlBar?.getChild('ChaptersButton') as
        | { update?: () => void }
        | undefined;
      if (chaptersButton && typeof chaptersButton.update === 'function') {
        chaptersButton.update();
      }
    } catch (error) {
      this.player.log.warn(`Failed to create chapter text track: ${error}`);
      // Markers are already rendered; the progress bar remains fully usable.
    }
  }

  /** Remove all chapter UI for the current session (missing/failed data). */
  private clearChapterUi_(): void {
    removeChapterTextTracks(this.player);
    this.labelCleanup_?.dispose();
    this.labelCleanup_ = null;
    removeChapterLabelDisplay(this.player);
    this.marker_?.setChapters([]);
  }

  /**
   * Show the current chapter name in the control-bar spacer and keep it in
   * sync with the active chapter cue (with an immediate time-based fallback).
   */
  private setupChapterLabelDisplay_(
    chaptersTrack: TextTrack,
    chapterList: ChapterMarker[]
  ): void {
    const playerWithQuery = this.player as unknown as {
      $?(selector: string): HTMLElement | null;
    };

    const spacer = playerWithQuery.$?.('.vjs-control-bar .vjs-spacer') as HTMLElement | null;
    if (!spacer) {
      this.player.log.warn('Control bar spacer not found, cannot setup chapter display');
      return;
    }

    let holder = spacer.querySelector('.vjs-control-bar-chapter-display') as HTMLElement | null;
    if (!holder) {
      holder = document.createElement('div');
      holder.className = 'vjs-control-bar-chapter-display';
      spacer.appendChild(holder);
    }
    spacer.classList.add('vjs-control-bar-chapter-wrapper');

    const updateLabel = (): void => {
      if (!holder) return;
      let text = '';
      try {
        const activeCues = chaptersTrack.activeCues
          ? (Array.from(chaptersTrack.activeCues) as VTTCue[])
          : [];
        if (activeCues.length > 0) {
          text = activeCues[0]?.text || '';
        }
      } catch {
        text = '';
      }

      if (!text) {
        let currentTime = 0;
        let duration = 0;
        try {
          currentTime = this.player.currentTime() ?? 0;
          const d = Number(this.player.duration());
          duration = Number.isFinite(d) && d > 0 ? d : 0;
        } catch {
          // ignore
        }
        const chapter = findChapterForTime(chapterList, currentTime, duration || undefined);
        if (chapter) text = chapter.label;
      }

      holder.textContent = text;
    };

    const registry = new CleanupRegistry();
    this.labelCleanup_ = registry;
    registry.registerEventListener(chaptersTrack as unknown as EventTarget, 'cuechange', updateLabel as EventListener);
    updateLabel();
  }

  /** Release every resource; idempotent. */
  dispose(): void {
    if (this.disposed_) return;
    this.disposed_ = true;
    this.sessionId_ += 1;
    this.applySeq_ += 1;

    if (this.syncTimer_ !== null) {
      clearTimeout(this.syncTimer_);
      this.syncTimer_ = null;
    }
    this.syncCleanup_?.dispose();
    this.syncCleanup_ = null;
    this.labelCleanup_?.dispose();
    this.labelCleanup_ = null;

    this.sessionAbort_?.abort();
    this.sessionAbort_ = null;

    this.languageUrls_.clear();
    this.languageLists_.clear();
    this.languageLoads_.clear();

    removeChapterTextTracks(this.player);
    removeChapterLabelDisplay(this.player);

    if (this.marker_) {
      this.marker_.dispose();
      this.marker_ = null;
    }
  }
}
