import {
  CDGPlayer,
  HEIGHT,
  WIDTH,
  type CdgRenderContext,
} from '@cxing/media-parser-cdg';
import { createScopedLogger } from '@cxing/logger';
import {
  createLoader,
  type CdgLoader,
  LoaderError,
  type LoadedTrack,
  type LoadedTrackMediaKind,
  type LoaderInput,
  type LoaderOptions,
  loadInWorker,
} from '@cxing/media-loader';
import { createRenderer, type CdgRenderer } from './renderer.js';
import {
  createAudioEngine,
  type CdgAudioEngine,
  type PlayerAudioEngineMode,
} from './audio-engine.js';
import {
  MAX_PITCH_SEMITONES,
  MAX_SEEK_PERCENT,
  MAX_TEMPO,
  MAX_VOLUME,
  MIN_PITCH_SEMITONES,
  MIN_SEEK_PERCENT,
  MIN_TEMPO,
  MIN_VOLUME,
} from './utils/player.constants.js';
import {
  asMilliseconds,
  canElementPlayMimeType,
  clamp,
  createInitialState,
} from './utils/player.functions.js';

/** Playback lifecycle states for high-level player consumers. */
export type PlayerStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'error';

/** Snapshot of externally observable player state. */
export interface PlayerState {
  status: PlayerStatus;
  trackId: string | null;
  currentTimeMs: number;
  durationMs: number;
  volume: number;
  playbackRate: number;
  pitchSemitones: number;
}

/** Input options for load requests. */
export interface PlayerLoadOptions {
  input: LoaderInput;
  loaderOptions?: LoaderOptions;
  autoplay?: boolean;
}

/** Construction options for CdgPlayer runtime wrapper. */
export interface CdgPlayerOptions {
  canvas: HTMLCanvasElement;
  audio: HTMLAudioElement;
  video?: HTMLVideoElement;
  loader?: CdgLoader;
  debug?: boolean;
  renderMode?: 'auto' | 'main-thread' | 'worker';
  loadTransport?: 'auto' | 'main-thread' | 'worker';
  audioEngineMode?: PlayerAudioEngineMode;
}

/** Event detail payload for `statechange` events. */
export interface PlayerStateChangeDetail {
  previous: PlayerState;
  next: PlayerState;
}

type CdgCorePlayerAsyncLoad = CDGPlayer & {
  loadAsync?: (args: {
    data: Uint8Array;
    signal?: AbortSignal;
  }) => Promise<CDGPlayer>;
};

/**
 * Creates an abort error that callers can distinguish from real load failures.
 * Superseded and post-dispose loads reject with this shape so they can be
 * ignored without surfacing a user-facing error.
 */
const createLoadAbortError = (): Error => {
  const error = new Error('Player load was superseded.');
  error.name = 'AbortError';
  return error;
};

/**
 * Returns true when a rejected `load()` promise was aborted rather than failing.
 *
 * Aborts happen when a newer load supersedes an older one, when the caller's
 * `loaderOptions.signal` fires, or when the player was disposed mid-load. UI
 * layers should ignore these instead of showing a load failure.
 */
export const isLoadAbortError = ({
  errorValue,
}: {
  errorValue: unknown;
}): boolean =>
  errorValue instanceof Error && errorValue.name === 'AbortError';

/**
 * High-level karaoke player that orchestrates loading and audio playback.
 * CDG rendering/synchronization are enabled only when the loaded track includes
 * a graphics stream.
 */
export class CdgPlayer extends EventTarget {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly audio: HTMLAudioElement;
  private readonly video: HTMLVideoElement | null;
  private readonly loader: CdgLoader;
  private readonly ownsLoader: boolean;
  private readonly logger: ReturnType<typeof createScopedLogger>;
  private readonly debug: boolean;
  private readonly loadTransport: 'auto' | 'main-thread' | 'worker';
  private readonly cdgPlayer: CDGPlayer;
  private readonly renderer: CdgRenderer;
  private readonly audioEngineMode: PlayerAudioEngineMode;
  private readonly audioEnginesByMedia = new Map<
    HTMLMediaElement,
    CdgAudioEngine
  >();

  private audioEngine: CdgAudioEngine;
  private activeMedia: HTMLMediaElement;
  private activeMediaKind: LoadedTrackMediaKind = 'audio';

