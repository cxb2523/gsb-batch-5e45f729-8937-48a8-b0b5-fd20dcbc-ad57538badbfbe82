import type { BunnyVodPlayerRef, PlaybackPosition } from '../player/BunnyStreamPlayer.types';
import type * as React from 'react';

import { describe, afterEach, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';
import { Platform } from 'react-native';

import { useResumePosition, type ResumePositionStorage } from '../player/hooks/useResumePosition';

function makeMemoryStorage(): ResumePositionStorage & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: async (key) => store.get(key) ?? null,
    setItem: async (key, value) => {
      store.set(key, value);
    },
    removeItem: async (key) => {
      store.delete(key);
    },
    getAllKeys: async () => Array.from(store.keys()),
  };
}

/**
 * Storage whose reads stay pending until the test resolves them — used to
 * keep a restore in flight while the hook's videoId changes.
 */
function makeDeferredStorage() {
  const pending: Array<{ key: string; resolve: (value: string | null) => void }> = [];
  const storage: ResumePositionStorage = {
    getItem: (key) =>
      new Promise<string | null>((resolve) => {
        pending.push({ key, resolve });
      }),
    setItem: async () => {},
    removeItem: async () => {},
    getAllKeys: async () => [],
  };
  return { storage, pending };
}

function makeFakeRef(): React.RefObject<BunnyVodPlayerRef | null> {
  const seekTo = jest.fn();
  const ref = { current: { seekTo } as unknown as BunnyVodPlayerRef };
  return ref as React.RefObject<BunnyVodPlayerRef | null>;
}

function savedPosition(videoId: string, overrides?: Partial<PlaybackPosition>): PlaybackPosition {
  return {
    videoId,
    positionMs: 45_000,
    durationMs: 120_000,
    watchPercentage: 0.375,
    timestamp: Date.now(),
    ...overrides,
  };
}

