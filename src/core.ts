/**
 * @fileoverview Core queue management functions for the audioq package
 */

import { ExtendedAudioQueueChannel, AudioQueueOptions, MAX_CHANNELS, QueueConfig } from './types';
import { audioChannels, ensureChannelState } from './info';
import { extractFileName, validateAudioUrl } from './utils';
import {
  emitQueueChange,
  emitAudioStart,
  emitAudioComplete,
  setupProgressTracking
} from './events';
import {
  applyVolumeDucking,
  cancelVolumeTransition,
  closeChannelWebAudio,
  getGlobalVolume,
  initializeWebAudioForAudio,
  restoreVolumeLevels
} from './volume';
import { setupAudioErrorHandling, handleAudioError } from './errors';
import {
  beginElementSession,
  getElementSession,
  markElementCompleted,
  registerPlaybackListener,
  removePlaybackListeners
} from './lifecycle';
import { releaseAudioElement } from './element-lifecycle';
import {
  ChannelRuntime,
  enqueueChannelOperation,
  getChannelRuntime,
  peekChannelRuntime,
  bumpChannelGeneration,
  disposeChannelRuntime
} from './channel-runtime';

/**
 * Global queue configuration
 */
let globalQueueConfig: QueueConfig = {
  defaultMaxQueueSize: undefined, // unlimited by default
  dropOldestWhenFull: false,
  showQueueWarnings: true
};

/**
 * Runs a structural channel operation behind the per-channel serialized chain.
 * All enqueue/stop/clear/destroy bodies for the same channel execute in call
 * order and never interleave, while different channels remain independent.
 * `isLocked` is maintained in parallel for inspection/legacy observers.
 * @param channelNumber - The channel number to operate on
 * @param task - The operation body
 * @returns Promise that resolves with the operation result
 * @internal
 */
const runChannelOperation = <T>(channelNumber: number, task: () => Promise<T>): Promise<T> => {
  return enqueueChannelOperation(channelNumber, async () => {
    const channel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];
    if (channel) {
      channel.isLocked = true;
    }
    try {
      return await task();
    } finally {
      if (audioChannels[channelNumber]) {
        audioChannels[channelNumber].isLocked = false;
      }
    }
  });
};

/**
 * Determines whether a playback session captured by an event handler is still
 * the active head of the same channel runtime/generation. Every asynchronous
 * media handler consults this before mutating channel state, so stale handlers
 * from a stopped, cleared, destroyed or recycled channel are harmless no-ops.
 * @param channelNumber - The channel number
 * @param runtimeAtPlay - The runtime instance captured when playback started
 * @param generationAtPlay - The generation captured when playback started
 * @param audio - The element the handler belongs to
 * @param sessionId - The element playback session captured at play start
 * @returns true only while everything still matches the active session
 * @internal
 */
const isPlaybackSessionActive = (
  channelNumber: number,
  runtimeAtPlay: ChannelRuntime,
  generationAtPlay: number,
  audio: HTMLAudioElement,
  sessionId: number
): boolean => {
  const liveChannel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];
  if (!liveChannel) return false;

  const liveRuntime: ChannelRuntime | undefined = peekChannelRuntime(channelNumber);
  // A destroyed channel disposes its runtime; recycling the number creates a
  // brand new runtime instance. Either way the captured session is stale.
  if (liveRuntime !== runtimeAtPlay) return false;
  if (liveRuntime.generation !== generationAtPlay) return false;
  if (liveChannel.queue[0] !== audio) return false;
  if (getElementSession(audio) !== sessionId) return false;

  return true;
};

/**
 * Emits the completion event for an audio element exactly once per playback
 * session. Manual stops and natural `ended` events route through here, so a
 * stop racing an `ended` event or repeated rapid stops can never produce
 * duplicate completion callbacks for the same element.
 * @param channelNumber - The channel the element belongs/used to belong to
 * @param audio - The element that completed
 * @param remainingInQueue - Queue items remaining after this element
 * @internal
 */
