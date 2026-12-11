/**
 * @fileoverview Per-audio-element lifecycle registry.
 *
 * Tracks bookkeeping that must survive across the modules cooperating on the
 * playback lifecycle (core, events, errors): the current playback session id,
 * the "completed" guard that makes completion callbacks idempotent, the event
 * listeners attached while an element is the playing head (or by error
 * handling), and any pending retry timers.
 *
 * The registry is backed by a WeakMap so entries are eligible for garbage
 * collection as soon as the associated audio element is no longer referenced;
 * nothing here retains audio elements permanently.
 */

type AnyEventListener = EventListenerOrEventListenerObject;

interface RegisteredListener {
  listener: AnyEventListener;
  type: string;
}

interface AudioLifecycleEntry {
  /** Monotonic id of the current playback session for this element */
  sessionId: number;
  /** Whether a completion event/stop has already been emitted for this session */
  completed: boolean;
  /** Listeners attached by playAudioQueue while the element is the playing head */
  playbackListeners: RegisteredListener[];
  /** Listeners attached by the error handling setup */
  errorListeners: RegisteredListener[];
  /** Pending retry timer handles started by the error recovery logic */
  retryTimerIds: ReturnType<typeof setTimeout>[];
}

const registry: WeakMap<HTMLAudioElement, AudioLifecycleEntry> = new WeakMap();

/**
 * Returns the lifecycle entry for an audio element, creating it on first use.
 * @param audio - The audio element whose entry is requested
 * @returns The lifecycle entry associated with the audio element
 * @internal
 */
const getOrCreateEntry = (audio: HTMLAudioElement): AudioLifecycleEntry => {
  let entry = registry.get(audio);
  if (!entry) {
    entry = {
      completed: false,
      errorListeners: [],
      playbackListeners: [],
      retryTimerIds: [],
      sessionId: 0
    };
    registry.set(audio, entry);
  }
  return entry;
};

/**
 * Starts a new playback session for an audio element and returns its id.
 * Every call to playAudioQueue bumps the session so listeners captured in an
 * older session can recognize themselves as stale.
 * @param audio - The audio element starting a new playback session
 * @returns The new session id
 * @internal
 */
export const beginElementSession = (audio: HTMLAudioElement): number => {
  const entry = getOrCreateEntry(audio);
  entry.sessionId += 1;
  entry.completed = false;
  return entry.sessionId;
};

/**
 * Gets the current playback session id for an audio element.
 * @param audio - The audio element to inspect
 * @returns The current session id (0 if never played)
 * @internal
 */
export const getElementSession = (audio: HTMLAudioElement): number => {
  return registry.get(audio)?.sessionId ?? 0;
};

/**
 * Marks an audio element as completed exactly once per session. Both natural
 * `ended` events and manual stops route through this guard so a stop racing an
 * ended event (or repeated rapid stops) can never emit duplicate completion
 * callbacks for the same playback.
 * @param audio - The audio element that completed/was stopped
 * @returns true the first time it is marked, false on every subsequent call
 * @internal
 */
export const markElementCompleted = (audio: HTMLAudioElement): boolean => {
  const entry = getOrCreateEntry(audio);
  if (entry.completed) {
    return false;
  }
  entry.completed = true;
  return true;
};

/**
 * Checks whether an audio element has already emitted its completion.
 * @param audio - The audio element to inspect
 * @returns true if the element already completed
 * @internal
 */
export const isElementCompleted = (audio: HTMLAudioElement): boolean => {
  return registry.get(audio)?.completed ?? false;
};

/**
 * Registers a playback lifecycle listener attached to an audio element so it
 * can be removed deterministically when the element leaves a channel.
 * @param audio - The audio element the listener was attached to
 * @param type - The event type the listener listens for
 * @param listener - The listener function/object
 * @internal
 */
export const registerPlaybackListener = (
  audio: HTMLAudioElement,
  type: string,
  listener: AnyEventListener
): void => {
  const entry = getOrCreateEntry(audio);
  entry.playbackListeners.push({ listener, type });
};

/**
 * Removes every playback lifecycle listener previously registered for an
 * audio element and clears the registration list.
 * @param audio - The audio element whose playback listeners must be removed
 * @internal
 */
export const removePlaybackListeners = (audio: HTMLAudioElement): void => {
  const entry = registry.get(audio);
  if (!entry) return;

  entry.playbackListeners.forEach(({ type, listener }) => {
    try {
      audio.removeEventListener(type, listener);
    } catch {
      // Some test doubles or detached elements may reject removal; teardown
      // must continue with the remaining listeners.
    }
  });
  entry.playbackListeners = [];
};

/**
 * Registers an error-handling listener attached to an audio element.
 * @param audio - The audio element the listener was attached to
 * @param type - The event type the listener listens for
 * @param listener - The listener function/object
 * @internal
 */
export const registerErrorListener = (
  audio: HTMLAudioElement,
  type: string,
  listener: AnyEventListener
): void => {
  const entry = getOrCreateEntry(audio);
  entry.errorListeners.push({ listener, type });
};

/**
 * Removes every error-handling listener previously registered for an audio
 * element and clears the registration list.
 * @param audio - The audio element whose error listeners must be removed
 * @internal
 */
export const removeErrorListeners = (audio: HTMLAudioElement): void => {
  const entry = registry.get(audio);
  if (!entry) return;

  entry.errorListeners.forEach(({ type, listener }) => {
    try {
      audio.removeEventListener(type, listener);
    } catch {
      // Ignore removal failures from test doubles.
    }
  });
  entry.errorListeners = [];
};

/**
 * Records a pending retry timer for an audio element.
 * @param audio - The audio element the retry belongs to
 * @param timerId - The timer handle returned by setTimeout
 * @internal
 */
export const registerRetryTimer = (
  audio: HTMLAudioElement,
  timerId: ReturnType<typeof setTimeout>
): void => {
  const entry = getOrCreateEntry(audio);
  entry.retryTimerIds.push(timerId);
};

/**
 * Cancels and clears every pending retry timer for an audio element.
 * @param audio - The audio element whose retries must be cancelled
 * @internal
 */
export const cancelRetryTimers = (audio: HTMLAudioElement): void => {
  const entry = registry.get(audio);
  if (!entry) return;

  entry.retryTimerIds.forEach((timerId) => {
    try {
      clearTimeout(timerId);
    } catch {
      // clearTimeout may be unavailable in exotic test environments.
    }
  });
  entry.retryTimerIds = [];
};

/**
 * Removes all lifecycle bookkeeping for an audio element from the registry.
 * Listeners and timers must already have been torn down before calling this.
 * @param audio - The audio element whose entry must be dropped
 * @internal
 */
export const deleteAudioLifecycle = (audio: HTMLAudioElement): void => {
  registry.delete(audio);
};