  private state: PlayerState = createInitialState();
  private currentObjectUrl: string | null = null;
  private hasGraphicsTrack = false;
  private disposed = false;

  /**
   * Monotonically increasing token identifying the newest load request.
   * Any async continuation whose token no longer matches is stale and must not
   * mutate state, media elements, or resources.
   */
  private loadGeneration = 0;
  private activeLoad: {
    generation: number;
    controller: AbortController;
  } | null = null;

  /**
   * Media element currently holding the active track's object URL. Tracked
   * separately so the URL can be revoked even if attachment fails midway or the
   * active element changes.
   */
  private boundMedia: HTMLMediaElement | null = null;

  /**
   * Load generation that owns the currently bound object URL/media source.
   * Ownership is tracked so a superseded or failed request releases only the
   * resources it created, never the newer song's.
   */
  private boundGeneration: number | null = null;

  /**
   * When true, media element events are ignored. This is set while a new track
   * is being torn down/attached so stale `timeupdate`, `play`, `pause`, and
   * `ended` events from the previous song cannot mutate state or re-sync
   * graphics for the incoming track.
   */
  private mediaEventsSuppressed = false;

  /**
   * Creates a player bound to canvas/audio elements and optional strategy overrides.
   */
  constructor({
    canvas,
    audio,
    video,
    loader,
    debug = false,
    renderMode = 'auto',
    loadTransport = 'auto',
    audioEngineMode = 'auto',
  }: CdgPlayerOptions) {
    super();
    this.canvas = canvas;
    this.audio = audio;
    this.video = video ?? null;
    this.debug = debug;
    this.logger = createScopedLogger({ scope: 'cdg-player', debug });
    this.loader = loader ?? createLoader({ debug });
    this.ownsLoader = !loader;
    this.loadTransport = loadTransport;
    this.audioEngineMode = audioEngineMode;
    this.activeMedia = this.audio;

    this.canvas.width = WIDTH;
    this.canvas.height = HEIGHT;

    const resolvedContext = this.canvas.getContext('2d');
    if (!resolvedContext) {
      throw new Error('Unable to create 2D context for karaoke player canvas.');
    }

    this.ctx = resolvedContext;
    this.ctx.imageSmoothingEnabled = false;

    this.renderer = createRenderer({
      mode: renderMode,
      canvas: this.canvas,
      ctx: this.ctx,
    });

    this.audioEngine = createAudioEngine({
      media: this.activeMedia,
      mode: audioEngineMode,
      debug,
    });
    this.audioEnginesByMedia.set(this.activeMedia, this.audioEngine);

    this.cdgPlayer = new CDGPlayer({
      afterRender: (renderContext: CdgRenderContext) => {
        this.renderer.render({ renderContext });
      },
    });

    this.audio.preload = 'auto';
    if (this.video) {
      this.video.preload = 'auto';
      this.video.controls = false;
      this.video.playsInline = true;
    }

    this.bindMediaListeners({ media: this.activeMedia });
  }

  /**
   * Returns immutable player state snapshot.
   */
  getState(): Readonly<PlayerState> {
    return this.state;
  }

  /**
   * Loads track assets and prepares playback for either karaoke (audio+graphics)
   * or audio-only content.
   *
   * The newest `load()` call always wins: starting a load immediately stops and
   * detaches the previously loaded song, and any superseded in-flight load
   * rejects with an `AbortError` without mutating state or resources.
   * After `dispose()`, further load attempts reject immediately.
   */
  async load({
    input,
    loaderOptions,
    autoplay = false,
  }: PlayerLoadOptions): Promise<LoadedTrack> {
    if (this.disposed) {
      throw createLoadAbortError();
    }

    const generation = this.loadGeneration + 1;
    this.loadGeneration = generation;

    // Supersede any in-flight request before touching the stage, so old work
    // cannot race the new song's attachment.
    const previousLoad = this.activeLoad;
    this.activeLoad = null;
    previousLoad?.controller.abort();

    const controller = new AbortController();
    this.activeLoad = { generation, controller };

    // Stop the outgoing song before the new one starts loading. This covers
    // audio, graphics, progress, and stage video from the previous track.
    this.transitionOutCurrentTrack();

    if (!this.isGenerationCurrent({ generation })) {
      throw createLoadAbortError();
    }

    this.applyState({
      status: 'loading',
      trackId: null,
      currentTimeMs: 0,
      durationMs: 0,
    });
    this.logger.debug({
      message: 'load:start',
      inputKind: input.kind,
      loadTransport: this.loadTransport,
      autoplay,
      generation,
    });

    const externalSignal = loaderOptions?.signal;
    const linkExternalAbort = (): void => {
      controller.abort();
    };

    try {
      const useWorkerLoader = this.shouldUseWorkerLoader();
      this.logger.debug({
        message: 'load:transport-selected',
        useWorkerLoader,
        loadTransport: this.loadTransport,
      });
      let loadedTrack: LoadedTrack;
      const effectiveLoaderOptions: LoaderOptions = {
        ...(loaderOptions ?? {}),
        debug: loaderOptions?.debug ?? this.debug,
        signal: controller.signal,
      };

      // Honor a caller-provided abort signal by linking it to this request.
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
        } else {
          externalSignal.addEventListener('abort', linkExternalAbort, {
            once: true,
          });
        }
      }