const emitCompletionOnce = (
  channelNumber: number,
  audio: HTMLAudioElement,
  remainingInQueue: number
): void => {
  if (!markElementCompleted(audio)) {
    return;
  }

  emitAudioComplete(
    channelNumber,
    {
      channelNumber,
      fileName: extractFileName(audio.src),
      remainingInQueue,
      src: audio.src
    },
    audioChannels
  );
};

/**
 * Synchronously detaches and fully releases the current head element of a
 * channel, optionally emitting its completion exactly once. The queue,
 * callback and generation accounting settle during the call, so an observer
 * of the triggering `ended`/stop event immediately sees the consistent final
 * state.
 * @param channelNumber - The channel whose head must be detached
 * @param emitCompletion - Whether the head should emit its completion event
 * @internal
 */
const detachCurrentAudio = (channelNumber: number, emitCompletion: boolean): void => {
  const channel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];
  if (!channel || channel.queue.length === 0) {
    return;
  }

  const currentAudio: HTMLAudioElement = channel.queue[0];

  if (emitCompletion) {
    emitCompletionOnce(channelNumber, currentAudio, channel.queue.length - 1);
  }

  // Structural change first: any event fired during teardown observes the
  // element as no longer the active head.
  channel.queue.shift();
  channel.isPaused = false;

  // Stop any volume ramp targeting this head before releasing the element.
  cancelVolumeTransition(channelNumber);
  delete channel.fadeState;

  // Remove all listeners/timers/nodes and drop the media resource.
  releaseAudioElement(currentAudio, channelNumber, audioChannels);

  // Invalidate in-flight asynchronous work of the removed generation.
  bumpChannelGeneration(channelNumber);
};

/**
 * Releases every audio element currently held by a channel and empties its
 * queue. Used by stop-all and destroy paths. The current head may emit its
 * completion exactly once; queued items are released without completion
 * events (matching the historical stopAll contract).
 * @param channelNumber - The channel to empty
 * @param emitCompletionForHead - Whether the current head emits completion
 * @internal
 */
const releaseChannelQueue = (channelNumber: number, emitCompletionForHead: boolean): void => {
  const channel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];
  if (!channel) {
    return;
  }

  const queuedAudio: HTMLAudioElement[] = channel.queue.splice(0, channel.queue.length);

  if (emitCompletionForHead && queuedAudio.length > 0) {
    emitCompletionOnce(channelNumber, queuedAudio[0], 0);
  }

  // Cancel transitions before touching elements so a ramp timer cannot write
  // to an element we are about to release.
  cancelVolumeTransition(channelNumber);
  delete channel.fadeState;

  queuedAudio.forEach((audio: HTMLAudioElement) => {
    releaseAudioElement(audio, channelNumber, audioChannels);
  });

  channel.isPaused = false;
  bumpChannelGeneration(channelNumber);
};

/**
 * Sets the global queue configuration
 * @param config - Queue configuration options
 * @example
 * ```typescript
 * setQueueConfig({
 *   defaultMaxQueueSize: 50,
 *   dropOldestWhenFull: true,
 *   showQueueWarnings: true
 * });
 * ```
 */
export const setQueueConfig = (config: Partial<QueueConfig>): void => {
  globalQueueConfig = { ...globalQueueConfig, ...config };
};

/**
 * Gets the current global queue configuration
 * @returns Current queue configuration
 * @example
 * ```typescript
 * const config = getQueueConfig();
 * console.log(`Default max queue size: ${config.defaultMaxQueueSize}`);
 * ```
 */
export const getQueueConfig = (): QueueConfig => {
  return { ...globalQueueConfig };
};

