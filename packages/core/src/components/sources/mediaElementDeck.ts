/**
 * MediaElementDeckController
 *
 * Owns the lifecycle of a single HTMLMediaElement-backed audio source used by
 * MP3Deck / StreamingAudioDeck:
 *
 *  - one stable GainNode (the component's output routing point) that survives
 *    source switches so downstream graph connections never need rebuilding;
 *  - one HTMLAudioElement + MediaElementAudioSourceNode per loaded source;
 *  - named event listeners that are removed (and guarded by a generation token)
 *    when a source is superseded or the controller is disposed, so late events
 *    from an old element can never write component state back;
 *  - exactly-once teardown of the previous generation (pause -> detach
 *    listeners -> release src -> load() -> disconnect source node);
 *  - generation guards around asynchronous play()/resume() continuations so a
 *    play request that crosses a source switch can never wake the old source.
 */

export interface MediaElementDeckHandlers {
  onPlayingChange: (isPlaying: boolean) => void;
  onReadyChange: (isReady: boolean) => void;
  onTimeUpdate: (currentTime: number, duration: number) => void;
  onError: (message: string | null) => void;
  onEnded: () => void;
}

export interface LoadSourceOptions {
  /** Cross-origin mode for remote URLs; null/undefined leaves the default. */
  crossOrigin?: 'anonymous' | 'use-credentials' | null;
  preload?: HTMLMediaElement['preload'];
}

interface ActiveGeneration {
  generation: number;
  element: HTMLAudioElement;
  sourceNode: MediaElementAudioSourceNode;
  detachListeners: () => void;
}

const MEDIA_ERR_ABORTED = 1;
const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

export function describeMediaError(
  error: MediaError | null | undefined,
  fallback = 'Failed to load audio source'
): string {
  if (!error) return fallback;
  switch (error.code) {
    case MEDIA_ERR_ABORTED:
      return 'Audio loading was aborted';
    case MEDIA_ERR_NETWORK:
      return 'Network error while loading audio';
    case MEDIA_ERR_DECODE:
      return 'Audio data could not be decoded';
    case MEDIA_ERR_SRC_NOT_SUPPORTED:
      return 'Audio source format is not supported or failed to load';
    default:
      return `${fallback} (error code ${error.code})`;
  }
}

function safeDisconnect(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    // Already disconnected by another teardown path.
  }
}

/**
 * Release an audio element's resource. Removing the src attribute followed by
 * load() is the standard way to free the underlying media resource; environments
 * without removeAttribute (some test doubles) fall back to clearing src.
 */
function releaseElementSource(element: HTMLAudioElement): void {
  try {
    element.pause();
  } catch {
    // Element may already be stopped.
  }

  if (typeof element.removeAttribute === 'function') {
    try {
      element.removeAttribute('src');
    } catch {
      // Ignore cleanup failures.
    }
  } else {
    try {
      element.src = '';
    } catch {
      // Ignore cleanup failures.
    }
  }

  try {
    element.load();
  } catch {
    // Not implemented in some test environments.
  }
}

export class MediaElementDeckController {
  readonly gainNode: GainNode;

  private active: ActiveGeneration | null = null;
  private generationSeq = 0;
  private loopValue = false;
  private disposed = false;

  constructor(
    private readonly context: AudioContext,
    private readonly handlers: MediaElementDeckHandlers
  ) {
    this.gainNode = context.createGain();
  }

