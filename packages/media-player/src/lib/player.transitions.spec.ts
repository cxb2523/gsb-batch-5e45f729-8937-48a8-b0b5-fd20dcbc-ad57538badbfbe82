import * as loaderModule from '@cxing/media-loader';
import { CdgPlayer, isLoadAbortError } from './player.js';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

const createDeferred = <T>(): Deferred<T> => {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
};

const createTrack = ({
  trackId,
  mediaKind = 'audio',
  hasGraphics = true,
}: {
  trackId: string;
  mediaKind?: loaderModule.LoadedTrackMediaKind;
  hasGraphics?: boolean;
}): loaderModule.LoadedTrack => ({
  trackId,
  sourceSummary: `${trackId}.zip`,
  audioBuffer: new ArrayBuffer(8),
  mediaKind,
  mediaMimeType: mediaKind === 'video' ? 'video/mp4' : 'audio/mpeg',
  audioMimeType: mediaKind === 'video' ? 'video/mp4' : 'audio/mpeg',
  hasGraphics: mediaKind === 'audio' && hasGraphics,
  cdgBytes:
    mediaKind === 'audio' && hasGraphics ? new Uint8Array(24) : null,
  metadata: { title: trackId, artist: 'artist', album: 'album' },
  warnings: [],
});

const createMockCanvas = (): HTMLCanvasElement => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
    const imageData = {
      data: new Uint8ClampedArray(300 * 216 * 4),
      width: 300,
      height: 216,
    } as unknown as ImageData;

    return {
      imageSmoothingEnabled: false,
      clearRect: () => undefined,
      drawImage: () => undefined,
      createImageData: () => imageData,
      putImageData: () => undefined,
    } as unknown as CanvasRenderingContext2D;
  });

  return document.createElement('canvas');
};

const createMockLoader = (
  loadImplementation: loaderModule.CdgLoader['load'],
): loaderModule.CdgLoader =>
  ({
    load: vi.fn(loadImplementation),
    probe: vi.fn(),
    cancel: vi.fn(),
    dispose: vi.fn(),
  }) as unknown as loaderModule.CdgLoader;

