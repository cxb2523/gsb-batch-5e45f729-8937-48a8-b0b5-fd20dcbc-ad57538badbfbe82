import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StreamProtectionManager } from '../src/media/streamProtectionManager';
import { SegmentManager } from '../src/media/segmentManager';
import type { HTMLVideoElementWithControlsList, PlayerConfig } from '../src/types';

describe('StreamProtectionManager', () => {
  let videoElement: HTMLVideoElementWithControlsList;
  let videoContainer: HTMLElement;
  let segmentManager: SegmentManager;
  let config: PlayerConfig;

  const buildVideoElement = (): HTMLVideoElementWithControlsList =>
    ({
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      src: 'main.mp4?token=old',
      currentTime: 10,
      paused: false,
      load: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      controlsList: '',
    }) as unknown as HTMLVideoElementWithControlsList;

  beforeEach(() => {
    vi.useFakeTimers();
    videoElement = buildVideoElement();
    videoContainer = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      appendChild: vi.fn(),
    } as unknown as HTMLElement;
    segmentManager = new SegmentManager(videoElement);
    config = { videoUrl: 'main.mp4?token=old' };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('replaces the existing timer on re-scheduling instead of stacking callbacks', () => {
    const onStreamTokenExpiring = vi.fn().mockResolvedValue('main.mp4?token=new');
    config.protection = { refreshBeforeExpiryMs: 0, onStreamTokenExpiring };

    const manager = new StreamProtectionManager(
      videoContainer,
      videoElement,
      segmentManager,
      config,
    );

    const firstExpiry = Date.now() + 60_000;
    manager.scheduleStreamTokenRefresh('main.mp4?token=old', firstExpiry);
    // Re-scheduling before the first timer fires must clear it.
    manager.scheduleStreamTokenRefresh('main.mp4?token=old', Date.now() + 120_000);

    vi.advanceTimersByTime(60_000);
    expect(onStreamTokenExpiring).not.toHaveBeenCalled();

    manager.destroy();
  });

  it('refreshes through SegmentManager and re-arms the next refresh', async () => {
    const onStreamTokenExpiring = vi
      .fn()
      .mockResolvedValueOnce({
        signedUrl: 'main.mp4?token=new',
        expiresAt: Date.now() + 60_000,
      })
      .mockResolvedValueOnce({
        signedUrl: 'main.mp4?token=newer',
        expiresAt: Date.now() + 120_000,
      });
    config.protection = { refreshBeforeExpiryMs: 0, onStreamTokenExpiring };

    const manager = new StreamProtectionManager(
      videoContainer,
      videoElement,
      segmentManager,
      config,
    );
    manager.scheduleStreamTokenRefresh('main.mp4?token=old', Date.now());

    await vi.advanceTimersByTimeAsync(0);

    // Main source swapped in place via SegmentManager.
    expect(videoElement.src).toBe('main.mp4?token=new');
    expect(config.videoUrl).toBe('main.mp4?token=new');

    // The chain re-armed itself for the returned expiry.
    vi.advanceTimersByTime(60_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(onStreamTokenExpiring).toHaveBeenCalledTimes(2);
    expect(videoElement.src).toBe('main.mp4?token=newer');

    manager.destroy();
  });

  it('does not register media listeners itself and serializes concurrent refreshes', async () => {
    const onStreamTokenExpiring = vi
      .fn()
      .mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve('main.mp4?token=new'), 50)),
      );
    config.protection = { refreshBeforeExpiryMs: 0, onStreamTokenExpiring };

    const manager = new StreamProtectionManager(
      videoContainer,
      videoElement,
      segmentManager,
      config,
    );
    // Before any timer fires, only SegmentManager's 'ended' listener exists;
    // the protection manager never attaches media listeners of its own.
    const eventsBeforeRefresh = (videoElement.addEventListener as vi.Mock).mock.calls.map(
      ([name]) => name,
    );
    expect(eventsBeforeRefresh).toEqual(['ended']);

    manager.scheduleStreamTokenRefresh('main.mp4?token=old', Date.now());
    // Fire a second timer while the first refresh promise is still pending.
    manager.scheduleStreamTokenRefresh('main.mp4?token=old', Date.now());

    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(50);

    // The in-flight guard collapses the two triggers into one refresh.
    expect(onStreamTokenExpiring).toHaveBeenCalledTimes(1);

    manager.destroy();
  });

  it('parks the renewed URL on SegmentManager while a segment is playing', async () => {
    const onStreamTokenExpiring = vi
      .fn()
      .mockResolvedValue({ signedUrl: 'main.mp4?token=new', expiresAt: Date.now() + 60_000 });
    config.protection = { refreshBeforeExpiryMs: 0, onStreamTokenExpiring };

    const manager = new StreamProtectionManager(
      videoContainer,
      videoElement,
      segmentManager,
      config,
    );

    segmentManager.playSegment('segment1.mp4');
    expect(segmentManager.isSegmentActive()).toBe(true);

    manager.scheduleStreamTokenRefresh('main.mp4?token=old', Date.now());
    await vi.advanceTimersByTimeAsync(0);

    // The element still shows the segment; the renewed main URL is parked.
    expect(videoElement.src).toBe('segment1.mp4');
    expect((segmentManager as any)._mainVideoSrc).toBe('main.mp4?token=new');

    manager.destroy();
  });

  it('clears its timer and becomes inert after destroy', async () => {
    const onStreamTokenExpiring = vi.fn().mockResolvedValue('main.mp4?token=new');
    config.protection = { refreshBeforeExpiryMs: 0, onStreamTokenExpiring };

    const manager = new StreamProtectionManager(
      videoContainer,
      videoElement,
      segmentManager,
      config,
    );
    manager.scheduleStreamTokenRefresh('main.mp4?token=old', Date.now());
    manager.destroy();

    vi.advanceTimersByTime(10_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(onStreamTokenExpiring).not.toHaveBeenCalled();

    // A refresh resolving after destroy must not touch the element.
    const freshVideo = buildVideoElement();
    const freshSegmentManager = new SegmentManager(freshVideo);
    const lateManager = new StreamProtectionManager(
      videoContainer,
      freshVideo,
      freshSegmentManager,
      {
        videoUrl: 'main.mp4?token=old',
        protection: {
          refreshBeforeExpiryMs: 0,
          onStreamTokenExpiring: vi
            .fn()
            .mockImplementation(
              () => new Promise((resolve) => setTimeout(() => resolve('late.mp4'), 25)),
            ),
        },
      },
    );
    lateManager.scheduleStreamTokenRefresh('main.mp4?token=old', Date.now());
    lateManager.destroy();
    await vi.advanceTimersByTimeAsync(30);
    expect(freshVideo.src).toBe('main.mp4?token=old');
  });
});