/**
 * Sets the maximum queue size for a specific channel
 * @param channelNumber - The channel number to configure
 * @param maxSize - Maximum queue size (undefined for unlimited)
 * @throws Error if the channel number exceeds the maximum allowed channels
 * @example
 * ```typescript
 * setChannelQueueLimit(0, 25); // Limit channel 0 to 25 items
 * setChannelQueueLimit(1, undefined); // Remove limit for channel 1
 * ```
 */
export const setChannelQueueLimit = (channelNumber: number, maxSize?: number): void => {
  // Validate channel number limits BEFORE creating any channels
  if (channelNumber < 0) {
    throw new Error('Channel number must be non-negative');
  }
  if (channelNumber >= MAX_CHANNELS) {
    throw new Error(
      `Channel number ${channelNumber} exceeds maximum allowed channels (${MAX_CHANNELS})`
    );
  }

  const channel: ExtendedAudioQueueChannel = ensureChannelState(channelNumber);
  channel.maxQueueSize = maxSize;
};

/**
 * Checks if adding an item to the queue would exceed limits and handles the situation
 * @param channel - The channel to check
 * @param channelNumber - The channel number for logging
 * @param maxQueueSize - Override max queue size from options
 * @returns true if the item can be added, false otherwise
 * @internal
 */
const checkQueueLimit = (
  channel: ExtendedAudioQueueChannel,
  channelNumber: number,
  maxQueueSize?: number
): boolean => {
  // Determine the effective queue limit
  const effectiveLimit: number | undefined =
    maxQueueSize ?? channel.maxQueueSize ?? globalQueueConfig.defaultMaxQueueSize;

  if (effectiveLimit === undefined) {
    return true; // No limit set
  }

  if (channel.queue.length < effectiveLimit) {
    return true; // Within limits
  }

  // Queue is at or over the limit
  if (globalQueueConfig.showQueueWarnings) {
    // eslint-disable-next-line no-console
    console.warn(
      `Queue limit reached for channel ${channelNumber}. ` +
        `Current size: ${channel.queue.length}, Limit: ${effectiveLimit}`
    );
  }

  if (globalQueueConfig.dropOldestWhenFull) {
    // Remove oldest item (but not currently playing)
    if (channel.queue.length > 1) {
      const removedAudio: HTMLAudioElement = channel.queue.splice(1, 1)[0];
      releaseAudioElement(removedAudio, channelNumber, audioChannels);

      if (globalQueueConfig.showQueueWarnings) {
        // eslint-disable-next-line no-console
        console.warn(`Dropped oldest queued item to make room for new audio`);
      }
      return true;
    }
  }

  // Cannot add - queue is full and not dropping oldest
  return false;
};

/**
 * Queues an audio file to a specific channel and starts playing if it's the first in queue
 * @param audioUrl - The URL of the audio file to queue
 * @param channelNumber - The channel number to queue the audio to (defaults to 0)
 * @param options - Optional configuration for the audio file
 * @returns Promise that resolves when the audio is queued and starts playing (if first in queue)
 * @throws Error if the audio URL is invalid or potentially malicious
 * @throws Error if the channel number exceeds the maximum allowed channels
 * @throws Error if the queue size limit would be exceeded
 * @example
 * ```typescript
 * await queueAudio('https://example.com/song.mp3', 0);
 * await queueAudio('./sounds/notification.wav'); // Uses default channel 0
 * await queueAudio('./music/loop.mp3', 1, { loop: true }); // Loop the audio
 * await queueAudio('./urgent.wav', 0, { addToFront: true }); // Add to front of queue
 * await queueAudio('./limited.mp3', 0, { maxQueueSize: 10 }); // Limit this queue to 10 items
 * ```
 */