describe('CdgPlayer track transitions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports aborted loads via isLoadAbortError', () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';

    expect(isLoadAbortError({ errorValue: abortError })).toBe(true);
    expect(isLoadAbortError({ errorValue: new Error('boom') })).toBe(false);
    expect(isLoadAbortError({ errorValue: 'boom' })).toBe(false);
  });

  it('stops the previous song as soon as a new load starts', async () => {
    createMockCanvas();
    vi.spyOn(URL, 'createObjectURL')
      .mockImplementationOnce(() => 'blob:track-1')
      .mockImplementationOnce(() => 'blob:track-2');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    const pauseSpy = vi
      .spyOn(audio, 'pause')
      .mockImplementation(() => undefined);
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'play').mockResolvedValue(undefined as unknown as void);

    const secondTrack = createDeferred<loaderModule.LoadedTrack>();
    let callCount = 0;
    const loader = createMockLoader(async () => {
      callCount += 1;
      if (callCount === 1) {
        return createTrack({ trackId: 'first' });
      }
      return secondTrack.promise;
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });

    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });
    await player.play();
    expect(player.getState().status).toBe('playing');

    const pending = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });

    // Starting the new song immediately stops and detaches the old one.
    expect(pauseSpy).toHaveBeenCalled();
    expect(player.getState().status).toBe('loading');
    expect(player.getState().currentTimeMs).toBe(0);
    expect(player.getState().trackId).toBeNull();
    // The old track's object URL is released while the new one loads.
    expect(audio.hasAttribute('src')).toBe(false);

    secondTrack.resolve(createTrack({ trackId: 'second' }));
    await pending;
    expect(player.getState().status).toBe('ready');
    expect(player.getState().trackId).toBe('second');
    expect(audio.getAttribute('src')).toBe('blob:track-2');

    player.dispose();
  });

  it('ignores media events from the outgoing song during a transition', async () => {
    createMockCanvas();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:first');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);

    const pendingSecond: { deferred: Deferred<loaderModule.LoadedTrack> | null } =
      { deferred: null };
    let callCount = 0;
    const loader = createMockLoader(async () => {
      callCount += 1;
      if (callCount === 1) {
        return createTrack({ trackId: 'first' });
      }
      const deferred = createDeferred<loaderModule.LoadedTrack>();
      pendingSecond.deferred = deferred;
      return deferred.promise;
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });

    await player.load({ input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) } });
    const pending = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });

    // Events fired by the old audio element must not move the new load.
    audio.dispatchEvent(new Event('timeupdate'));
    audio.dispatchEvent(new Event('play'));
    audio.dispatchEvent(new Event('ended'));

    expect(player.getState().status).toBe('loading');
    expect(player.getState().currentTimeMs).toBe(0);
    expect(player.getState().trackId).toBeNull();

    pendingSecond.deferred?.resolve(createTrack({ trackId: 'second' }));
    await pending;
    expect(player.getState().trackId).toBe('second');

    player.dispose();
  });

  it('lets the newest load win and rejects superseded loads quietly', async () => {
    createMockCanvas();
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => 'blob:second');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);

    const first = createDeferred<loaderModule.LoadedTrack>();
    const second = createDeferred<loaderModule.LoadedTrack>();
    let callCount = 0;
    const loader = createMockLoader(() => {
      callCount += 1;
      return callCount === 1 ? first.promise : second.promise;
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });
    const errorListener = vi.fn();
    player.addEventListener('error', errorListener);

    const firstLoad = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });
    const secondLoad = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });

    second.resolve(createTrack({ trackId: 'second' }));
    await secondLoad;

    expect(player.getState().trackId).toBe('second');
    expect(createUrlSpy).toHaveBeenCalledOnce();

    first.resolve(createTrack({ trackId: 'first' }));
    await expect(firstLoad).rejects.toSatisfy((errorValue: unknown) =>
      isLoadAbortError({ errorValue }),
    );

    // The late first load must not overwrite the winner's state or resources.
    expect(player.getState().trackId).toBe('second');
    expect(player.getState().status).toBe('ready');
    expect(createUrlSpy).toHaveBeenCalledOnce();
    expect(errorListener).not.toHaveBeenCalled();

    player.dispose();
  });

  it('clears sources when switching from video back to graphics audio', async () => {
    createMockCanvas();
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementationOnce(() => 'blob:cdg-1')
      .mockImplementationOnce(() => 'blob:video')
      .mockImplementationOnce(() => 'blob:cdg-2');
    const revokeSpy = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    const audioPauseSpy = vi
      .spyOn(audio, 'pause')
      .mockImplementation(() => undefined);
    const audioLoadSpy = vi
      .spyOn(audio, 'load')
      .mockImplementation(() => undefined);

    const video = document.createElement('video');
    const videoPauseSpy = vi
      .spyOn(video, 'pause')
      .mockImplementation(() => undefined);
    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(video, 'load').mockImplementation(() => {
      Object.defineProperty(video, 'readyState', {
        configurable: true,
        value: HTMLMediaElement.HAVE_ENOUGH_DATA,
      });
      Object.defineProperty(video, 'videoWidth', {
        configurable: true,
        value: 1280,
      });
      Object.defineProperty(video, 'videoHeight', {
        configurable: true,
        value: 720,
      });
    });

    const tracks: loaderModule.LoadedTrack[] = [
      createTrack({ trackId: 'cdg-1' }),
      createTrack({ trackId: 'video', mediaKind: 'video', hasGraphics: false }),
      createTrack({ trackId: 'cdg-2' }),
    ];
    let loadIndex = 0;
    const loader = createMockLoader(async () => {
      const track = tracks[loadIndex] ?? tracks[tracks.length - 1];
      loadIndex += 1;
      return track as loaderModule.LoadedTrack;
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      video,
      loader,
    });

    await player.load({ input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) } });
    expect(audio.getAttribute('src')).toBe('blob:cdg-1');
    expect(video.hasAttribute('src')).toBe(false);

    await player.load({ input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) } });
    expect(video.getAttribute('src')).toBe('blob:video');
    expect(audio.hasAttribute('src')).toBe(false);
    expect(audioPauseSpy).toHaveBeenCalled();
    // The previous CDG track's URL must be revoked during the switch.
    expect(revokeSpy).toHaveBeenCalledWith('blob:cdg-1');

    await player.load({ input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) } });
    expect(audio.getAttribute('src')).toBe('blob:cdg-2');
    expect(video.hasAttribute('src')).toBe(false);
    expect(videoPauseSpy).toHaveBeenCalled();
    expect(audioLoadSpy).toHaveBeenCalled();
    expect(revokeSpy).toHaveBeenCalledWith('blob:video');
    expect(createUrlSpy).toHaveBeenCalledTimes(3);

    player.dispose();
  });

  it('returns to a retryable state after an attachment failure and cleans up its URL', async () => {
    createMockCanvas();
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementationOnce(() => 'blob:broken')
      .mockImplementationOnce(() => 'blob:good');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);

    const video = document.createElement('video');
    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(video, 'load').mockImplementation(() => {
      queueMicrotask(() => {
        video.dispatchEvent(new Event('error'));
      });
    });

    let callCount = 0;
    const loader = createMockLoader(async () => {
      callCount += 1;
      if (callCount === 1) {
        return createTrack({
          trackId: 'broken-video',
          mediaKind: 'video',
          hasGraphics: false,
        });
      }
      return createTrack({ trackId: 'good-cdg' });
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      video,
      loader,
    });

    await expect(
      player.load({ input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) } }),
    ).rejects.toThrow('Unable to read video metadata in this browser.');

    expect(player.getState().status).toBe('error');
    expect(player.getState().trackId).toBeNull();
    expect(video.hasAttribute('src')).toBe(false);
    expect(audio.hasAttribute('src')).toBe(false);

    // The failed attach's temporary URL is revoked immediately.
    const revokeSpy = URL.revokeObjectURL as unknown as ReturnType<typeof vi.fn>;
    expect(revokeSpy).toHaveBeenCalledWith('blob:broken');

    // A subsequent load must still succeed and be playable.
    await player.load({ input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) } });
    expect(player.getState().status).toBe('ready');
    expect(player.getState().trackId).toBe('good-cdg');
    expect(audio.getAttribute('src')).toBe('blob:good');

    await player.play();
    expect(player.getState().status).toBe('playing');
    expect(createUrlSpy).toHaveBeenCalledTimes(2);

    player.dispose();
  });

  it('does not let a disposed player finish an in-flight load', async () => {
    createMockCanvas();
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => 'blob:late');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);

    const pending = createDeferred<loaderModule.LoadedTrack>();
    const loader = createMockLoader(() => pending.promise);

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });

    const pendingLoad = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });

    player.dispose();

    pending.resolve(createTrack({ trackId: 'late' }));

    await expect(pendingLoad).rejects.toSatisfy((errorValue: unknown) =>
      isLoadAbortError({ errorValue }),
    );

    expect(createUrlSpy).not.toHaveBeenCalled();
    expect(audio.hasAttribute('src')).toBe(false);
    expect(
      (player as unknown as { audioEnginesByMedia: Map<unknown, unknown> })
        .audioEnginesByMedia.size,
    ).toBe(0);
    expect(player.getState().trackId).toBeNull();
  });

  it('keeps resource counts flat across many rapid track switches', async () => {
    createMockCanvas();
    let urlCounter = 0;
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => `blob:url-${(urlCounter += 1)}`);
    const revokeSpy = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);

    const video = document.createElement('video');
    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(video, 'load').mockImplementation(() => {
      Object.defineProperty(video, 'readyState', {
        configurable: true,
        value: HTMLMediaElement.HAVE_ENOUGH_DATA,
      });
      Object.defineProperty(video, 'videoWidth', {
        configurable: true,
        value: 1280,
      });
      Object.defineProperty(video, 'videoHeight', {
        configurable: true,
        value: 720,
      });
    });

    let loadIndex = 0;
    const loader = createMockLoader(async () => {
      loadIndex += 1;
      return loadIndex % 3 === 0
        ? createTrack({
            trackId: `video-${loadIndex}`,
            mediaKind: 'video',
            hasGraphics: false,
          })
        : createTrack({ trackId: `audio-${loadIndex}` });
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      video,
      loader,
    });

    for (let index = 0; index < 24; index += 1) {
      await player.load({
        input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
      });
    }

    expect(player.getState().status).toBe('ready');
    expect(
      (player as unknown as { audioEnginesByMedia: Map<unknown, unknown> })
        .audioEnginesByMedia.size,
    ).toBe(2);
    // Exactly one URL remains bound for the active track; everything else is
    // already revoked.
    expect(createUrlSpy.mock.calls.length - revokeSpy.mock.calls.length).toBe(1);

    player.dispose();
    expect(revokeSpy.mock.calls.length).toBe(createUrlSpy.mock.calls.length);
  });

  it('does not mark the new song playing when autoplay of the old one resolves late', async () => {
    createMockCanvas();
    vi.spyOn(URL, 'createObjectURL')
      .mockImplementationOnce(() => 'blob:first')
      .mockImplementationOnce(() => 'blob:second');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);

    const slowPlay = createDeferred<void>();
    let playCallCount = 0;
    vi.spyOn(audio, 'play').mockImplementation(() => {
      playCallCount += 1;
      return playCallCount === 1
        ? slowPlay.promise
        : Promise.resolve(undefined as unknown as void);
    });

    const secondTrack = createDeferred<loaderModule.LoadedTrack>();
    let callCount = 0;
    const loader = createMockLoader(async () => {
      callCount += 1;
      if (callCount === 1) {
        return createTrack({ trackId: 'first' });
      }
      return secondTrack.promise;
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });

    const firstLoad = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
      autoplay: true,
    });
    const secondLoad = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });

    secondTrack.resolve(createTrack({ trackId: 'second' }));
    await secondLoad;
    expect(player.getState().status).toBe('ready');

    // The superseded autoplay settles after the second load is ready.
    slowPlay.resolve();
    await expect(firstLoad).rejects.toSatisfy((errorValue: unknown) =>
      isLoadAbortError({ errorValue }),
    );
    expect(player.getState().status).toBe('ready');
    expect(player.getState().trackId).toBe('second');

    player.dispose();
  });

  it('aborts and cleans up when a caller-provided signal fires mid-load', async () => {
    createMockCanvas();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ignored');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);

    const pendingLoad: { deferred: Deferred<loaderModule.LoadedTrack> | null } =
      { deferred: null };
    const loader = createMockLoader(() => {
      const deferred = createDeferred<loaderModule.LoadedTrack>();
      pendingLoad.deferred = deferred;
      return deferred.promise;
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });

    const controller = new AbortController();
    const pending = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
      loaderOptions: { signal: controller.signal },
    });

    controller.abort();
    pendingLoad.deferred?.resolve(createTrack({ trackId: 'aborted-track' }));

    await expect(pending).rejects.toSatisfy((errorValue: unknown) =>
      isLoadAbortError({ errorValue }),
    );
    expect(player.getState().status).toBe('error');
    expect(audio.hasAttribute('src')).toBe(false);

    player.dispose();
  });

  it('rejects loads after dispose without touching the stage', async () => {
    createMockCanvas();
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => 'blob:ignored');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    const playSpy = vi
      .spyOn(audio, 'play')
      .mockImplementation(() => Promise.resolve());

    const loader = createMockLoader(async () => createTrack({ trackId: 'late' }));

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });

    player.dispose();

    await expect(
      player.load({ input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) } }),
    ).rejects.toSatisfy((errorValue: unknown) =>
      isLoadAbortError({ errorValue }),
    );
    expect(loader.load).not.toHaveBeenCalled();
    expect(createUrlSpy).not.toHaveBeenCalled();
    expect(player.getState().status).toBe('idle');

    // All control methods are inert once disposed.
    await player.play();
    player.pause();
    player.stop();
    player.seek({ percentage: 50 });
    player.setVolume({ value: 0.5 });
    player.setTempo({ value: 1.5 });
    player.setPitchSemitones({ value: 3 });
    player.dispose();

    expect(playSpy).not.toHaveBeenCalled();
    expect(player.getState().status).toBe('idle');
  });

  it('cleans up when the player has no video element for a video track', async () => {
    createMockCanvas();
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => 'blob:video-without-element');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);

    const loader = createMockLoader(async () =>
      createTrack({ trackId: 'video', mediaKind: 'video', hasGraphics: false }),
    );

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });

    await expect(
      player.load({ input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) } }),
    ).rejects.toThrow(
      'Loaded video media but no video element was provided to the player.',
    );
    expect(player.getState().status).toBe('error');
    expect(player.getState().trackId).toBeNull();
    expect(createUrlSpy).not.toHaveBeenCalled();
    expect(audio.hasAttribute('src')).toBe(false);

    player.dispose();
  });

  it('leaves a blank graphics stage and cleared timeline right after a switch starts', async () => {
    createMockCanvas();
    vi.spyOn(URL, 'createObjectURL')
      .mockImplementationOnce(() => 'blob:first')
      .mockImplementationOnce(() => 'blob:second');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => undefined);
    vi.spyOn(audio, 'pause').mockImplementation(() => undefined);

    const secondTrack = createDeferred<loaderModule.LoadedTrack>();
    let callCount = 0;
    const loader = createMockLoader(async () => {
      callCount += 1;
      if (callCount === 1) {
        return createTrack({ trackId: 'first' });
      }
      return secondTrack.promise;
    });

    const player = new CdgPlayer({
      canvas: createMockCanvas(),
      audio,
      loader,
    });

    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });
    let currentTimeValue = 42.5;
    Object.defineProperty(audio, 'currentTime', {
      configurable: true,
      get: () => currentTimeValue,
      set: (value: number) => {
        currentTimeValue = value;
      },
    });
    audio.dispatchEvent(new Event('timeupdate'));
    expect(player.getState().currentTimeMs).toBe(42_500);

    const pending = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(8) },
    });

    // The old song's draw state and timeline are cleared immediately.
    const internals = player as unknown as {
      hasGraphicsTrack: boolean;
      cdgPlayer: { pc: number };
    };
    expect(internals.hasGraphicsTrack).toBe(false);
    expect(internals.cdgPlayer.pc).toBe(0);
    expect(player.getState().currentTimeMs).toBe(0);
    expect(player.getState().durationMs).toBe(0);

    secondTrack.resolve(createTrack({ trackId: 'second' }));
    await pending;
    expect(player.getState().trackId).toBe('second');

    player.dispose();
  });
});
