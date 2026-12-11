/**
 * @fileoverview Deterministic teardown for individual audio elements leaving a
 * channel. Centralized here so the core lifecycle paths and the queue
 * manipulation helpers release elements identically: playback/error listeners,
 * retry timers, progress tracking and Web Audio nodes are all detached and the
 * media resource is dropped.
 */

import { ExtendedAudioQueueChannel } from './types';
import { audioChannels } from './info';
import { removeProgressListeners } from './events';
import { cleanupWebAudioForAudio } from './volume';
import {
  cancelRetryTimers,
  deleteAudioLifecycle,
  removeErrorListeners,
  removePlaybackListeners
} from './lifecycle';

/**
 * Removes all listener/timer/Web-Audio bookkeeping for an audio element that is
 * leaving a channel queue WITHOUT tearing down its media source (no `pause`,
 * `src` clearing or `load()`). This is the right level of cleanup for the error
 * recovery "skip failed track" path: the element is dropped from the queue but
 * its state (including any fallback URL assigned during retries) is left
 * untouched, matching the historical error-recovery contract.
 * @param audio - The audio element being detached
 * @param channelNumber - The channel number the element belonged to
 * @param channels - The channel array (defaults to the shared global registry)
 * @internal
 */
export const detachAudioBookkeeping = (
  audio: HTMLAudioElement,
  channelNumber: number,
  channels: ExtendedAudioQueueChannel[] = audioChannels
): void => {
  cancelRetryTimers(audio);
  removePlaybackListeners(audio);
  removeErrorListeners(audio);
  removeProgressListeners(audio);

  const channel: ExtendedAudioQueueChannel | undefined = channels[channelNumber];
  channel?.progressCallbacks?.delete(audio);

  cleanupWebAudioForAudio(audio, channelNumber);
  deleteAudioLifecycle(audio);
};

/**
 * Fully releases an audio element that is being removed from a channel queue.
 * Idempotent and safe to call on elements that were never started or on
 * elements whose channel has already been deleted. After this call the element
 * holds no listeners, timers, Web Audio nodes or registry entries and its media
 * resource is dropped, so it can be garbage collected and can never fire
 * callbacks into a channel that no longer owns it.
 * @param audio - The audio element to release
 * @param channelNumber - The channel number the element belonged to
 * @param channels - The channel array (defaults to the shared global registry)
 * @internal
 */
export const releaseAudioElement = (
  audio: HTMLAudioElement,
  channelNumber: number,
  channels: ExtendedAudioQueueChannel[] = audioChannels
): void => {
  // Stop playback first so no new events are produced by the teardown itself.
  try {
    audio.pause();
  } catch {
    // Some test doubles throw on pause; teardown must continue.
  }

  // Remove every listener/timer/node/registry entry.
  detachAudioBookkeeping(audio, channelNumber, channels);

  if (audio.parentNode) {
    try {
      audio.parentNode.removeChild(audio);
    } catch {
      // Ignore DOM removal failures in test environments.
    }
  }

  try {
    audio.removeAttribute('src');
  } catch {
    // Test doubles may not implement removeAttribute.
  }
  if (audio.src) {
    try {
      audio.src = '';
    } catch {
      // Ignore assignment failures.
    }
  }
  try {
    audio.load();
  } catch {
    // jsdom and some browsers throw when reloading an emptied element.
  }
};