export const queueAudio = async (
  audioUrl: string,
  channelNumber: number = 0,
  options?: AudioQueueOptions
): Promise<void> => {
  // Validate the URL for security
  const validatedUrl: string = validateAudioUrl(audioUrl);

  // Check channel number limits
  if (channelNumber < 0) {
    throw new Error('Channel number must be non-negative');
  }
  if (channelNumber >= MAX_CHANNELS) {
    throw new Error(
      `Channel number ${channelNumber} exceeds maximum allowed channels (${MAX_CHANNELS})`
    );
  }

  // Create/repair the channel synchronously so concurrent enqueues to a fresh
  // or recycled number all attach to the same serialized runtime.
  ensureChannelState(channelNumber);

  // The playback setup promise is captured inside the serialized section and
  // awaited OUTSIDE the chain so media-start latency can never block a
  // subsequent stop/clear from being scheduled.
  let playPromise: Promise<void> | undefined;

  await runChannelOperation(channelNumber, async (): Promise<void> => {
    // Re-ensure inside the serialized section: an un-awaited destroy queued
    // ahead of this enqueue may have removed the channel and its runtime.
    const channel: ExtendedAudioQueueChannel = ensureChannelState(channelNumber);

    // Check queue size limits before creating audio element
    if (!checkQueueLimit(channel, channelNumber, options?.maxQueueSize)) {
      throw new Error(`Queue size limit exceeded for channel ${channelNumber}`);
    }

    const audio: HTMLAudioElement = new Audio(validatedUrl);

    // Set up comprehensive error handling
    setupAudioErrorHandling(audio, channelNumber, validatedUrl, async (error: Error) => {
      await handleAudioError(audio, channelNumber, validatedUrl, error);
    });

    // Initialize Web Audio API support if needed
    await initializeWebAudioForAudio(audio, channelNumber);

    // Apply options if provided
    if (options) {
      if (typeof options.loop === 'boolean') {
        audio.loop = options.loop;
      }
      if (typeof options.volume === 'number' && !isNaN(options.volume)) {
        const clampedVolume: number = Math.max(0, Math.min(1, options.volume));
        audio.volume = clampedVolume;
        // Set channel volume to match the audio volume
        channel.volume = clampedVolume;
      }
      // Set channel-specific queue limit if provided
      if (typeof options.maxQueueSize === 'number') {
        channel.maxQueueSize = options.maxQueueSize;
      }
    }

    // Handle addToFront option
    const shouldAddToFront: boolean | undefined = options?.addToFront;

    // Add to queue based on addToFront option
    if (shouldAddToFront && channel.queue.length > 0) {
      // Insert after currently playing track (at index 1)
      channel.queue.splice(1, 0, audio);
    } else if (shouldAddToFront) {
      // If queue is empty, add to front
      channel.queue.unshift(audio);
    } else {
      // Add to back of queue
      channel.queue.push(audio);
    }

    // Emit queue change event
    emitQueueChange(channelNumber, audioChannels);

    // Start playing if this is the first item and channel isn't paused
    if (channel.queue.length === 1 && !channel.isPaused) {
      playPromise = playAudioQueue(channelNumber);
    }
  });

  if (playPromise) {
    await playPromise;
  }
};

/**
 * Adds an audio file to the front of the queue in a specific channel
 * This is a convenience function that places the audio right after the currently playing track
 * @param audioUrl - The URL of the audio file to queue
 * @param channelNumber - The channel number to queue the audio to (defaults to 0)
 * @param options - Optional configuration for the audio file
 * @returns Promise that resolves when the audio is queued
 * @example
 * ```typescript
 * await queueAudioPriority('./urgent-announcement.wav', 0);
 * await queueAudioPriority('./priority-sound.mp3', 1, { loop: true });
 * ```
 */
export const queueAudioPriority = async (
  audioUrl: string,
  channelNumber: number = 0,
  options?: AudioQueueOptions
): Promise<void> => {
  const priorityOptions: AudioQueueOptions = { ...options, addToFront: true };
  return queueAudio(audioUrl, channelNumber, priorityOptions);
};

