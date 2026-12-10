import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoSeekSlider, Props } from '..';
import { resetImagePreloadCache } from '../utils/preloadImage';

const getWrapper = (overrides: Partial<Props> = {}): any => (
  <VideoSeekSlider
    max={100000}
    currentTime={0}
    bufferTime={0}
    onChange={() => undefined}
    offset={0}
    limitTimeTooltipBySides={true}
    {...overrides}
  />
);

const vtt = (sprite: string): string =>
  `WEBVTT\n\n00:00:00.000 --> 00:01:40.000\n${sprite}#xywh=0,0,160,90\n`;

const TRACK_WIDTH = 100;

class MockImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  src = '';
}

describe('VideoSeekSlider preview source ownership', () => {
  let images: MockImage[];

  beforeEach(() => {
    images = [];
    resetImagePreloadCache();
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(
      TRACK_WIDTH
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: TRACK_WIDTH,
    } as DOMRect);
    vi.stubGlobal(
      'Image',
      vi.fn(() => {
        const image = new MockImage();
        images.push(image);
        return image;
      })
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetImagePreloadCache();
  });

  const getTrack = (): HTMLElement => screen.getByTestId('main-track');

  const hoverTrack = (): void => {
    fireEvent.pointerMove(getTrack(), { clientX: 30 });
  };

  describe('VTT source switching', () => {
    it('aborts the previous source fetch when the source changes', async () => {
      const signals: AbortSignal[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(((
        _url: string,
        init?: RequestInit
      ) => {
        signals.push(init!.signal!);
        return new Promise(() => undefined);
      }) as typeof fetch);

      const { rerender } = render(
        getWrapper({ previewThumbnails: '/media/a.vtt' })
      );
      rerender(getWrapper({ previewThumbnails: '/media/b.vtt' }));

      expect(signals).toHaveLength(2);
      expect(signals[0].aborted).toBe(true);
      expect(signals[1].aborted).toBe(false);
    });

    it('never renders frames from a superseded source that resolves late', async () => {
      let resolveA: (response: Response) => void = () => undefined;
      const fetchA = new Promise<Response>((resolve) => {
        resolveA = resolve;
      });
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(((url: string) =>
          url.endsWith('a.vtt')
            ? fetchA
            : Promise.resolve(
                new Response(vtt('b-sheet.jpg'))
              )) as typeof fetch);

      const { rerender } = render(
        getWrapper({ previewThumbnails: '/media/a.vtt' })
      );

      rerender(getWrapper({ previewThumbnails: '/media/b.vtt' }));
      hoverTrack();

      // The current source B lands first and is rendered.
      const preview = await screen.findByTestId('preview-screen');
      expect(
        (preview.firstElementChild as HTMLElement).style.backgroundImage
      ).toContain('b-sheet.jpg');

      // The superseded source A resolves afterwards and must be ignored.
      resolveA(new Response(vtt('a-sheet.jpg')));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      expect(
        (screen.getByTestId('preview-screen').firstElementChild as HTMLElement)
          .style.backgroundImage
      ).toContain('b-sheet.jpg');
    });

    it('ends on the last source after rapid sequential switches, even if an old fetch resolves last', async () => {
      const resolvers: Array<(response: Response) => void> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        (() =>
          new Promise<Response>((resolve) => {
            resolvers.push(resolve);
          })) as typeof fetch
      );

      const { rerender } = render(
        getWrapper({ previewThumbnails: '/media/a.vtt' })
      );
      rerender(getWrapper({ previewThumbnails: '/media/b.vtt' }));
      rerender(getWrapper({ previewThumbnails: '/media/c.vtt' }));
      hoverTrack();

      // Resolve in reverse order: the oldest in-flight fetch finishes last.
      resolvers
        .slice()
        .reverse()
        .forEach((resolve, reversedIndex) => {
          const originalIndex = resolvers.length - 1 - reversedIndex;
          resolve(new Response(vtt(`${'abc'[originalIndex]}-sheet.jpg`)));
        });

      const preview = await screen.findByTestId('preview-screen');
      expect(
        (preview.firstElementChild as HTMLElement).style.backgroundImage
      ).toContain('c-sheet.jpg');

      // Every superseded fetch was aborted.
      const calls = vi.mocked(globalThis.fetch).mock.calls;
      expect(calls).toHaveLength(3);
      const abortedSignals = calls.map(([, init]) => init!.signal!.aborted);
      expect(abortedSignals).toEqual([true, true, false]);
    });

    it('shows no preview frames until the current source is ready', () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        (() => new Promise(() => undefined)) as typeof fetch
      );

      const { rerender } = render(
        getWrapper({
          previewThumbnails: [
            {
              fromMs: 0,
              toMs: 100000,
              url: 'old-sheet.jpg',
              width: 160,
              height: 90,
            },
          ],
        })
      );
      hoverTrack();
      expect(screen.getByTestId('preview-screen')).toBeInTheDocument();

      rerender(getWrapper({ previewThumbnails: '/media/a.vtt' }));
      hoverTrack();

      expect(screen.queryByTestId('preview-screen')).not.toBeInTheDocument();
    });
  });

  describe('sprite preloading', () => {
    const thumbnails = (sprite: string) => [
      {
        fromMs: 0,
        toMs: 50000,
        url: sprite,
        x: 0,
        y: 0,
        width: 320,
        height: 180,
      },
      {
        fromMs: 50000,
        toMs: 100000,
        url: sprite,
        x: 320,
        y: 0,
        width: 320,
        height: 180,
      },
    ];

    it('loads each sprite url only once on the first hover, not before', () => {
      render(getWrapper({ previewThumbnails: thumbnails('sprite-a.jpg') }));

      expect(images).toHaveLength(0);

      hoverTrack();

      expect(images).toHaveLength(1);
      expect(images[0].src).toBe('sprite-a.jpg');
    });

    it('does not reload sprites when hovering, leaving and hovering again', () => {
      render(getWrapper({ previewThumbnails: thumbnails('sprite-a.jpg') }));

      hoverTrack();
      images[0].onload?.();

      fireEvent.pointerLeave(getTrack());
      hoverTrack();
      fireEvent.pointerLeave(getTrack());
      hoverTrack();

      expect(images).toHaveLength(1);
    });

    it('cancels the in-flight sprites of a superseded source and loads the new one', () => {
      const { rerender } = render(
        getWrapper({ previewThumbnails: thumbnails('sprite-a.jpg') })
      );
      hoverTrack();

      expect(images).toHaveLength(1);
      expect(images[0].src).toBe('sprite-a.jpg');

      // Switch sources while A is still in flight.
      rerender(getWrapper({ previewThumbnails: thumbnails('sprite-b.jpg') }));
      hoverTrack();

      expect(images[0].src).toBe('');
      expect(images[0].onload).toBeNull();
      expect(images).toHaveLength(2);
      expect(images[1].src).toBe('sprite-b.jpg');
    });

    it('does not pile up loads across rapid switches and settles on the last source', () => {
      const { rerender } = render(
        getWrapper({ previewThumbnails: thumbnails('sprite-a.jpg') })
      );
      hoverTrack();

      rerender(getWrapper({ previewThumbnails: thumbnails('sprite-b.jpg') }));
      hoverTrack();

      rerender(getWrapper({ previewThumbnails: thumbnails('sprite-c.jpg') }));
      hoverTrack();

      // One image per distinct url; superseded in-flight ones were cancelled.
      expect(images.map((image) => image.src)).toEqual([
        '',
        '',
        'sprite-c.jpg',
      ]);
      expect(images).toHaveLength(3);
    });

    it('leaving the track keeps the loaded sprite so re-hover is instant', () => {
      render(getWrapper({ previewThumbnails: thumbnails('sprite-a.jpg') }));

      hoverTrack();
      images[0].onload?.();
      fireEvent.pointerLeave(getTrack());

      expect(images[0].src).toBe('sprite-a.jpg');

      hoverTrack();

      expect(images).toHaveLength(1);
    });
  });
});
