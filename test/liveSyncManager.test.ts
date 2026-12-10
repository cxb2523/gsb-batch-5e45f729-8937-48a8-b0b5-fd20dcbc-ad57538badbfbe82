import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LiveSyncManager } from '../src/liveSync/liveSyncManager';
import { SegmentManager } from '../src/media/segmentManager';
import type {
  HTMLVideoElementWithControlsList,
  LiveSyncAdapter,
  LiveSyncEvent,
  LiveSyncStatusEvent,
  PlayerConfig,
} from '../src/types';

class StubAdapter implements LiveSyncAdapter {
  public eventHandler?: (event: LiveSyncEvent) => void;
  public sent: unknown[] = [];
  connect(
    onEvent: (event: LiveSyncEvent) => void,
    _onStatus?: (event: LiveSyncStatusEvent) => void,
  ): void {
    this.eventHandler = onEvent;
  }
  send(message: unknown): Promise<void> {
    this.sent.push(message);
    return Promise.resolve();
  }
  disconnect(): void {}
  getServerTimestamp(): number {
    return Date.now();
  }
}

describe('LiveSyncManager media listener lifecycle', () => {
  let videoElement: HTMLVideoElementWithControlsList;
  let segmentManager: SegmentManager;
  let adapter: StubAdapter;
  let manager: LiveSyncManager;
  let config: PlayerConfig;

  beforeEach(() => {
    videoElement = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      src: 'lesson.mp4',
      currentTime: 0,
      paused: true,
      load: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
    } as unknown as HTMLVideoElementWithControlsList;
    segmentManager = new SegmentManager(videoElement);
    adapter = new StubAdapter();
    config = { videoUrl: 'lesson.mp4' };
    manager = new LiveSyncManager(
      videoElement,
      segmentManager,
      config,
      LiveSyncManager.options({ adapter, role: 'participant' }),
    );
    manager.connect();
  });

  it('replaces a pending loadedmetadata listener when a newer state arrives', () => {
    adapter.eventHandler?.({
      type: 'playback:sync',
      payload: {
        action: 'segment',
        segmentUrl: 'segment-a.mp4',
        videoTimestamp: 0,
        mainVideoTimestamp: 5,
        serverTimestamp: Date.now(),
        isPlaying: true,
      },
    });

    const firstListener = (videoElement.addEventListener as vi.Mock).mock.calls
      .filter(([name]) => name === 'loadedmetadata')
      .pop()[1];

    adapter.eventHandler?.({
      type: 'playback:sync',
      payload: {
        action: 'segment',
        segmentUrl: 'segment-b.mp4',
        videoTimestamp: 0,
        mainVideoTimestamp: 5,
        serverTimestamp: Date.now(),
        isPlaying: true,
      },
    });

    // The superseded listener is detached rather than left accumulating.
    expect(videoElement.removeEventListener).toHaveBeenCalledWith('loadedmetadata', firstListener);
  });

  it('removes its loadedmetadata listener and goes inert on destroy', () => {
    adapter.eventHandler?.({
      type: 'playback:sync',
      payload: {
        action: 'segment',
        segmentUrl: 'segment-a.mp4',
        videoTimestamp: 0,
        mainVideoTimestamp: 5,
        serverTimestamp: Date.now(),
        isPlaying: true,
      },
    });

    const pendingListener = (videoElement.addEventListener as vi.Mock).mock.calls
      .filter(([name]) => name === 'loadedmetadata')
      .pop()[1];

    manager.destroy();

    expect(videoElement.removeEventListener).toHaveBeenCalledWith(
      'loadedmetadata',
      pendingListener,
    );

    // Events arriving after destroy must not register new listeners.
    const callsBefore = (videoElement.addEventListener as vi.Mock).mock.calls.length;
    adapter.eventHandler?.({
      type: 'room:state',
      payload: {
        segmentUrl: 'segment-c.mp4',
        videoTimestamp: 0,
        serverTimestamp: Date.now(),
        isPlaying: true,
      },
    });
    expect((videoElement.addEventListener as vi.Mock).mock.calls.length).toBe(callsBefore);
  });
});