/**
 * Plays the audio queue for a specific channel
 * @param channelNumber - The channel number to play
 * @returns Promise that resolves when the audio starts playing (setup complete)
 * @example
 * ```typescript
 * await playAudioQueue(0); // Start playing queue for channel 0
 * ```
 */
export const playAudioQueue = async (channelNumber: number): Promise<void> => {
  const channel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];

  if (!channel || channel.queue.length === 0) return;

  const currentAudio: HTMLAudioElement = channel.queue[0];

  // A fresh playback session invalidates listeners/timers captured by an
  // earlier play attempt on the same element and resets completion state.
  const runtime: ChannelRuntime = getChannelRuntime(channelNumber);
  const runtimeAtPlay: ChannelRuntime = runtime;
  const generationAtPlay: number = runtime.generation;
  const sessionId: number = beginElementSession(currentAudio);

  // Remove any listeners left behind by an earlier play attempt on this
  // element so listeners can never accumulate across repeated plays.
  removePlaybackListeners(currentAudio);

  // Apply channel volume with global volume multiplier if not already set
  if (currentAudio.volume === 1.0 && channel.volume !== undefined) {
    const globalVolume: number = getGlobalVolume();
    currentAudio.volume = channel.volume * globalVolume;
  }

  setupProgressTracking(currentAudio, channelNumber, audioChannels);

  // Apply volume ducking when audio starts
  await applyVolumeDucking(channelNumber);

  // The element may have been removed while ducking transitions were running.
  if (
    !isPlaybackSessionActive(
      channelNumber,
      runtimeAtPlay,
      generationAtPlay,
      currentAudio,
      sessionId
    )
  ) {
    return;
  }

  return new Promise<void>((resolve) => {
    let hasStarted: boolean = false;
    let metadataLoaded: boolean = false;
    let playStarted: boolean = false;
    let setupComplete: boolean = false;

    const finishSetup = (): void => {
      if (!setupComplete) {
        setupComplete = true;
        resolve();
      }
    };

    // Every handler first verifies it still represents the active playing head
    // of the same channel runtime/generation and playback session; otherwise it
    // is a stale listener from a stopped/cleared/destroyed session and does
    // nothing.
    const stillActive = (): boolean =>
      isPlaybackSessionActive(
        channelNumber,
        runtimeAtPlay,
        generationAtPlay,
        currentAudio,
        sessionId
      );

    // Check if we should fire onAudioStart (both conditions met)
    const tryFireAudioStart = (): void => {
      if (!hasStarted && metadataLoaded && playStarted && stillActive()) {
        hasStarted = true;
        emitAudioStart(
          channelNumber,
          {
            channelNumber,
            duration: currentAudio.duration * 1000,
            fileName: extractFileName(currentAudio.src),
            src: currentAudio.src
          },
          audioChannels
        );

        // Resolve setup promise when audio start event is fired
        finishSetup();
      }
    };

    // Event handler for when metadata loads (duration becomes available)
    const handleLoadedMetadata = (): void => {
      if (!stillActive()) return;
      metadataLoaded = true;
      tryFireAudioStart();
    };

    // Event handler for when audio actually starts playing
    const handlePlay = (): void => {
      if (!stillActive()) return;
      playStarted = true;
      tryFireAudioStart();
    };

    // Event handler for when audio ends
    const handleEnded = (): void => {
      if (!stillActive()) return;

      // Natural completion and manual stop share one idempotent emission.
      if (markElementCompleted(currentAudio)) {
        emitAudioComplete(
          channelNumber,
          {
            channelNumber,
            fileName: extractFileName(currentAudio.src),
            remainingInQueue: channel.queue.length - 1,
            src: currentAudio.src
          },
          audioChannels
        );
      }

      // Handle looping vs non-looping audio
      if (currentAudio.loop) {
        // For looping audio, keep in queue and try to restart playback
        currentAudio.currentTime = 0;
        currentAudio.play().catch(async (error: Error) => {
          if (stillActive()) {
            await handleAudioError(currentAudio, channelNumber, currentAudio.src, error);
          }
        });
        finishSetup();
        return;
      }

      // Detach synchronously during event dispatch so the queue/callback state
      // is consistent the moment the 'ended' handler returns (observers and
      // tests read it without awaiting).
      detachCurrentAudio(channelNumber, false);

      // Async settlement (volume restore, queue change, next track) runs on
      // the serialized channel chain so it cannot interleave with a user
      // stop/enqueue/destroy issued from inside another event or timer.
      void enqueueChannelOperation(channelNumber, async (): Promise<void> => {
        const currentChannel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];
        if (!currentChannel) return;

        await restoreVolumeLevels(channelNumber);
        emitQueueChange(channelNumber, audioChannels);

        if (currentChannel.queue.length > 0) {
          try {
            await playAudioQueue(channelNumber);
          } catch (error) {
            // eslint-disable-next-line no-console
            console.error(error);
          }
        }
      }).catch(() => undefined);

      finishSetup();
    };

    // Add event listeners and register them for deterministic removal
    currentAudio.addEventListener('loadedmetadata', handleLoadedMetadata);
    registerPlaybackListener(currentAudio, 'loadedmetadata', handleLoadedMetadata);
    currentAudio.addEventListener('play', handlePlay);
    registerPlaybackListener(currentAudio, 'play', handlePlay);
    currentAudio.addEventListener('ended', handleEnded);
    registerPlaybackListener(currentAudio, 'ended', handleEnded);

    // Check if metadata is already loaded (in case it loads before we add the listener)
    if (currentAudio.readyState >= 1) {
      metadataLoaded = true;
    }

    // Enhanced play with error handling
    currentAudio.play().catch(async (error: Error) => {
      if (stillActive()) {
        await handleAudioError(currentAudio, channelNumber, currentAudio.src, error);
      }
      finishSetup(); // Resolve gracefully instead of rejecting
    });
  });
};

