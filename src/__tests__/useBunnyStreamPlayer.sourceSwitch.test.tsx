import { describe, expect, it } from '@jest/globals';
import { renderHook } from '@testing-library/react-native';

import { useBunnyStreamPlayer } from '../player/hooks/useBunnyStreamPlayer';
import { DEFAULT_PLAYER_STATE, DEFAULT_PROGRESS } from '../player/state/playerState';
import { fire, renderPlayerHook } from './helpers';

// --- Source switching: stale state must not linger ---

describe('useBunnyStreamPlayer source switching', () => {
  it('resets the full state and progress when the source key changes', async () => {
    const { result, rerender, unmount } = await renderHook(
      (key: string) => useBunnyStreamPlayer(undefined, key),
      { initialProps: 'vod:0:vid-1::' },
    );
    // Build up a dirty state on the first source: playing, buffered, with
    // progress, a decoded video size and a live-state leftover.
    await fire(result.current.eventHandlers.onReady, { videoId: 'vid-1', durationMs: 60_000 });
    await fire(result.current.eventHandlers.onPlay, { positionMs: 0, durationMs: 60_000 });
    await fire(result.current.eventHandlers.onBuffering, { isBuffering: true });
    await fire(result.current.eventHandlers.onVideoSizeChange, { width: 1920, height: 1080 });
    await fire(result.current.eventHandlers.onProgress, {
      positionMs: 30_000,
      durationMs: 60_000,
      progress: 0.5,
    });
    expect(result.current.state.isPlaying).toBe(true);
    expect(result.current.state.isBuffering).toBe(true);
    expect(result.current.progress.positionMs).toBe(30_000);

    await rerender('vod:0:vid-2::');

    expect(result.current.state).toEqual(DEFAULT_PLAYER_STATE);
    expect(result.current.state.isLoading).toBe(true);
    expect(result.current.progress).toEqual(DEFAULT_PROGRESS);
    await unmount();
  });

  it('clears a previous error and buffering when switching sources', async () => {
    const { result, rerender, unmount } = await renderHook(
      (key: string) => useBunnyStreamPlayer(undefined, key),
      { initialProps: 'vod:0:vid-1::' },
    );
    await fire(result.current.eventHandlers.onReady, { videoId: 'vid-1', durationMs: 60_000 });
    await fire(result.current.eventHandlers.onBuffering, { isBuffering: true });
    await fire(result.current.eventHandlers.onError, { code: 'ERR', message: 'boom' });
    expect(result.current.state.error).not.toBeNull();

    await rerender('live:0:stream-1::');

    expect(result.current.state.error).toBeNull();
    expect(result.current.state.isBuffering).toBe(false);
    expect(result.current.state.playbackState).toBe('idle');
    // The new source is loading again — the indicator must come back.
    expect(result.current.state.isLoading).toBe(true);
    await unmount();
  });

  it('VOD → live switch drops the VOD identity (live never emits onReady)', async () => {
    const { result, rerender, unmount } = await renderHook(
      (key: string) => useBunnyStreamPlayer(undefined, key),
      { initialProps: 'vod:0:vid-1::' },
    );
    await fire(result.current.eventHandlers.onReady, { videoId: 'vid-1', durationMs: 60_000 });
    await fire(result.current.eventHandlers.onProgress, {
      positionMs: 10_000,
      durationMs: 60_000,
      progress: 1 / 6,
    });

    await rerender('live:0:stream-1::');
    // Live streams signal readiness via onLiveStateChange, not onReady.
    await fire(result.current.eventHandlers.onLiveStateChange, { state: 'live', isLive: true });

    expect(result.current.state.videoId).toBeNull();
    expect(result.current.state.durationMs).toBe(0);
    expect(result.current.state.liveState?.state).toBe('live');
    expect(result.current.state.isLoading).toBe(false);
    expect(result.current.progress).toEqual(DEFAULT_PROGRESS);
    await unmount();
  });

  it('READY with a different videoId resets progress even without a sourceKey', async () => {
    const { result, unmount } = await renderPlayerHook();
    await fire(result.current.eventHandlers.onReady, { videoId: 'vid-1', durationMs: 60_000 });
    await fire(result.current.eventHandlers.onProgress, {
      positionMs: 45_000,
      durationMs: 60_000,
      progress: 0.75,
    });
    expect(result.current.progress.positionMs).toBe(45_000);

    await fire(result.current.eventHandlers.onReady, { videoId: 'vid-2', durationMs: 120_000 });

    expect(result.current.state.videoId).toBe('vid-2');
    expect(result.current.progress).toEqual(DEFAULT_PROGRESS);
    await unmount();
  });

  it('READY with the same videoId keeps the current progress', async () => {
    const { result, unmount } = await renderPlayerHook();
    await fire(result.current.eventHandlers.onReady, { videoId: 'vid-1', durationMs: 60_000 });
    await fire(result.current.eventHandlers.onProgress, {
      positionMs: 45_000,
      durationMs: 60_000,
      progress: 0.75,
    });

    // A duplicate READY for the same source (e.g. re-emit after reconnect)
    // must not wipe the progress the user already accumulated.
    await fire(result.current.eventHandlers.onReady, { videoId: 'vid-1', durationMs: 60_000 });

    expect(result.current.progress.positionMs).toBe(45_000);
    await unmount();
  });
});

// --- High-frequency progress updates ---

describe('useBunnyStreamPlayer high-frequency progress', () => {
  it('many onProgress ticks never touch the low-frequency state object', async () => {
    const { result, unmount } = await renderPlayerHook();
    await fire(result.current.eventHandlers.onReady, { videoId: 'vid-1', durationMs: 60_000 });
    const stateBefore = result.current.state;

    for (let i = 1; i <= 50; i += 1) {
      await fire(result.current.eventHandlers.onProgress, {
        positionMs: i * 1000,
        durationMs: 60_000,
        progress: i / 60,
      });
    }

    // Same reference — the reducer was never involved, so consumers reading
    // only `state` are not re-rendered by the ~4×/s progress stream.
    expect(result.current.state).toBe(stateBefore);
    expect(result.current.progress).toEqual({
      positionMs: 50_000,
      durationMs: 60_000,
      progress: 50 / 60,
    });
    await unmount();
  });

  it('progress from the previous source does not leak into the next one', async () => {
    const { result, rerender, unmount } = await renderHook(
      (key: string) => useBunnyStreamPlayer(undefined, key),
      { initialProps: 'vod:0:vid-1::' },
    );
    await fire(result.current.eventHandlers.onProgress, {
      positionMs: 59_000,
      durationMs: 60_000,
      progress: 0.98,
    });

    await rerender('vod:0:vid-2::');
    expect(result.current.progress).toEqual(DEFAULT_PROGRESS);

    // The first tick on the new source starts from its own position.
    await fire(result.current.eventHandlers.onProgress, {
      positionMs: 1000,
      durationMs: 120_000,
      progress: 1 / 120,
    });
    expect(result.current.progress).toEqual({
      positionMs: 1000,
      durationMs: 120_000,
      progress: 1 / 120,
    });
    await unmount();
  });
});
