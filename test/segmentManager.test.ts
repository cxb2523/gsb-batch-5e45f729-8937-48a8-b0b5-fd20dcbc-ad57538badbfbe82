import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SegmentManager } from '../src/media/segmentManager';
import { HTMLVideoElementWithControlsList } from '../src/types';

describe('SegmentManager', () => {
  let videoElement: HTMLVideoElementWithControlsList;
  let segmentManager: SegmentManager;

  beforeEach(() => {
    videoElement = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      src: 'main.mp4',
      currentTime: 10,
      paused: false,
      load: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      controlsList: {
        add: vi.fn(),
        remove: vi.fn(),
        contains: vi.fn(),
        toggle: vi.fn(),
        length: 0,
        entries: vi.fn(),
        forEach: vi.fn(),
        item: vi.fn(),
        keys: vi.fn(),
        values: vi.fn(),
        [Symbol.iterator]: vi.fn(),
      },
    } as unknown as HTMLVideoElementWithControlsList;

    segmentManager = new SegmentManager(videoElement);
  });

  it('should bind the ended event on construction', () => {
    expect(videoElement.addEventListener).toHaveBeenCalledWith('ended', expect.any(Function));
  });

  describe('playSegment', () => {
    it('should save main video state, change src, and play the segment', () => {
      const segmentUrl = 'segment1.mp4';
      segmentManager.playSegment(segmentUrl);

      // Type assertion to access private properties for testing
      const sm = segmentManager as any;
      expect(sm._mainVideoSrc).toBe('main.mp4');
      expect(sm._mainVideoCurrentTime).toBe(10);

      expect(videoElement.src).toBe(segmentUrl);
      expect(videoElement.load).toHaveBeenCalled();
      expect(videoElement.addEventListener).toHaveBeenCalledWith(
        'loadedmetadata',
        expect.any(Function),
        { once: true },
      );

      // Simulate 'loadedmetadata' event
      const loadedMetadataCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        (call) => call[0] === 'loadedmetadata',
      )[1];
      loadedMetadataCallback();

      expect(videoElement.play).toHaveBeenCalled();
    });

    it('should use the refreshed main URL when a segment ends', () => {
      segmentManager.playSegment('segment1.mp4');
      segmentManager.refreshMainVideoSource('main.mp4', 'refreshed-main.mp4');

      const endedCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        (call) => call[0] === 'ended',
      )[1];
      endedCallback();

      expect(videoElement.src).toBe('refreshed-main.mp4');
    });
  });

  describe('ended event handling', () => {
    it('should resume main video when a segment ends', () => {
      // Start playing a segment
      const segmentUrl = 'segment1.mp4';
      segmentManager.playSegment(segmentUrl);

      // Simulate 'loadedmetadata' for segment video to trigger the first play
      const segmentLoadedMetadataCallback = (
        videoElement.addEventListener as vi.Mock
      ).mock.calls.find((call) => call[0] === 'loadedmetadata')[1];
      segmentLoadedMetadataCallback();

      // Simulate 'ended' event for the segment
      const endedCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        (call) => call[0] === 'ended',
      )[1];
      endedCallback();

      expect(videoElement.src).toBe('main.mp4');
      expect(videoElement.load).toHaveBeenCalledTimes(2); // Once for segment, once for main

      // Simulate 'loadedmetadata' for resuming main video
      const allLoadedMetadataCalls = (videoElement.addEventListener as vi.Mock).mock.calls.filter(
        (call) => call[0] === 'loadedmetadata',
      );
      const mainVideoLoadedMetadataCallback =
        allLoadedMetadataCalls[allLoadedMetadataCalls.length - 1][1];
      mainVideoLoadedMetadataCallback();

      expect(videoElement.currentTime).toBe(10);
      expect(videoElement.play).toHaveBeenCalledTimes(2); // Once for segment, once for main
    });

    it('should do nothing on ended event if not in a segment', () => {
      const originalSrc = videoElement.src;
      const originalTime = videoElement.currentTime;
      const endedCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        (call) => call[0] === 'ended',
      )[1];
      endedCallback();

      expect(videoElement.src).toBe(originalSrc);
      expect(videoElement.currentTime).toBe(originalTime);
      expect(videoElement.load).not.toHaveBeenCalled();
    });
  });

  it('should remove its media listeners when destroyed', () => {
    segmentManager.playSegment('segment1.mp4');

    const endedListener = (videoElement.addEventListener as vi.Mock).mock.calls.find(
      ([eventName]) => eventName === 'ended',
    )?.[1];
    const loadedMetadataListener = (videoElement.addEventListener as vi.Mock).mock.calls.find(
      ([eventName]) => eventName === 'loadedmetadata',
    )?.[1];

    segmentManager.destroy();

    expect(videoElement.removeEventListener).toHaveBeenCalledWith('ended', endedListener);
    expect(videoElement.removeEventListener).toHaveBeenCalledWith(
      'loadedmetadata',
      loadedMetadataListener,
    );
  });

  describe('state convergence and main position preservation', () => {
    const latestLoadedMetadataListener = (): EventListener =>
      (videoElement.addEventListener as vi.Mock).mock.calls
        .filter(([eventName]) => eventName === 'loadedmetadata')
        .pop()[1];

    it('keeps the original main position across nested segment switches', () => {
      videoElement.src = 'main.mp4';
      videoElement.currentTime = 10;

      segmentManager.playSegment('segment1.mp4');
      // Segment1 is playing from its own start when its metadata loads.
      latestLoadedMetadataListener()();
      videoElement.currentTime = 4;

      // Jump to a second segment before the first ends.
      segmentManager.playSegment('segment2.mp4');
      latestLoadedMetadataListener()();

      const sm = segmentManager as any;
      expect(sm._mainVideoSrc).toBe('main.mp4');
      expect(sm._mainVideoCurrentTime).toBe(10);
      expect(segmentManager.isSegmentActive()).toBe(true);

      // The segment ends -> resume the main video.
      const endedCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        ([eventName]) => eventName === 'ended',
      )[1];
      endedCallback();

      expect(videoElement.src).toBe('main.mp4');
      expect(segmentManager.isSegmentActive()).toBe(false);
      latestLoadedMetadataListener()();

      expect(videoElement.currentTime).toBe(10);
    });

    it('ignores stale loadedmetadata listeners from a superseded swap', () => {
      videoElement.src = 'main.mp4';
      videoElement.currentTime = 10;

      segmentManager.playSegment('segment1.mp4');
      const firstListener = latestLoadedMetadataListener();

      // A second switch supersedes the first before its metadata arrives.
      segmentManager.playSegment('segment2.mp4');
      const secondListener = latestLoadedMetadataListener();
      expect(secondListener).not.toBe(firstListener);

      // Firing the stale listener must not start playback of the old source.
      const playCallsBefore = (videoElement.play as vi.Mock).mock.calls.length;
      firstListener();
      expect(videoElement.play).toHaveBeenCalledTimes(playCallsBefore);

      // Only the current generation's listener drives playback.
      secondListener();
      expect(videoElement.play).toHaveBeenCalledTimes(playCallsBefore + 1);
    });

    it('parks a renewed URL while a segment is active and resumes with it', () => {
      videoElement.src = 'main.mp4?token=old';
      videoElement.currentTime = 10;

      segmentManager.playSegment('segment1.mp4');
      latestLoadedMetadataListener()();

      // Token renewal happens *during* segment playback.
      segmentManager.refreshMainVideoSource('main.mp4?token=old', 'main.mp4?token=new');
      const sm = segmentManager as any;
      expect(sm._mainVideoSrc).toBe('main.mp4?token=new');
      // The element must keep showing the segment.
      expect(videoElement.src).toBe('segment1.mp4');

      const endedCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        ([eventName]) => eventName === 'ended',
      )[1];
      endedCallback();

      expect(videoElement.src).toBe('main.mp4?token=new');
      latestLoadedMetadataListener()();
      expect(videoElement.currentTime).toBe(10);
      expect(videoElement.play).toHaveBeenCalled();
    });

    it('renews the main source in place preserving position and pause state', () => {
      videoElement.src = 'main.mp4?token=old';
      videoElement.currentTime = 42;
      videoElement.paused = true;

      segmentManager.refreshMainVideoSource('main.mp4?token=old', 'main.mp4?token=new');

      expect(videoElement.src).toBe('main.mp4?token=new');
      expect(videoElement.load).toHaveBeenCalled();

      latestLoadedMetadataListener()();
      expect(videoElement.currentTime).toBe(42);
      // Paused state must be preserved: no play() call.
      expect(videoElement.play).not.toHaveBeenCalled();
    });

    it('converges when several in-place renewals happen back to back', () => {
      videoElement.src = 'main.mp4?token=1';
      videoElement.currentTime = 5;
      videoElement.paused = false;

      segmentManager.refreshMainVideoSource('main.mp4?token=1', 'main.mp4?token=2');
      const firstListener = latestLoadedMetadataListener();
      segmentManager.refreshMainVideoSource('main.mp4?token=2', 'main.mp4?token=3');
      const secondListener = latestLoadedMetadataListener();

      expect(videoElement.src).toBe('main.mp4?token=3');

      // Stale renewal listener is inert.
      const playBefore = (videoElement.play as vi.Mock).mock.calls.length;
      firstListener();
      expect(videoElement.play).toHaveBeenCalledTimes(playBefore);

      // Latest listener restores position and resumes exactly once.
      secondListener();
      expect(videoElement.currentTime).toBe(5);
      expect(videoElement.play).toHaveBeenCalledTimes(playBefore + 1);
    });

    it('never holds both modes at once and ignores ended outside a segment', () => {
      expect(segmentManager.isSegmentActive()).toBe(false);

      videoElement.src = 'main.mp4';
      videoElement.currentTime = 3;
      const endedCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        ([eventName]) => eventName === 'ended',
      )[1];

      // Main-video ended must not trigger a resume.
      endedCallback();
      expect(videoElement.src).toBe('main.mp4');
      expect(videoElement.load).not.toHaveBeenCalled();

      segmentManager.playSegment('segment1.mp4');
      expect(segmentManager.isSegmentActive()).toBe(true);

      // syncMainVideo forces a single-mode return to the main video.
      segmentManager.syncMainVideo('main.mp4');
      expect(segmentManager.isSegmentActive()).toBe(false);
    });

    it('stops mutating the element after destroy even if a pending listener fires', () => {
      videoElement.src = 'main.mp4';
      videoElement.currentTime = 8;
      segmentManager.playSegment('segment1.mp4');
      const pendingListener = latestLoadedMetadataListener();

      segmentManager.destroy();
      pendingListener();

      // The post-destroy listener must not start playback.
      expect(videoElement.play).not.toHaveBeenCalled();
      expect(segmentManager.isSegmentActive()).toBe(false);
    });

    it('emits explicit change payloads and stays silent on token renewal', () => {
      const onSegmentChange = vi.fn();
      segmentManager.onSegmentChange(onSegmentChange);
      videoElement.src = 'main.mp4';
      videoElement.currentTime = 10;

      // Entering a segment broadcasts the saved main timestamp + playing intent.
      segmentManager.playSegment('segment1.mp4');
      expect(onSegmentChange).toHaveBeenLastCalledWith(
        'main.mp4',
        'segment1.mp4',
        10,
        true,
      );

      // A token renewal while on the main source is a transparent swap: no
      // segment-change notification is emitted.
      segmentManager.playSegment('segment2.mp4');
      onSegmentChange.mockClear();
      const endedCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        ([eventName]) => eventName === 'ended',
      )[1];
      endedCallback();

      // Resuming the main video still reports the preserved position/playing.
      expect(onSegmentChange).toHaveBeenLastCalledWith(
        'segment2.mp4',
        'main.mp4',
        10,
        true,
      );

      // Main-source renewal must not broadcast any segment change.
      onSegmentChange.mockClear();
      segmentManager.refreshMainVideoSource('main.mp4', 'main-refreshed.mp4');
      expect(onSegmentChange).not.toHaveBeenCalled();
      expect(videoElement.src).toBe('main-refreshed.mp4');
    });

    it('keeps the resume position when a renewal lands during the resume swap', () => {
      videoElement.src = 'main.mp4';
      videoElement.currentTime = 25;

      segmentManager.playSegment('segment1.mp4');
      latestLoadedMetadataListener()();

      const endedCallback = (videoElement.addEventListener as vi.Mock).mock.calls.find(
        ([eventName]) => eventName === 'ended',
      )[1];
      // The segment ends: a main-video resume swap is now pending metadata.
      endedCallback();
      expect(videoElement.src).toBe('main.mp4');
      const resumeListener = latestLoadedMetadataListener();

      // Before that metadata loads, the signed main URL is renewed.
      segmentManager.refreshMainVideoSource('main.mp4', 'main-renewed.mp4');
      expect(videoElement.src).toBe('main-renewed.mp4');

      // The resume swap's stale listener must be inert (no extra play call).
      const playCallsBeforeStale = (videoElement.play as vi.Mock).mock.calls.length;
      resumeListener();
      expect(videoElement.play).toHaveBeenCalledTimes(playCallsBeforeStale);

      // The newest swap converges on the preserved position instead of zero.
      latestLoadedMetadataListener()();
      expect(videoElement.currentTime).toBe(25);
      expect(videoElement.play).toHaveBeenCalledTimes(playCallsBeforeStale + 1);
    });
  });
});