/**
 * Stops the currently playing audio in a specific channel and plays the next audio in queue
 * @param channelNumber - The channel number (defaults to 0)
 * @example
 * ```typescript
 * await stopCurrentAudioInChannel(); // Stop current audio in default channel (0)
 * await stopCurrentAudioInChannel(1); // Stop current audio in channel 1
 * ```
 */
export const stopCurrentAudioInChannel = async (channelNumber: number = 0): Promise<void> => {
  await runChannelOperation(channelNumber, async (): Promise<void> => {
    const channel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];
    if (!channel || channel.queue.length === 0) {
      return;
    }

    // Detach emits completion exactly once, releases the element fully and
    // invalidates stale asynchronous work.
    detachCurrentAudio(channelNumber, true);

    // Restore volume levels AFTER removing from queue (so queue.length check works)
    await restoreVolumeLevels(channelNumber);

    emitQueueChange(channelNumber, audioChannels);

    // Start next audio immediately if there's more in queue
    if (audioChannels[channelNumber]?.queue.length > 0) {
      // eslint-disable-next-line no-console
      playAudioQueue(channelNumber).catch(console.error);
    }
  });
};

/**
 * Stops all audio in a specific channel and clears the entire queue
 * @param channelNumber - The channel number (defaults to 0)
 * @example
 * ```typescript
 * await stopAllAudioInChannel(); // Clear all audio in default channel (0)
 * await stopAllAudioInChannel(1); // Clear all audio in channel 1
 * ```
 */
export const stopAllAudioInChannel = async (channelNumber: number = 0): Promise<void> => {
  await runChannelOperation(channelNumber, async (): Promise<void> => {
    const channel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];
    if (!channel) {
      return;
    }

    const hadItems: boolean = channel.queue.length > 0;

    // Release every element (head completion once, listeners/timers/progress/
    // web-audio removed), cancel transitions and bump the generation.
    releaseChannelQueue(channelNumber, hadItems);

    // Restore ducked volume levels on the remaining (other) channels now that
    // this channel no longer owns the priority playback.
    await restoreVolumeLevels(channelNumber);

    emitQueueChange(channelNumber, audioChannels);
  });
};

