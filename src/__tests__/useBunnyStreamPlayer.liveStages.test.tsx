import { describe, expect, it } from '@jest/globals';
import { renderHook } from '@testing-library/react-native';

import { useBunnyStreamPlayer } from '../player/hooks/useBunnyStreamPlayer';
import { fire, renderPlayerHook } from './helpers';

// --- Live stage transitions: the loading indicator follows the stage ---

describe('useBunnyStreamPlayer live stage transitions', () => {
  it.each(['offline', 'countdown', 'trailer', 'live', 'vod'] as const)(
    'clears the loading indicator on the %s stage',
    async (stage) => {
      const { result, unmount } = await renderPlayerHook();
      expect(result.current.state.isLoading).toBe(true);

      await fire(result.current.eventHandlers.onLiveStateChange, {
        state: stage,
        isLive: stage === 'live',
      });

      expect(result.current.state.isLoading).toBe(false);
      expect(result.current.state.liveState?.state).toBe(stage);
      await unmount();
    },
  );

  it('keeps the loading indicator only while the live player reports loading', async () => {
    const { result, unmount } = await renderPlayerHook();
    expect(result.current.state.isLoading).toBe(true);

    // Still loading — the indicator stays.
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'loading',
      isLive: false,
    });
    expect(result.current.state.isLoading).toBe(true);

    // Countdown to a scheduled stream — content is reachable, hide the loader.
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'countdown',
      isLive: false,
      targetEpochMs: 1_700_000_000_000,
    });
    expect(result.current.state.isLoading).toBe(false);
    expect(result.current.state.liveState?.state).toBe('countdown');

    // Trailer before the stream starts.
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'trailer',
      isLive: false,
      videoId: 'trailer-video',
    });
    expect(result.current.state.isLoading).toBe(false);
    expect(result.current.state.liveState?.state).toBe('trailer');

    // The stream itself.
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'live',
      isLive: true,
    });
    expect(result.current.state.isLoading).toBe(false);
    expect(result.current.state.liveState?.state).toBe('live');
    await unmount();
  });

  it('hides the loading indicator when the stream goes offline', async () => {
    const { result, unmount } = await renderPlayerHook();
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'loading',
      isLive: false,
    });
    expect(result.current.state.isLoading).toBe(true);

    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'offline',
      isLive: false,
    });
    expect(result.current.state.isLoading).toBe(false);
    await unmount();
  });

  it('hides the loading indicator on a live error and records the message', async () => {
    const { result, unmount } = await renderPlayerHook();
    expect(result.current.state.isLoading).toBe(true);

    await fire(result.current.eventHandlers.onLiveError, { message: 'Stream unavailable' });

    expect(result.current.state.isLoading).toBe(false);
    expect(result.current.state.liveError).toBe('Stream unavailable');
    await unmount();
  });

  it('hides the loading indicator on a playback error during live', async () => {
    const { result, unmount } = await renderPlayerHook();
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'loading',
      isLive: false,
    });

    await fire(result.current.eventHandlers.onError, { code: 'ERR', message: 'decoder failed' });

    expect(result.current.state.isLoading).toBe(false);
    expect(result.current.state.isBuffering).toBe(false);
    expect(result.current.state.error).toEqual({ code: 'ERR', message: 'decoder failed' });
    await unmount();
  });

  it('a full stage sequence ends without loading, buffering or error residue', async () => {
    const { result, unmount } = await renderPlayerHook();
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'loading',
      isLive: false,
    });
    await fire(result.current.eventHandlers.onBuffering, { isBuffering: true });
    await fire(result.current.eventHandlers.onBuffering, { isBuffering: false });
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'countdown',
      isLive: false,
    });
    await fire(result.current.eventHandlers.onLiveStateChange, {
      state: 'trailer',
      isLive: false,
    });
    await fire(result.current.eventHandlers.onLiveStateChange, { state: 'live', isLive: true });

    expect(result.current.state.isLoading).toBe(false);
    expect(result.current.state.isBuffering).toBe(false);
    expect(result.current.state.error).toBeNull();
    expect(result.current.state.liveError).toBeNull();
    expect(result.current.state.liveState?.state).toBe('live');
    await unmount();
  });

  it('switching away from a failed live stream clears liveState and liveError', async () => {
    const { result, rerender, unmount } = await renderHook(
      (key: string) => useBunnyStreamPlayer(undefined, key),
      { initialProps: 'live:0:stream-1::' },
    );
    await fire(result.current.eventHandlers.onLiveStateChange, { state: 'live', isLive: true });
    await fire(result.current.eventHandlers.onLiveError, { message: 'Stream ended abnormally' });
    expect(result.current.state.liveError).not.toBeNull();

    await rerender('live:0:stream-2::');

    expect(result.current.state.liveState).toBeNull();
    expect(result.current.state.liveError).toBeNull();
    // The new stream is loading again — the indicator must come back.
    expect(result.current.state.isLoading).toBe(true);
    await unmount();
  });
});
