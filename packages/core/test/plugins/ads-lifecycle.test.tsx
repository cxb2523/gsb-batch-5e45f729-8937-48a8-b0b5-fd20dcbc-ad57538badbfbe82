import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlayer } from "../../src/core/player";
import type { AdEngine, AdHost, AdInfo } from "../../src/plugins/ads/engine";
import { ads } from "../../src/plugins/ads/index";
import { vast } from "../../src/plugins/ads/vast";

const settle = async (rounds = 5) => {
  await act(async () => {
    for (let index = 0; index < rounds; index += 1) await Promise.resolve();
  });
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mounted(plugins: Parameters<typeof createPlayer>[0], src = "/content.mp4") {
  const player = createPlayer({ src, ...plugins });
  const root = document.createElement("div");
  const video = document.createElement("video");
  video.setAttribute("data-part", "media");
  root.append(video);
  document.body.append(root);
  cleanups.push(() => root.remove());
  cleanups.push(player.mount(root));
  cleanups.push(player.attach(video));
  await settle();
  return {
    player,
    root,
    video,
    media: () => player.getState().media,
    adState: () => player.plugin(ads).state(),
    adContainer: () => root.querySelector('[data-part="ad-container"]'),
    adMedia: () => root.querySelector('[data-part="ad-media"]'),
  };
}

const adInfo = (overrides: Partial<AdInfo> = {}): AdInfo => ({
  duration: 15,
  skipAfter: 5,
  position: 1,
  total: 1,
  clickThrough: null,
  ...overrides,
});

/**
 * A scripted engine whose break timing the test drives by hand. It renders a real
 * video element for the ad, like `vast()` does, so its play/pause state is honest.
 */
function manualEngine(options: { neverResolve?: boolean; startBreak?: boolean } = {}) {
  const { neverResolve = false, startBreak = true } = options;
  let host: AdHost | null = null;
  let resolveRequest: (() => void) | null = null;
  let adVideo: HTMLVideoElement | null = null;
  const calls: string[] = [];
  const engine: AdEngine = {
    get time() {
      return adVideo?.currentTime ?? 0;
    },
    prepare(next) {
      calls.push("prepare");
      host = next;
      adVideo = document.createElement("video");
      adVideo.setAttribute("data-part", "ad-media");
      next.container.append(adVideo);
    },
    request() {
      calls.push("request");
      return new Promise<void>((resolve) => {
        resolveRequest = resolve;
        if (neverResolve) return;
        if (startBreak && host && adVideo) {
          host.breakStart();
          host.adStart(adInfo());
          adVideo.src = "/ad.mp4";
          adVideo.load();
          void adVideo.play().catch(() => {});
        }
        resolve();
      });
    },
    play() {
      calls.push("play");
      void adVideo?.play();
    },
    pause() {
      calls.push("pause");
      adVideo?.pause();
    },
    skip() {
      calls.push("skip");
      host?.breakEnd();
    },
    setVolume() {},
    destroy() {
      calls.push("destroy");
      adVideo?.remove();
      adVideo = null;
      host = null;
    },
  };
  return {
    engine,
    calls,
    host: () => host,
    resolveRequest: () => resolveRequest?.(),
    startBreak() {
      if (host && adVideo) {
        host.breakStart();
        host.adStart(adInfo());
        adVideo.src = "/ad.mp4";
        adVideo.load();
        void adVideo.play().catch(() => {});
      }
    },
    endBreak() {
      host?.breakEnd();
    },
  };
}

describe("ad break lifecycle", () => {
  it("never lets a late pre-roll interrupt content that already started", async () => {
    const fake = manualEngine({ neverResolve: true });
    const view = await mounted({ plugins: [ads({ engine: () => fake.engine, timeout: 20 })] });

    await act(async () => {
      void view.player.commands.play();
    });
    expect(view.video.paused).toBe(true);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await settle();
    expect(view.video.paused).toBe(false);
    expect(view.adState().active).toBe(false);
    expect(fake.calls).toContain("destroy");
    expect(view.adContainer()).toBeNull();

    // The request settles long after the timeout, then tries to start a break.
    act(() => fake.resolveRequest());
    await settle();
    fake.startBreak();
    await settle();
    expect(view.media().provider).toBe("native");
    expect(view.video.paused).toBe(false);
    expect(view.adState().active).toBe(false);
    expect(view.adContainer()).toBeNull();
  });

  it("requests once per source: reloading the same video never replays the pre-roll", async () => {
    const factory = vi.fn(() => manualEngine().engine);
    const { player } = await mounted({ plugins: [ads({ engine: factory })] }, "/a.mp4");

    await player.commands.play();
    await settle();
    expect(factory).toHaveBeenCalledTimes(1);

    player.commands.reload(10);
    await settle();
    await player.commands.play();
    await settle();
    expect(factory).toHaveBeenCalledTimes(1);

    player.commands.setSource("/b.mp4");
    await settle();
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("makes exactly one request per swap across twenty rapid source changes", async () => {
    const factory = vi.fn((_source: { src: string }) => manualEngine({ startBreak: false }).engine);
    const { player } = await mounted({ plugins: [ads({ engine: factory })] }, "/src-0.mp4");
    // The mounted source made the first engine; each of the twenty swaps adds exactly one.
    expect(factory).toHaveBeenCalledTimes(1);

    for (let index = 1; index <= 20; index += 1) {
      player.commands.setSource(`/src-${index}.mp4`);
      await settle(2);
    }
    expect(factory).toHaveBeenCalledTimes(21);
    expect(factory.mock.calls.slice(1).map(([source]) => source.src)).toEqual(
      Array.from({ length: 20 }, (_, index) => `/src-${index + 1}.mp4`)
    );
  });

  it("releases the overlay, media, lock and state when swapping source mid-break", async () => {
    const first = manualEngine({ startBreak: false });
    const second = manualEngine({ startBreak: false });
    const factory = vi.fn((source: { src: string }) =>
      source.src === "/b.mp4" ? second.engine : first.engine
    );
    const view = await mounted({ plugins: [ads({ engine: factory })] }, "/a.mp4");

    await view.player.commands.play();
    await settle();
    first.startBreak();
    await settle();
    expect(view.adState().active).toBe(true);
    expect(view.media().locks.map((lock) => lock.id)).toEqual(["ads"]);
    expect(view.adContainer()).not.toBeNull();

    view.player.commands.setSource("/b.mp4");
    await settle();

    expect(first.calls).toContain("destroy");
    expect(view.adState().active).toBe(false);
    expect(view.adState().ad).toBeNull();
    expect(view.media().locks).toEqual([]);
    expect(view.media().timeline.kind).toBe("vod");
    expect(view.adContainer()).toBeNull();
    expect(view.root.querySelector('[data-part="ad-overlay"]')).toBeNull();

    // The new video gets its own fresh request rather than inheriting the old break.
    await view.player.commands.play();
    await settle();
    expect(second.calls).toContain("request");
    expect(view.adState().active).toBe(false);
  });

  it("releases everything on unmount even while a break is running", async () => {
    const fake = manualEngine({ startBreak: false });
    const view = await mounted({ plugins: [ads({ engine: () => fake.engine })] });
    await view.player.commands.play();
    await settle();
    fake.startBreak();
    await settle();

    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    await settle();

    expect(fake.calls).toContain("destroy");
    expect(document.querySelector('[data-part="ad-container"]')).toBeNull();
    expect(document.querySelector('[data-part="ad-media"]')).toBeNull();
  });

  it("keeps the content paused when the viewer paused during the break", async () => {
    const fake = manualEngine({ startBreak: false });
    const { player, root, video, media } = await mounted({
      plugins: [ads({ engine: () => fake.engine })],
    });

    await player.commands.play();
    await settle();
    fake.startBreak();
    await settle();
    expect(video.paused).toBe(true);

    player.commands.pause();
    await settle();
    const adVideo = root.querySelector<HTMLVideoElement>('[data-part="ad-media"]');
    expect(fake.calls).toContain("pause");
    expect(adVideo?.paused).toBe(true);

    fake.endBreak();
    await settle();
    expect(video.paused).toBe(true);
    expect(media().paused).toBe(true);
    expect(media().provider).toBe("native");
  });

  it("resumes content with the viewer's play intent when they never paused", async () => {
    const fake = manualEngine({ startBreak: false });
    const { player, video } = await mounted({ plugins: [ads({ engine: () => fake.engine })] });

    await player.commands.play();
    await settle();
    fake.startBreak();
    await settle();
    expect(video.paused).toBe(true);

    fake.endBreak();
    await settle();
    expect(video.paused).toBe(false);
    expect(player.plugin(ads).state().active).toBe(false);
  });

  it("carries volume and mute changes made during the break onto the content", async () => {
    const fake = manualEngine({ startBreak: false });
    const { player, video } = await mounted({ plugins: [ads({ engine: () => fake.engine })] });
    video.volume = 1;
    video.muted = false;

    await player.commands.play();
    await settle();
    fake.startBreak();
    await settle();

    // As if an engine applied these to its own media element.
    player.commands.setVolume(0.25);
    player.commands.setMuted(true);
    await settle();
    expect(video.volume).toBe(1);

    fake.endBreak();
    await settle();
    expect(video.volume).toBe(0.25);
    expect(video.muted).toBe(true);
    expect(video.paused).toBe(false);
  });

  it("blocks seeking and rate changes during a break and restores them after", async () => {
    const fake = manualEngine({ startBreak: false });
    const { player, video, media } = await mounted({ plugins: [ads({ engine: () => fake.engine })] });

    await player.commands.play();
    await settle();
    fake.startBreak();
    await settle();

    player.commands.seek(30);
    player.commands.setRate(2);
    expect(video.currentTime).toBe(0);
    expect(video.playbackRate).toBe(1);
    expect(media().locks.map((lock) => lock.commands)).toEqual([["seek", "rate"]]);

    fake.endBreak();
    await settle();
    expect(media().locks).toEqual([]);
    player.commands.seek(30);
    player.commands.setRate(2);
    expect(video.currentTime).toBe(30);
    expect(video.playbackRate).toBe(2);
  });

  it("closes cleanly after a skipped break", async () => {
    const fake = manualEngine({ startBreak: false });
    const view = await mounted({ plugins: [ads({ engine: () => fake.engine })] });
    await view.player.commands.play();
    await settle();
    fake.startBreak();
    await settle();
    view.player.plugin(ads).commands.skip();
    await settle();
    expect(view.media().provider).toBe("native");
    expect(view.video.paused).toBe(false);
    expect(view.adState().active).toBe(false);
    expect(view.adContainer()).toBeNull();
  });

  it("clears the break state and overlay once a failed break is reported", async () => {
    // Driven without an auto-start, so the break's failure is the only transition.
    const fake = manualEngine({ startBreak: false });
    const onError = vi.fn();
    const view = await mounted(
      { plugins: [ads({ engine: () => fake.engine, onError })] },
      "/broken.mp4"
    );
    await view.player.commands.play();
    await settle();
    fake.startBreak();
    await settle(10);
    expect(view.adState().active).toBe(true);

    act(() => fake.host()?.error(new Error("Broken file")));
    await settle();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ads-playback", fatal: false })
    );

    act(() => fake.host()?.breakEnd());
    await settle();
    expect(view.media().provider).toBe("native");
    expect(view.media().locks).toEqual([]);
    expect(view.adState().active).toBe(false);
    expect(view.adContainer()).toBeNull();
  });

  it("leaves no timer running once the break is over", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const fake = manualEngine({ startBreak: false });
    const view = await mounted({
      plugins: [ads({ engine: () => fake.engine, timeout: 1000 })],
    });
    await view.player.commands.play();
    await settle();
    // The break starting clears the timeout timer instead of leaving it pending.
    expect(setTimeoutSpy).toHaveBeenCalled();
    expect(clearTimeoutSpy).toHaveBeenCalled();

    fake.endBreak();
    await settle();
    // Every timer the gate opened was paired with a clear.
    const opened = setTimeoutSpy.mock.calls.length;
    const cleared = clearTimeoutSpy.mock.calls.length;
    expect(cleared).toBeGreaterThanOrEqual(opened);
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });
});

describe("vast engine teardown", () => {
  const xml = `<?xml version="1.0"?><VAST version="3.0"><Ad><InLine>
    <Creatives><Creative><Linear skipoffset="00:00:05">
      <Duration>00:00:15</Duration>
      <MediaFiles>
        <MediaFile delivery="progressive" type="video/mp4">https://cdn.test/ad.mp4</MediaFile>
      </MediaFiles>
    </Linear></Creative></Creatives>
  </InLine></Ad></VAST>`;

  it("ignores a tag that returns after the source was swapped away", async () => {
    let resolveTag: ((body: string) => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolveTag = (body: string) =>
              resolve({ ok: true, status: 200, text: async () => body });
          })
      )
    );

    const view = await mounted({ plugins: [ads({ engine: vast({ tag: "/tag.xml" }) })] });

    await view.player.commands.play();
    await settle();
    // Leave for another video while the tag request is still in flight.
    view.player.commands.setSource("/next.mp4");
    await settle();
    expect(view.adState().active).toBe(false);

    act(() => resolveTag?.(xml));
    await settle(10);

    expect(view.media().provider).toBe("native");
    expect(view.adState().active).toBe(false);
    expect(view.root.querySelector('[data-part="ad-container"]')).toBeNull();
    expect(view.root.querySelector('[data-part="ad-media"]')).toBeNull();
  });

  it("releases the ad media element and listeners when swapped mid-break", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, text: async () => xml }))
    );
    vi.stubGlobal("Image", class {
      set src(_url: string) {}
    });

    const view = await mounted({
      src: "/first.mp4",
      plugins: [ads({ engine: vast({ tag: "/tag.xml" }) })],
    });

    await act(async () => {
      await view.player.commands.play();
    });
    await settle(10);
    const adMedia = view.root.querySelector('[data-part="ad-media"]');
    expect(adMedia).not.toBeNull();
    expect(view.media().timeline.kind).toBe("ad");

    view.player.commands.setSource("/second.mp4");
    await settle(10);

    expect(view.root.querySelector('[data-part="ad-media"]')).toBeNull();
    expect(view.root.querySelector('[data-part="ad-container"]')).toBeNull();
    expect(view.adState().active).toBe(false);
    expect(view.media().locks).toEqual([]);
    expect(view.media().timeline.kind).toBe("vod");
  });
});