/**
 * Stops all audio across all channels and clears all queues
 * @example
 * ```typescript
 * await stopAllAudio(); // Emergency stop - clears everything
 * ```
 */
export const stopAllAudio = async (): Promise<void> => {
  const stopPromises: Promise<void>[] = [];
  audioChannels.forEach((_channel: ExtendedAudioQueueChannel, index: number) => {
    stopPromises.push(stopAllAudioInChannel(index));
  });
  await Promise.all(stopPromises);
};

/**
 * Completely destroys a channel and cleans up all associated resources
 * This stops all audio, cancels transitions, clears callbacks, and removes the channel
 * @param channelNumber - The channel number to destroy (defaults to 0)
 * @example
 * ```typescript
 * await destroyChannel(1); // Completely removes channel 1 and cleans up resources
 * ```
 */
export const destroyChannel = async (channelNumber: number = 0): Promise<void> => {
  if (!audioChannels[channelNumber]) {
    return;
  }

  await runChannelOperation(channelNumber, async (): Promise<void> => {
    // Re-read inside the serialized section: another operation cannot run
    // concurrently on this chain, but the guard keeps the teardown defensive.
    const channel: ExtendedAudioQueueChannel | undefined = audioChannels[channelNumber];
    if (!channel) {
      return;
    }

    const hadItems: boolean = channel.queue.length > 0;

    // Release every audio element (completion for the head once, all
    // listeners/timers/progress/Web Audio resources removed), cancel
    // transitions and bump the generation so in-flight work goes stale.
    releaseChannelQueue(channelNumber, hadItems);

    // Notify queue-change listeners of the final empty snapshot while the
    // callback sets are still intact (mirrors the previous destroy -> stopAll
    // sequence).
    emitQueueChange(channelNumber, audioChannels);

    // Close the channel's Web Audio context and disconnect its nodes.
    closeChannelWebAudio(channelNumber);

    // Clear all callback sets completely so no listener outlives the channel
    channel.audioCompleteCallbacks.clear();
    channel.audioErrorCallbacks.clear();
    channel.audioPauseCallbacks.clear();
    channel.audioResumeCallbacks.clear();
    channel.audioStartCallbacks.clear();
    channel.queueChangeCallbacks.clear();
    channel.progressCallbacks.clear();

    // Remove optional channel configuration and transient fade state
    delete channel.fadeState;
    delete channel.retryConfig;

    // Reset required properties to clean state
    channel.isPaused = false;
    channel.volume = 1.0;
    channel.queue = [];
    channel.isLocked = false;
    channel.maxQueueSize = undefined;

    // Remove the channel completely. Reusing this channel number later creates
    // a brand new channel via ensureChannelState/creation and a fresh runtime.
    delete audioChannels[channelNumber];
    disposeChannelRuntime(channelNumber);
  });
};

/**
 * Destroys all channels and cleans up all resources
 * This is useful for complete cleanup when the audio system is no longer needed
 * @example
 * ```typescript
 * await destroyAllChannels(); // Complete cleanup - removes all channels
 * ```
 */
export const destroyAllChannels = async (): Promise<void> => {
  const destroyPromises: Promise<void>[] = [];

  // Collect indices of existing channels
  const channelIndices: number[] = [];
  audioChannels.forEach((_channel: ExtendedAudioQueueChannel, index: number) => {
    if (audioChannels[index]) {
      channelIndices.push(index);
    }
  });

  // Destroy all channels (each has its own serialized chain)
  channelIndices.forEach((index: number) => {
    destroyPromises.push(destroyChannel(index));
  });

  await Promise.all(destroyPromises);

  // Clear the entire array (also clears any sparse holes)
  audioChannels.length = 0;
};