      if (useWorkerLoader) {
        try {
          loadedTrack = await loadInWorker({
            input,
            options: effectiveLoaderOptions,
          });
          this.logger.debug({
            message: 'load:worker-success',
            trackId: loadedTrack.trackId,
            sourceSummary: loadedTrack.sourceSummary,
          });
        } catch (errorValue: unknown) {
          this.logger.debug({ message: 'load:worker-error', errorValue });
          if (
            controller.signal.aborted ||
            !this.shouldFallbackToMainThreadLoad({ errorValue })
          ) {
            throw errorValue;
          }

          this.logger.debug({ message: 'load:fallback-main-thread' });

          loadedTrack = await this.loader.load({
            input,
            options: effectiveLoaderOptions,
          });
          this.logger.debug({
            message: 'load:main-thread-success-after-fallback',
            trackId: loadedTrack.trackId,
            sourceSummary: loadedTrack.sourceSummary,
          });
        }
      } else {
        loadedTrack = await this.loader.load({
          input,
          options: effectiveLoaderOptions,
        });
        this.logger.debug({
          message: 'load:main-thread-success',
          trackId: loadedTrack.trackId,
          sourceSummary: loadedTrack.sourceSummary,
        });
      }

      this.assertGenerationCurrent({ generation, controller });
      await this.attachLoadedTrack({ loadedTrack, generation, controller });
      this.assertGenerationCurrent({ generation, controller });

      this.applyState({
        status: 'ready',
        trackId: loadedTrack.trackId,
        currentTimeMs: 0,
        durationMs: 0,
      });

      if (autoplay) {
        this.assertGenerationCurrent({ generation, controller });
        await this.play();
      }

      this.logger.debug({
        message: 'load:ready',
        trackId: loadedTrack.trackId,
      });