  /** The element of the currently active generation (null before first load). */
  get element(): HTMLAudioElement | null {
    return this.active?.element ?? null;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  setGain(value: number): void {
    this.gainNode.gain.value = value;
  }

  setLoop(loop: boolean): void {
    this.loopValue = loop;
    if (this.active) {
      this.active.element.loop = loop;
    }
  }

  /**
   * Load a new source. Any previous generation is fully torn down first.
   * State callbacks are reset for the new generation so the UI never shows
   * the previous source's position/readiness.
   */
  load(src: string, options: LoadSourceOptions = {}): void {
    if (this.disposed || !src) return;

    // Tear down the previous generation exactly once.
    this.releaseActive();

    const generation = ++this.generationSeq;
    const element = new Audio();
    element.loop = this.loopValue;
    if (options.crossOrigin !== undefined) {
      element.crossOrigin = options.crossOrigin;
    }
    if (options.preload) {
      element.preload = options.preload;
    }
    element.src = src;

    const sourceNode = this.context.createMediaElementSource(element);
    sourceNode.connect(this.gainNode);

    const detachListeners = this.bindEventListeners(element, generation);
    this.active = { generation, element, sourceNode, detachListeners };

    // Reset observable state for the freshly loaded source.
    this.handlers.onReadyChange(false);
    this.handlers.onPlayingChange(false);
    this.handlers.onTimeUpdate(0, 0);
    this.handlers.onError(null);
  }

  /**
   * Stop and release the active generation. Safe to call repeatedly and from
   * effect cleanups; after this returns no event from the old element can
   * reach the component's state handlers.
   */
  releaseActive(): void {
    const active = this.active;
    if (!active) return;
    this.active = null;

    // Detach listeners first: the pause/load below may emit events synchronously
    // in test doubles and asynchronously in browsers.
    active.detachListeners();

    releaseElementSource(active.element);
    safeDisconnect(active.sourceNode);
  }

  /**
   * Play the current source. Captures the generation up front and re-checks it
   * after the (possibly async) context resume so a play request cannot cross a
   * source switch and act on a superseded element.
   *
   * `reportError: false` is used for automatic resume-after-switch attempts,
   * whose rejection (e.g. autoplay policy) should not leave a persistent error
   * state; explicit user Play controls report failures.
   */
  async play(options: { reportError?: boolean } = {}): Promise<void> {
    const { reportError = true } = options;
    const active = this.active;
    if (!active || this.disposed) return;

    const { element, generation } = active;

    if (this.context.state === 'suspended') {
      try {
        await this.context.resume();
      } catch {
        // Resume may be rejected without a user gesture; the element play()
        // below will surface the failure through its own rejection.
      }
    }

    if (this.disposed || this.active?.generation !== generation) {
      return;
    }

    try {
      await element.play();
    } catch (err) {
      if (!reportError) return;
      if (this.disposed || this.active?.generation !== generation) {
        return;
      }
      const message =
        err instanceof Error
          ? `Playback failed: ${err.message}`
          : 'Playback failed';
      this.handlers.onError(message);
    }
  }

  pause(): void {
    this.active?.element.pause();
  }

  stop(): void {
    const element = this.active?.element;
    if (!element) return;
    element.pause();
    try {
      element.currentTime = 0;
    } catch {
      // Some media doubles do not allow setting currentTime before metadata.
    }
    this.handlers.onTimeUpdate(0, this.getDuration(element));
  }

  seek(time: number): void {
    const element = this.active?.element;
    if (!element || !Number.isFinite(time) || time < 0) return;
    try {
      element.currentTime = time;
    } catch {
      // Ignore seek failures on not-yet-ready media.
    }
    this.handlers.onTimeUpdate(time, this.getDuration(element));
  }

  /** Full teardown on component unmount: active source + stable gain node. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseActive();
    safeDisconnect(this.gainNode);
  }

  private getDuration(element: HTMLAudioElement): number {
    return Number.isFinite(element.duration) && element.duration > 0
      ? element.duration
      : 0;
  }

  private bindEventListeners(
    element: HTMLAudioElement,
    generation: number
  ): () => void {
    const registrations: Array<{ type: string; listener: EventListener }> = [];

    const isCurrentGeneration = (): boolean =>
      !this.disposed && this.active?.generation === generation;

    const addListener = (type: string, listener: EventListener): void => {
      element.addEventListener(type, listener);
      registrations.push({ type, listener });
    };

    const reportTime = (): void => {
      if (!isCurrentGeneration()) return;
      this.handlers.onTimeUpdate(element.currentTime, this.getDuration(element));
    };

    addListener('loadedmetadata', reportTime);
    addListener('durationchange', reportTime);

    const markReady = (): void => {
      if (!isCurrentGeneration()) return;
      this.handlers.onReadyChange(true);
    };
    addListener('canplay', markReady);
    addListener('canplaythrough', markReady);

    addListener('timeupdate', reportTime);

    addListener('play', () => {
      if (!isCurrentGeneration()) return;
      this.handlers.onPlayingChange(true);
    });

    addListener('pause', () => {
      if (!isCurrentGeneration()) return;
      this.handlers.onPlayingChange(false);
    });

    addListener('ended', () => {
      if (!isCurrentGeneration()) return;
      this.handlers.onPlayingChange(false);
      this.handlers.onEnded();
    });

    addListener('error', () => {
      if (!isCurrentGeneration()) return;
      this.handlers.onReadyChange(false);
      this.handlers.onPlayingChange(false);
      this.handlers.onError(describeMediaError(element.error));
    });

    return () => {
      for (const { type, listener } of registrations) {
        try {
          element.removeEventListener(type, listener);
        } catch {
          // Element may be detached; listener GC is handled by the element.
        }
      }
      registrations.length = 0;
    };
  }
}
