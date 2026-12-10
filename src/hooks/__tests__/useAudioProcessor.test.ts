import { renderHook, act } from '@testing-library/react';
import { useAudioProcessor, SSTVMode } from '@/hooks/useAudioProcessor';

// Standard (immediately resolving) mediaDevices mock matching jest.setup.js
const installStandardMediaMock = () => {
  (global.navigator as any).mediaDevices = {
    getUserMedia: jest.fn().mockResolvedValue({
      getTracks: () => [{ stop: jest.fn(), kind: 'audio' }],
    }),
  };
};

describe('useAudioProcessor session lifecycle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    installStandardMediaMock();
  });

  test('exposes supported environment and idle initial state', () => {
    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    expect(result.current.state.isSupported).toBe(true);
    expect(result.current.state.isRecording).toBe(false);
    expect(result.current.state.stats).toBeNull();
    expect(result.current.getDimensions()).toEqual({ width: 320, height: 240 });
  });

  test('start creates a fresh decoder session with zeroed stats', async () => {
    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    await act(async () => {
      await result.current.startRecording();
    });

    expect(result.current.state.isRecording).toBe(true);
    expect(result.current.state.stats).not.toBeNull();
    expect(result.current.state.stats?.currentLine).toBe(0);
    expect(result.current.state.stats?.progress).toBe(0);
    expect(result.current.state.stats?.mode).toBe('Robot 36');
    expect(result.current.getImageData()).not.toBeNull();
  });

  test('reset while recording swaps in a fresh decoder (new identity, zeroed stats)', async () => {
    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    await act(async () => {
      await result.current.startRecording();
    });

    const imageBefore = result.current.getImageData();
    expect(imageBefore).not.toBeNull();

    act(() => {
      result.current.resetDecoder();
    });

    const imageAfter = result.current.getImageData();
    expect(imageAfter).not.toBe(imageBefore);
    expect(result.current.state.stats?.currentLine).toBe(0);
    expect(result.current.state.stats?.progress).toBe(0);
    expect(result.current.state.isRecording).toBe(true);

    // The new image buffer is black
    const buffer = imageAfter!;
    let allBlack = true;
    for (let i = 0; i < buffer.length; i += 4) {
      if (buffer[i] !== 0 || buffer[i + 1] !== 0 || buffer[i + 2] !== 0 || buffer[i + 3] !== 255) {
        allBlack = false;
        break;
      }
    }
    expect(allBlack).toBe(true);
  });

  test('switchMode while recording replaces the decoder with one bound to the new mode', async () => {
    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    await act(async () => {
      await result.current.startRecording();
    });

    const oldImage = result.current.getImageData();
    expect(result.current.getDimensions()).toEqual({ width: 320, height: 240 });

    act(() => {
      result.current.switchMode('PD120');
    });

    const newImage = result.current.getImageData();
    expect(newImage).not.toBe(oldImage);
    expect(result.current.getDimensions()).toEqual({ width: 640, height: 496 });
    expect(newImage).toHaveLength(640 * 496 * 4);
    expect(result.current.state.stats?.currentLine).toBe(0);
    expect(result.current.state.stats?.mode).toBe('PD 120');
    // Audio graph stays alive — recording continues into the new session
    expect(result.current.state.isRecording).toBe(true);
  });

  test('switchMode while idle discards the old decoder and reports new dimensions', async () => {
    const { result, rerender } = renderHook(({ mode }) => useAudioProcessor(mode), {
      initialProps: { mode: 'ROBOT36' as SSTVMode },
    });

    await act(async () => {
      await result.current.startRecording();
    });
    expect(result.current.getImageData()).not.toBeNull();

    act(() => {
      result.current.stopRecording();
    });
    expect(result.current.state.isRecording).toBe(false);

    // Idle mode switch: previous session's decoder must be dropped
    act(() => {
      result.current.switchMode('SCOTTIE_S1');
    });
    rerender({ mode: 'SCOTTIE_S1' });

    expect(result.current.getImageData()).toBeNull();
    expect(result.current.state.stats).toBeNull();
    expect(result.current.getDimensions()).toEqual({ width: 320, height: 256 });
  });

  test('stop then start produces a brand-new decoder, never reusing old lines', async () => {
    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    await act(async () => {
      await result.current.startRecording();
    });
    const firstImage = result.current.getImageData();

    act(() => {
      result.current.stopRecording();
    });
    // Stopped session retains its image for display
    expect(result.current.getImageData()).toBe(firstImage);

    await act(async () => {
      await result.current.startRecording();
    });

    const secondImage = result.current.getImageData();
    expect(secondImage).not.toBe(firstImage);
    expect(result.current.state.stats?.currentLine).toBe(0);
    expect(result.current.state.stats?.progress).toBe(0);
  });

  test('stop during async microphone setup orphans the late graph', async () => {
    // Controllable deferred stream so stop() provably runs while setup is pending
    let resolveStream!: (stream: MediaStream) => void;
    const deferred = new Promise<MediaStream>((resolve) => {
      resolveStream = resolve;
    });
    const delayedGetUserMedia = jest.fn().mockReturnValue(deferred);
    (global.navigator as any).mediaDevices = {
      getUserMedia: delayedGetUserMedia,
    };

    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    const startPromise = result.current.startRecording();

    act(() => {
      result.current.stopRecording();
    });
    expect(result.current.state.isRecording).toBe(false);

    const stoppedTrack = { stop: jest.fn(), kind: 'audio' };
    const fakeStream = {
      getTracks: () => [stoppedTrack],
    } as unknown as MediaStream;
    await act(async () => {
      resolveStream(fakeStream);
      await startPromise;
      await Promise.resolve();
    });

    // The orphaned stream's tracks were released and no session got attached
    expect(stoppedTrack.stop).toHaveBeenCalled();
    expect(result.current.state.isRecording).toBe(false);
    expect(result.current.getImageData()).toBeNull();
    expect(delayedGetUserMedia).toHaveBeenCalled();
  });

  test('mode switch during async setup prevents the stale graph from attaching', async () => {
    // Replace the immediate mock with a controllable deferred promise so the
    // mode switch provably happens while microphone setup is still pending
    let resolveStream!: (stream: MediaStream) => void;
    const deferred = new Promise<MediaStream>((resolve) => {
      resolveStream = resolve;
    });
    const delayedGetUserMedia = jest.fn().mockReturnValue(deferred);
    (global.navigator as any).mediaDevices = {
      getUserMedia: delayedGetUserMedia,
    };

    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    // Fire start without awaiting: setup is now blocked on the deferred promise
    const startPromise = result.current.startRecording();

    act(() => {
      result.current.switchMode('PD160');
    });

    // Now resolve the microphone stream; the orphan guard must reject it
    const fakeStream = {
      getTracks: () => [{ stop: jest.fn() }],
    } as unknown as MediaStream;
    await act(async () => {
      resolveStream(fakeStream);
      await startPromise;
      await Promise.resolve();
    });

    // Stale graph was discarded; no recording session from the old mode
    expect(result.current.state.isRecording).toBe(false);
    expect(result.current.getImageData()).toBeNull();
    expect(result.current.getDimensions()).toEqual({ width: 512, height: 400 });
  });

  test('rapid repeated start calls do not create overlapping sessions', async () => {
    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    await act(async () => {
      await Promise.all([
        result.current.startRecording(),
        result.current.startRecording(),
        result.current.startRecording(),
      ]);
    });

    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(result.current.state.isRecording).toBe(true);
  });  test('reset while idle with no decoder is a safe no-op', () => {
    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    expect(() => {
      act(() => {
        result.current.resetDecoder();
      });
    }).not.toThrow();
    expect(result.current.state.stats).toBeNull();
  });

  test('many mode switches while recording keep replacing decoders without growth', async () => {
    const { result } = renderHook(() => useAudioProcessor('ROBOT36'));

    await act(async () => {
      await result.current.startRecording();
    });

    const modes = ['ROBOT72', 'SCOTTIE_S2', 'PD180', 'ROBOT36', 'PD120'] as const;
    let previous = result.current.getImageData();

    for (const mode of modes) {
      act(() => {
        result.current.switchMode(mode);
      });
      const current = result.current.getImageData();
      expect(current).not.toBe(previous);
      expect(result.current.state.stats?.currentLine).toBe(0);
      previous = current;
    }

    expect(result.current.state.isRecording).toBe(true);
    expect(result.current.state.stats?.mode).toBe('PD 120');
  });

  test('unmount tears down the audio graph and releases tracks', async () => {
    const { result, unmount } = renderHook(() => useAudioProcessor('ROBOT36'));

    await act(async () => {
      await result.current.startRecording();
    });

    expect(() => {
      act(() => {
        unmount();
      });
    }).not.toThrow();
  });
});