async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('useResumePosition boundaries', () => {
  const originalPlatform = Platform.OS;

  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { value: originalPlatform, configurable: true });
  });

  function setPlatform(os: 'ios' | 'android') {
    Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
  }

  it('does not seek when the user declines the restore, but still exposes the position', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    const position = savedPosition('v1');
    await storage.setItem('@bunny_resume_positions:v1', JSON.stringify(position));
    const playerRef = makeFakeRef();
    const onPositionAvailable = jest.fn(() => false);

    const { result } = await renderHook(() =>
      useResumePosition({ playerRef, videoId: 'v1', storage, onPositionAvailable }),
    );
    await flushAsync();

    expect(onPositionAvailable).toHaveBeenCalledTimes(1);
    expect(playerRef.current?.seekTo).not.toHaveBeenCalled();
    // The position is still exposed so the UI can offer a "resume" affordance.
    expect(result.current.restoredPosition).toEqual(position);
  });

  it('seeks when onPositionAvailable explicitly returns true', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    await storage.setItem('@bunny_resume_positions:v1', JSON.stringify(savedPosition('v1')));
    const playerRef = makeFakeRef();

    await renderHook(() =>
      useResumePosition({
        playerRef,
        videoId: 'v1',
        storage,
        onPositionAvailable: () => true,
      }),
    );
    await flushAsync();

    expect(playerRef.current?.seekTo).toHaveBeenCalledWith(45_000);
  });

  it('does not call onPositionAvailable for an expired position and cleans it up', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    const expired = savedPosition('v1', { timestamp: Date.now() - 30 * 24 * 60 * 60 * 1000 });
    await storage.setItem('@bunny_resume_positions:v1', JSON.stringify(expired));
    const playerRef = makeFakeRef();
    const onPositionAvailable = jest.fn((_: PlaybackPosition): void => {});

    const { result } = await renderHook(() =>
      useResumePosition({
        playerRef,
        videoId: 'v1',
        storage,
        config: { retentionDays: 7 },
        onPositionAvailable,
      }),
    );
    await flushAsync();

    expect(onPositionAvailable).not.toHaveBeenCalled();
    expect(playerRef.current?.seekTo).not.toHaveBeenCalled();
    expect(result.current.restoredPosition).toBeNull();
    expect(storage.store.size).toBe(0);
  });

  it('treats retentionDays of 0 as never expiring', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    const ancient = savedPosition('v1', { timestamp: Date.now() - 365 * 24 * 60 * 60 * 1000 });
    await storage.setItem('@bunny_resume_positions:v1', JSON.stringify(ancient));
    const playerRef = makeFakeRef();

    const { result } = await renderHook(() =>
      useResumePosition({ playerRef, videoId: 'v1', storage, config: { retentionDays: 0 } }),
    );
    await flushAsync();

    expect(playerRef.current?.seekTo).toHaveBeenCalledWith(45_000);
    expect(result.current.restoredPosition).toEqual(ancient);
  });

  it('never applies an in-flight restore to the video that replaced it', async () => {
    setPlatform('ios');
    const { storage, pending } = makeDeferredStorage();
    const playerRef = makeFakeRef();

    const { result, rerender } = await renderHook(
      ({ videoId }: { videoId: string }) => useResumePosition({ playerRef, videoId, storage }),
      { initialProps: { videoId: 'v1' } },
    );
    // The v1 read is still pending when the user switches to v2.
    expect(pending).toHaveLength(1);
    await act(async () => {
      rerender({ videoId: 'v2' });
    });
    expect(pending).toHaveLength(2);

    // v1's slow read finally resolves — it must be ignored entirely.
    await act(async () => {
      pending[0]?.resolve(JSON.stringify(savedPosition('v1')));
      await Promise.resolve();
    });
    // v2 has nothing saved.
    await act(async () => {
      pending[1]?.resolve(null);
      await Promise.resolve();
    });

    expect(playerRef.current?.seekTo).not.toHaveBeenCalled();
    expect(result.current.restoredPosition).toBeNull();
  });

  it('clears the restored position when switching to a video with nothing saved', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    await storage.setItem('@bunny_resume_positions:v1', JSON.stringify(savedPosition('v1')));
    const playerRef = makeFakeRef();

    const { result, rerender } = await renderHook(
      ({ videoId }: { videoId: string }) => useResumePosition({ playerRef, videoId, storage }),
      { initialProps: { videoId: 'v1' } },
    );
    await flushAsync();
    expect(result.current.restoredPosition?.videoId).toBe('v1');

    await act(async () => {
      rerender({ videoId: 'v2' });
    });
    await flushAsync();

    // v2 must not appear resumable with v1's leftover position.
    expect(result.current.restoredPosition).toBeNull();
    expect(playerRef.current?.seekTo).toHaveBeenCalledTimes(1);
  });

  it('restores the new video’s own position after a switch', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    await storage.setItem('@bunny_resume_positions:v1', JSON.stringify(savedPosition('v1')));
    await storage.setItem(
      '@bunny_resume_positions:v2',
      JSON.stringify(savedPosition('v2', { positionMs: 90_000 })),
    );
    const playerRef = makeFakeRef();

    const { result, rerender } = await renderHook(
      ({ videoId }: { videoId: string }) => useResumePosition({ playerRef, videoId, storage }),
      { initialProps: { videoId: 'v1' } },
    );
    await flushAsync();

    await act(async () => {
      rerender({ videoId: 'v2' });
    });
    await flushAsync();

    expect(result.current.restoredPosition?.videoId).toBe('v2');
    expect(playerRef.current?.seekTo).toHaveBeenLastCalledWith(90_000);
  });

  it('saves a position exactly at resumeThreshold', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    const playerRef = makeFakeRef();
    const { result } = await renderHook(() =>
      useResumePosition({ playerRef, videoId: 'v1', storage }),
    );
    // 60s of a 20-minute video = exactly the 0.05 default threshold.
    await act(async () => {
      await result.current.savePosition(60_000, 1_200_000);
    });
    expect(storage.store.size).toBe(1);
  });

  it('does not save a position exactly at nearEndThreshold', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    const playerRef = makeFakeRef();
    const { result } = await renderHook(() =>
      useResumePosition({ playerRef, videoId: 'v1', storage }),
    );
    // 114s of 120s = exactly the 0.95 default near-end threshold.
    await act(async () => {
      await result.current.savePosition(114_000, 120_000);
    });
    expect(storage.store.size).toBe(0);
  });

  it('does not save when the duration is unknown', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    const playerRef = makeFakeRef();
    const { result } = await renderHook(() =>
      useResumePosition({ playerRef, videoId: 'v1', storage }),
    );
    await act(async () => {
      await result.current.savePosition(60_000, 0);
    });
    expect(storage.store.size).toBe(0);
  });

  it('throttles auto-saves to saveIntervalMs', async () => {
    setPlatform('ios');
    const storage = makeMemoryStorage();
    const setItem = jest.fn(storage.setItem);
    const spiedStorage: ResumePositionStorage = { ...storage, setItem };
    const playerRef = makeFakeRef();
    const { result } = await renderHook(() =>
      useResumePosition({ playerRef, videoId: 'v1', storage: spiedStorage }),
    );
    await act(async () => {
      await result.current.savePosition(60_000, 120_000);
      await result.current.savePosition(61_000, 120_000);
      await result.current.savePosition(62_000, 120_000);
    });
    // Only the first write went through — the rest fell inside the interval.
    expect(setItem).toHaveBeenCalledTimes(1);
  });
});