      return loadedTrack;
    } catch (errorValue: unknown) {
      if (!this.isGenerationCurrent({ generation })) {
        // Superseded by a newer load or by dispose(): stay quiet, the winner
        // owns the player state and resources.
        this.logger.debug({
          message: 'load:superseded',
          generation,
        });
        throw createLoadAbortError();
      }

      // A failed (or externally aborted) attempt must leave the stage in a
      // retryable state: no dangling object URL, no half-bound media element,
      // no stale graphics.
      const externalAbort = controller.signal.aborted;
      this.rollbackFailedAttach({ generation });
      const reportedError = externalAbort
        ? createLoadAbortError()
        : errorValue;
      this.logger.error({ message: 'load:error', errorValue: reportedError });
      this.applyState({ status: 'error', currentTimeMs: 0, durationMs: 0 });
      this.dispatchEvent(
        new CustomEvent('error', { detail: { errorValue: reportedError } }),
      );
      throw reportedError;
    } finally {
      externalSignal?.removeEventListener('abort', linkExternalAbort);
      if (this.activeLoad?.generation === generation) {
        this.activeLoad = null;
      }
    }
  }

  /**
   * Starts media playback and, when graphics exist, advances CDG frame playback.
   */
  async play(): Promise<void> {
    if (this.disposed) {
      return;
    }

    const generationAtStart = this.loadGeneration;

    this.logger.debug({
      message: 'play:called',
      currentTime: this.activeMedia.currentTime,
      paused: this.activeMedia.paused,
      readyState: this.activeMedia.readyState,
      src: this.activeMedia.src,
      media: this.activeMedia,
    });
    try {
      await this.audioEngine.play();
      this.logger.debug({
        message: 'play:resolved',
        currentTime: this.activeMedia.currentTime,
        paused: this.activeMedia.paused,
        readyState: this.activeMedia.readyState,
        src: this.activeMedia.src,
        media: this.activeMedia,
      });
    } catch (err) {
      this.logger.debug({ message: 'play:error', errorValue: err });
    }

    // A load may have superseded playback while `play()` was awaiting; the new
    // song owns the stage and must not be marked as playing by stale work.
    if (this.disposed || this.loadGeneration !== generationAtStart) {
      return;
    }

    if (this.state.status === 'loading' || this.state.status === 'error') {
      return;
    }

    if (this.hasGraphicsTrack) {
      this.cdgPlayer.play();
    }
    this.applyState({ status: 'playing' });
  }

  /**
   * Pauses media playback and, when graphics exist, pauses CDG frame playback.
   */
  pause(): void {
    if (this.disposed) {
      return;
    }

    this.audioEngine.pause();
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.stop();
    }

    // A track switch is in progress; the incoming song owns the status.
    if (this.state.status === 'error' || this.state.status === 'loading') {
      return;
    }

    this.applyState({ status: 'paused' });
  }

  /**
   * Stops playback and rewinds to beginning.
   */
  stop(): void {
    if (this.disposed) {
      return;
    }

    this.pause();
    this.audioEngine.stop();
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.reset();
      this.cdgPlayer.render();
    }

    if (this.state.status === 'loading') {
      // Keep the loading status; only reset the timeline.
      this.applyState({ currentTimeMs: 0, durationMs: 0 });
      return;
    }

    this.applyState({
      status: this.state.trackId ? 'ready' : 'idle',
      currentTimeMs: 0,
    });
  }

  /**
   * Seeks by percentage of track duration and re-syncs CDG timing when graphics
   * are present.
   */
  seek({ percentage }: { percentage: number }): void {
    if (
      !Number.isFinite(this.activeMedia.duration) ||
      this.activeMedia.duration <= 0
    ) {
      return;
    }

    const clampedPercentage = clamp({
      value: percentage,
      min: MIN_SEEK_PERCENT,
      max: MAX_SEEK_PERCENT,
    });
    const targetSeconds = (clampedPercentage / 100) * this.activeMedia.duration;
    this.activeMedia.currentTime = targetSeconds;
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.sync({ ms: asMilliseconds({ seconds: targetSeconds }) });
    }
    this.applyState({
      currentTimeMs: asMilliseconds({ seconds: targetSeconds }),
    });
  }

  /**
   * Sets playback output volume.
   */
  setVolume({ value }: { value: number }): void {
    const nextVolume = clamp({
      value,
      min: MIN_VOLUME,
      max: MAX_VOLUME,
    });
    this.audioEngine.setVolume({ value: nextVolume });
    this.applyState({ volume: nextVolume });
  }

  /**
   * Backward-compatible alias for tempo adjustment.
   */
  setPlaybackRate({ value }: { value: number }): void {
    this.setTempo({ value });
  }

  /**
   * Sets tempo multiplier.
   */
  setTempo({ value }: { value: number }): void {
    const nextTempo = clamp({
      value,
      min: MIN_TEMPO,
      max: MAX_TEMPO,
    });
    this.audioEngine.setTempo({ value: nextTempo });
    this.applyState({ playbackRate: nextTempo });
  }

  /**
   * Sets key shift in semitones.
   */
  setPitchSemitones({ value }: { value: number }): void {
    const nextPitchSemitones = Math.round(
      clamp({
        value,
        min: MIN_PITCH_SEMITONES,
        max: MAX_PITCH_SEMITONES,
      }),
    );
    this.audioEngine.setPitchSemitones({ value: nextPitchSemitones });
    this.applyState({ pitchSemitones: nextPitchSemitones });
  }

  /**
   * Releases player resources and event listeners.
   *
   * Any load still in flight is aborted and its continuation becomes a no-op,
   * so a late-resolving loader can no longer touch DOM, state, or resources.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.logger.debug({ message: 'dispose:start' });
    this.loadGeneration += 1;
    this.activeLoad?.controller.abort();
    this.activeLoad = null;

    this.audioEngine.pause();
    this.audioEngine.stop();
    this.cdgPlayer.stop();

    this.unbindMediaListeners({ media: this.activeMedia });
    if (this.boundMedia && this.boundMedia !== this.activeMedia) {
      this.unbindMediaListeners({ media: this.boundMedia });
    }

    this.clearMediaSource({ media: this.audio });
    if (this.video) {
      this.clearMediaSource({ media: this.video });
    }
    this.releaseObjectUrl();
    this.boundMedia = null;
    this.boundGeneration = null;

    // Only mark the player disposed after synchronous teardown is complete, so
    // later async continuations early-return instead of touching anything.
    this.disposed = true;

    if (this.ownsLoader) {
      this.logger.debug({ message: 'dispose:loader' });
      this.loader.dispose();
    }

    this.logger.debug({ message: 'dispose:renderer' });
    this.renderer.dispose();
    this.logger.debug({ message: 'dispose:audioEngine' });
    for (const engine of new Set(this.audioEnginesByMedia.values())) {
      engine.dispose();
    }
    this.audioEnginesByMedia.clear();
    this.logger.debug({ message: 'dispose:done' });
  }

  /**
   * Stops and detaches the outgoing song so its media, graphics frame, and
   * timeline can no longer influence the incoming track.
   */
  private transitionOutCurrentTrack(): void {
    this.mediaEventsSuppressed = true;
    this.cdgPlayer.stop();

    this.audio.pause();
    if (this.video) {
      this.video.pause();
    }

    // Only release elements that actually held the outgoing song. Calling
    // load() on an untouched element would pointlessly reset it (and some host
    // media doubles treat load() as a real decode step).
    if (this.boundMedia) {
      this.clearMediaSource({ media: this.boundMedia });
    }
    for (const media of [this.audio, this.video]) {
      if (media && media !== this.boundMedia && media.hasAttribute('src')) {
        this.clearMediaSource({ media });
      }
    }
    this.releaseObjectUrl();
    this.boundMedia = null;
    this.boundGeneration = null;

    // Clear the last rendered graphics frame so the stage shows a blank slate
    // instead of the previous song while the new one loads.
    this.cdgPlayer.reset();
    this.cdgPlayer.render();
    this.hasGraphicsTrack = false;
    this.activeMediaKind = 'audio';
  }

  /**
   * Clears a media element's source and resets its playback state.
   */
  private clearMediaSource({ media }: { media: HTMLMediaElement }): void {
    try {
      media.pause();
    } catch {
      // Detached or media-less elements can throw on pause in some hosts.
    }
    media.removeAttribute('src');
    try {
      media.load();
    } catch {
      // jsdom/host media doubles may not implement load().
    }
  }

  /**
   * True while the given load token is still the newest one.
   */
  private isGenerationCurrent({ generation }: { generation: number }): boolean {
    return !this.disposed && generation === this.loadGeneration;
  }

  /**
   * Throws an abort error when a load continuation has been superseded.
   */
  private assertGenerationCurrent({
    generation,
    controller,
  }: {
    generation: number;
    controller: AbortController;
  }): void {
    if (controller.signal.aborted || !this.isGenerationCurrent({ generation })) {
      throw createLoadAbortError();
    }
  }

  /**
   * Restores a retryable state after a failed attachment attempt.
   *
   * Any partially bound URL or media source from the failed track is released
   * so a subsequent load starts from a clean stage.
   */
  private rollbackFailedAttach({ generation }: { generation: number }): void {
    if (!this.isGenerationCurrent({ generation })) {
      return;
    }

    this.mediaEventsSuppressed = true;
    this.cdgPlayer.stop();
    this.cdgPlayer.reset();
    this.cdgPlayer.render();
    this.hasGraphicsTrack = false;

    this.clearMediaSource({ media: this.audio });
    if (this.video) {
      this.clearMediaSource({ media: this.video });
    }
    this.releaseObjectUrl();
    this.boundMedia = null;
    this.boundGeneration = null;
    this.audioEngine.pause();
    this.mediaEventsSuppressed = false;
  }

  private async attachLoadedTrack({
    loadedTrack,
    generation,
    controller,
  }: {
    loadedTrack: LoadedTrack;
    generation: number;
    controller: AbortController;
  }): Promise<void> {
    const resolvedMediaKind: LoadedTrackMediaKind =
      loadedTrack.mediaKind ?? 'audio';
    const resolvedMediaMimeType =
      loadedTrack.mediaMimeType ?? loadedTrack.audioMimeType;

    this.assertGenerationCurrent({ generation, controller });

    const nextMedia = this.resolveMediaElementForTrack({ loadedTrack });
    if (this.activeMedia !== nextMedia) {
      this.unbindMediaListeners({ media: this.activeMedia });
      this.activeMedia = nextMedia;

      const cachedEngine = this.audioEnginesByMedia.get(this.activeMedia);
      if (cachedEngine) {
        this.audioEngine = cachedEngine;
        this.logger.debug({
          message: 'audioEngine:reused',
          mode: this.audioEngine.mode,
          media: this.activeMedia,
        });
      } else {
        this.logger.debug({
          message: 'audioEngine:create',
          media: this.activeMedia,
        });
        this.audioEngine = createAudioEngine({
          media: this.activeMedia,
          mode: this.audioEngineMode,
          debug: this.debug,
        });
        this.audioEnginesByMedia.set(this.activeMedia, this.audioEngine);
        this.logger.debug({
          message: 'audioEngine:created',
          mode: this.audioEngine.mode,
          media: this.activeMedia,
        });
      }

      this.logger.debug({
        message: 'attachLoadedTrack:active-media-switched',
        src: this.activeMedia.src,
        paused: this.activeMedia.paused,
        readyState: this.activeMedia.readyState,
        media: this.activeMedia,
      });

      this.bindMediaListeners({ media: this.activeMedia });
      this.logger.debug({
        message: 'bindMediaListeners',
        media: this.activeMedia,
      });
    }

    this.activeMediaKind = resolvedMediaKind;
    this.logger.debug({
      message: 'attach:start',
      trackId: loadedTrack.trackId,
      mediaKind: resolvedMediaKind,
      mediaMimeType: resolvedMediaMimeType,
      hasGraphics: loadedTrack.hasGraphics,
      cdgBytes: loadedTrack.cdgBytes?.byteLength ?? 0,
      audioBytes: loadedTrack.audioBuffer.byteLength,
    });

    // From here on, the previous song must be fully silenced so it cannot leak
    // audio into the new track while file/graphics payloads are prepared.
    this.mediaEventsSuppressed = true;
    this.audioEngine.pause();
    this.activeMedia.pause();
    this.clearMediaSource({ media: this.activeMedia });

    this.hasGraphicsTrack =
      loadedTrack.hasGraphics && loadedTrack.cdgBytes !== null;

    if (this.hasGraphicsTrack && loadedTrack.cdgBytes) {
      const corePlayer = this.cdgPlayer as CdgCorePlayerAsyncLoad;
      if (typeof corePlayer.loadAsync === 'function') {
        this.logger.debug({ message: 'attach:core-loadAsync' });
        await corePlayer.loadAsync({
          data: loadedTrack.cdgBytes,
          signal: controller.signal,
        });
      } else {
        this.logger.debug({ message: 'attach:core-load-sync' });
        this.cdgPlayer.load({ data: loadedTrack.cdgBytes });
      }

      this.assertGenerationCurrent({ generation, controller });
      this.cdgPlayer.reset().render();
    } else {
      this.cdgPlayer.reset().render();
    }

    const mediaBlob = new Blob([loadedTrack.audioBuffer], {
      type: resolvedMediaMimeType,
    });

    if (
      resolvedMediaKind === 'video' &&
      !canElementPlayMimeType({
        media: this.activeMedia,
        mimeType: resolvedMediaMimeType,
      })
    ) {
      throw new Error(
        `This browser cannot play ${resolvedMediaKind} format ${resolvedMediaMimeType}.`,
      );
    }

    const objectUrl = URL.createObjectURL(mediaBlob);
    this.currentObjectUrl = objectUrl;
    this.boundMedia = this.activeMedia;
    this.boundGeneration = generation;
    this.activeMedia.src = objectUrl;
    this.activeMedia.load();

    try {
      if (resolvedMediaKind === 'video') {
        await this.waitForMediaCanPlay({
          media: this.activeMedia,
          mediaKind: resolvedMediaKind,
          signal: controller.signal,
        });
      }

      // Deactivate the element that does not own this track so the previous
      // song cannot keep playing or keep a stale source around.
      if (this.activeMedia === this.audio && this.video) {
        this.clearMediaSource({ media: this.video });
      }

      if (this.activeMedia === this.video) {
        this.clearMediaSource({ media: this.audio });
      }

      this.assertGenerationCurrent({ generation, controller });
    } catch (errorValue: unknown) {
      // If this attachment was superseded/failed after binding its own URL,
      // drop that URL and media source now so a losing load cannot leak
      // temporary media resources or a half-bound element.
      if (this.boundGeneration === generation) {
        this.releaseObjectUrl();
        this.boundMedia = null;
        this.boundGeneration = null;
        this.clearMediaSource({ media: this.activeMedia });
      }
      throw errorValue;
    }

    this.mediaEventsSuppressed = false;

    this.logger.debug({
      message: 'attach:media-bound',
      mediaKind: this.activeMediaKind,
      objectUrl: this.currentObjectUrl,
    });
  }

  private releaseObjectUrl(): void {
    if (!this.currentObjectUrl) {
      return;
    }

    URL.revokeObjectURL(this.currentObjectUrl);
    this.currentObjectUrl = null;
  }

  private resolveMediaElementForTrack({
    loadedTrack,
  }: {
    loadedTrack: LoadedTrack;
  }): HTMLMediaElement {
    const resolvedMediaKind: LoadedTrackMediaKind =
      loadedTrack.mediaKind ?? 'audio';

    if (resolvedMediaKind === 'video') {
      if (!this.video) {
        throw new Error(
          'Loaded video media but no video element was provided to the player.',
        );
      }

      return this.video;
    }

    return this.audio;
  }

  private async waitForMediaCanPlay({
    media,
    mediaKind,
    signal,
  }: {
    media: HTMLMediaElement;
    mediaKind: LoadedTrackMediaKind;
    signal?: AbortSignal;
  }): Promise<void> {
    if (mediaKind === 'video' && media instanceof HTMLVideoElement) {
      await this.waitForVideoMetadata({
        video: media,
        ...(signal ? { signal } : {}),
      });
      if (media.videoWidth <= 0 || media.videoHeight <= 0) {
        throw new Error('Video track could not be decoded by this browser.');
      }
    }

    if (signal?.aborted) {
      throw createLoadAbortError();
    }

    if (media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let isSettled = false;

      const settle = ({
        error,
      }: {
        error?: Error;
      } = {}): void => {
        if (isSettled) {
          return;
        }
        isSettled = true;
        cleanup();
        if (error) {
          reject(error);
          return;
        }
        resolve();
      };

      const onCanPlay = (): void => {
        settle();
      };

      const onError = (): void => {
        settle({
          error: new Error(
            `Unable to load ${mediaKind} media in this browser.`,
          ),
        });
      };

      const onAbort = (): void => {
        settle({ error: createLoadAbortError() });
      };

      const cleanup = (): void => {
        media.removeEventListener('canplay', onCanPlay);
        media.removeEventListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };

      media.addEventListener('canplay', onCanPlay, { once: true });
      media.addEventListener('error', onError, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async waitForVideoMetadata({
    video,
    signal,
  }: {
    video: HTMLVideoElement;
    signal?: AbortSignal;
  }): Promise<void> {
    if (signal?.aborted) {
      throw createLoadAbortError();
    }

    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let isSettled = false;

      const settle = ({
        error,
      }: {
        error?: Error;
      } = {}): void => {
        if (isSettled) {
          return;
        }
        isSettled = true;
        cleanup();
        if (error) {
          reject(error);
          return;
        }
        resolve();
      };

      const onLoadedMetadata = (): void => {
        settle();
      };

      const onError = (): void => {
        settle({
          error: new Error('Unable to read video metadata in this browser.'),
        });
      };

      const onAbort = (): void => {
        settle({ error: createLoadAbortError() });
      };

      const cleanup = (): void => {
        video.removeEventListener('loadedmetadata', onLoadedMetadata);
        video.removeEventListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };

      video.addEventListener('loadedmetadata', onLoadedMetadata, {
        once: true,
      });
      video.addEventListener('error', onError, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private bindMediaListeners({ media }: { media: HTMLMediaElement }): void {
    this.logger.debug({ message: 'bindMediaListeners', media });
    media.addEventListener('timeupdate', this.handleTimeUpdate);
    media.addEventListener('play', this.handlePlay);
    media.addEventListener('pause', this.handlePause);
    media.addEventListener('ended', this.handleEnded);
    this.logger.debug({
      message: 'bindMediaListeners:attached',
      listeners: ['timeupdate', 'play', 'pause', 'ended'],
      media,
    });
  }

  private unbindMediaListeners({ media }: { media: HTMLMediaElement }): void {
    this.logger.debug({ message: 'unbindMediaListeners', media });
    media.removeEventListener('timeupdate', this.handleTimeUpdate);
    media.removeEventListener('play', this.handlePlay);
    media.removeEventListener('pause', this.handlePause);
    media.removeEventListener('ended', this.handleEnded);
    this.logger.debug({
      message: 'unbindMediaListeners:detached',
      listeners: ['timeupdate', 'play', 'pause', 'ended'],
      media,
    });
  }

  private shouldUseWorkerLoader(): boolean {
    if (this.loadTransport === 'main-thread') {
      return false;
    }

    if (this.loadTransport === 'worker') {
      return true;
    }

    if (!this.ownsLoader) {
      return false;
    }

    return typeof Worker === 'function';
  }

  private shouldFallbackToMainThreadLoad({
    errorValue,
  }: {
    errorValue: unknown;
  }): boolean {
    if (this.loadTransport !== 'auto' || !this.ownsLoader) {
      return false;
    }

    if (!(errorValue instanceof LoaderError)) {
      return true;
    }

    const loaderError = errorValue as LoaderError;
    return loaderError.code === 'INTERNAL' || loaderError.code === 'ABORTED';
  }

  private applyState(nextStatePatch: Partial<PlayerState>): void {
    if (this.disposed) {
      return;
    }

    const previous = this.state;
    const next = { ...previous, ...nextStatePatch };
    this.state = next;

    // `statechange` is the primary external state notification contract.
    this.dispatchEvent(
      new CustomEvent<PlayerStateChangeDetail>('statechange', {
        detail: {
          previous,
          next,
        },
      }),
    );
  }

  /**
   * Media events are ignored while a track transition is in progress, so events
   * emitted by the outgoing song cannot overwrite the incoming song's state.
   */
  private shouldIgnoreMediaEvent(): boolean {
    return this.disposed || this.mediaEventsSuppressed;
  }

  private handleTimeUpdate = (): void => {
    if (this.shouldIgnoreMediaEvent()) {
      return;
    }

    // Timeline updates only belong to a loaded song; a stray event from a
    // cleared element must not move the progress bar during load or after
    // a failed load.
    if (this.state.status === 'loading' || this.state.status === 'error') {
      return;
    }

    const timeMs = asMilliseconds({ seconds: this.activeMedia.currentTime });
    const durationMs = asMilliseconds({ seconds: this.activeMedia.duration });
    // Audio timeline is always tracked; CDG sync is only needed when graphics exist.
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.sync({ ms: timeMs });
    }
    this.applyState({ currentTimeMs: timeMs, durationMs });
  };

  private handlePlay = (): void => {
    if (this.shouldIgnoreMediaEvent()) {
      return;
    }

    if (this.state.status === 'loading' || this.state.status === 'error') {
      return;
    }

    this.logger.debug({
      message: 'handlePlay',
      currentTime: this.activeMedia.currentTime,
      media: this.activeMedia,
    });
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.play();
    }
    this.applyState({ status: 'playing' });
  };

  private handlePause = (): void => {
    if (this.shouldIgnoreMediaEvent()) {
      return;
    }

    this.logger.debug({
      message: 'handlePause',
      currentTime: this.activeMedia.currentTime,
      media: this.activeMedia,
    });
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.stop();
    }
    if (this.state.status !== 'error' && this.state.status !== 'idle') {
      this.applyState({ status: 'paused' });
    }
  };

  private handleEnded = (): void => {
    if (this.shouldIgnoreMediaEvent()) {
      return;
    }

    this.logger.debug({
      message: 'handleEnded',
      currentTime: this.activeMedia.currentTime,
      media: this.activeMedia,
    });
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.stop();
    }
    this.applyState({ status: 'ready', currentTimeMs: 0 });
  };
}

/**
 * Factory helper for constructing a CdgPlayer from named options.
 */
export const createPlayer = ({
  options,
}: {
  options: CdgPlayerOptions;
}): CdgPlayer => new CdgPlayer(options);
