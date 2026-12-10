"use client";

import { useEffect, type ReactElement } from "react";
import { toErrorInfo } from "../../core/kit-error";
import { definePlugin } from "../../core/plugin";
import type { Scope } from "../../core/scope";
import type { KnownVideoErrorCode, MediaErrorInfo, MediaState, Provider, Sink, SourceObject } from "../../core/types";
import { formatTime } from "../../lib/format-time";
import { usePlayer } from "../../react/context";
import { useCommands, useCurrentTime, useLabel, useVideoState } from "../../react/hooks";
import { Button } from "../../react/primitives/button";
import { useFocusFallback } from "../../react/primitives/focus-fallback";
import type { AdEngine, AdHost, AdInfo } from "./engine";

export type { AdEngine, AdHost, AdInfo } from "./engine";

export interface AdsOptions {
  /** Creates an engine for each source, or returns null for no ads on that one. */
  engine: (source: SourceObject) => AdEngine | null;
  /** Milliseconds to wait for a pre-roll before playing the content instead. */
  timeout?: number;
  /** Told about every failure, since the viewer never sees them. `Root`'s `onError` hears these too. */
  onError?: (error: MediaErrorInfo) => void;
}

/** Puts an ad on the timeline, so `Timeline` and `Time` need no special cases. */
class AdProvider implements Provider {
  readonly name = "ad";
  private sink: Sink | null = null;

  constructor(private readonly engine: AdEngine) {}

  get time() {
    return this.engine.time;
  }

  attach(_element: HTMLVideoElement | null, sink: Sink, _scope: Scope) {
    this.sink = sink;
  }

  /** Called as each ad in a break begins. */
  show(duration: number) {
    this.sink?.update({
      duration,
      timeline: { start: 0, end: duration, kind: "ad" },
      paused: false,
      started: true,
      status: "ready",
    });
    this.sink?.sync();
  }

  async load() {}

  async play() {
    await this.engine.play();
    this.sink?.update({ paused: false });
  }

  pause() {
    this.engine.pause();
    this.sink?.update({ paused: true });
  }

  seek() {}

  setVolume(volume: number, muted: boolean) {
    this.engine.setVolume(volume, muted);
  }

  setRate() {}

  snapshot(): Partial<MediaState> {
    return { paused: false, waiting: false, seeking: false, ended: false };
  }

  destroy() {
    this.sink = null;
  }
}

/** Everything one play gate invocation owns, so a source change can invalidate it all. */
interface AdSession {
  readonly engine: AdEngine;
  /** Ends the whole session: provider, lock, engine, container and timer. Idempotent. */
  dispose(): void;
}

/**
 * Ad breaks through a pluggable engine. Failing open is the rule: if an ad is blocked,
 * slow, or broken, the content plays and `onError` hears about it.
 */
export const ads = definePlugin("ads", (options: AdsOptions) => {
  const { timeout = 3000, onError } = options;
  let engine: AdEngine | null = null;
  let requested = false;
  // Reloading a video mustn't show its pre-roll again.
  let requestedFor: string | null = null;
  let session: AdSession | null = null;
  let generation = 0;

  const report = (
    context: { error(error: MediaErrorInfo): void },
    code: KnownVideoErrorCode,
    cause: unknown
  ) => {
    const error = toErrorInfo(cause, { code, fatal: false, retryable: false });
    onError?.(error);
    context.error(error);
  };

  return {
    state: () => ({
      /** True during an ad break. */
      active: false,
      /** The current ad, or null until one starts and after the break. */
      ad: null as AdInfo | null,
      /** True when the engine draws its own ad controls, which hides the built-in overlay. */
      ownsUi: false,
    }),
    attrs: { "data-ad": (state) => state.active },
    commands: () => ({
      /** Asks the engine to skip the current ad. */
      skip() {
        engine?.skip();
      },
      /** Tells the engine the viewer followed the ad's link, for its tracking. */
      clicked() {
        engine?.clicked?.();
      },
    }),
    source(context, source, scope) {
      requested = false;
      if (source.src === requestedFor) return;
      requestedFor = null;
      // Any request still in flight belongs to a previous source and is dead from here.
      generation += 1;
      // A previous engine's overlay state must never open the new video on an ad screen.
      context.set({ active: false, ad: null, ownsUi: false });
      let current: AdEngine | null;
      try {
        current = options.engine(source);
      } catch (error) {
        report(context, "ads-setup", error);
        current = null;
      }
      engine = current;
      if (!current) return;
      const created = current;
      context.set({ ownsUi: created.ownsUi ?? false });
      context.watch(
        scope,
        (media) => media.ended,
        (ended) => {
          if (ended) created.contentEnded?.();
        }
      );
      scope.add(() => {
        // Invalidate first, so anything engine.destroy() resolves can't touch the player.
        generation += 1;
        if (session?.engine === created) {
          session.dispose();
        } else {
          created.destroy();
        }
        if (engine === created) engine = null;
      });
    },
    gates: {
      play(request, next, context) {
        const current = engine;
        const video = context.video();
        const root = context.root();
        if (!current || requested || !video || !root) return next(request);
        requested = true;
        requestedFor = context.media().source?.src ?? null;

        // Unlocks this element for later, since it'll resume after the break, without
        // a gesture. Pausing in the same tick means no sound can play.
        video.play().catch(() => {});
        video.pause();

        const container = document.createElement("div");
        container.setAttribute("data-part", "ad-container");
        root.append(container);

        const sessionGeneration = generation;
        let inBreak = false;
        let breakEnded = false;
        let disposed = false;
        let containerRemoved = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let adProvider: AdProvider | null = null;
        let releaseProvider: (() => void) | null = null;
        let unlock: (() => void) | null = null;

        const stale = () => disposed || generation !== sessionGeneration;

        const removeContainer = () => {
          if (containerRemoved) return;
          containerRemoved = true;
          container.remove();
        };

        const finishBreak = () => {
          if (!inBreak) return;
          inBreak = false;
          releaseProvider?.();
          releaseProvider = null;
          unlock?.();
          unlock = null;
          adProvider = null;
          context.set({ active: false, ad: null });
        };

        const active: AdSession = {
          engine: current,
          dispose() {
            if (disposed) return;
            disposed = true;
            clearTimeout(timer);
            finishBreak();
            current.destroy();
            if (engine === current) engine = null;
            removeContainer();
            if (session === active) session = null;
          },
        };
        session = active;

        const host: AdHost = {
          video,
          container,
          breakStart() {
            if (stale() || inBreak || containerRemoved) return;
            inBreak = true;
            // A pre-roll that actually started can no time out later.
            clearTimeout(timer);
            context.commands.pause();
            const provider = new AdProvider(current);
            adProvider = provider;
            unlock = context.lock("ads", ["seek", "rate"]);
            releaseProvider = context.pushProvider(provider);
            context.set({ active: true });
          },
          adStart(ad) {
            if (stale() || !inBreak) return;
            adProvider?.show(ad.duration);
            context.set({ ad });
          },
          error(error) {
            if (stale()) return;
            report(context, "ads-playback", error);
          },
          breakEnd() {
            if (stale() || !inBreak) return;
            // Read the viewer's choices before releasing the ad provider.
            const { paused, volume, muted } = context.media();
            finishBreak();
            breakEnded = true;
            // The engine has drawn its last frame; release the ad overlay now rather
            // than leaving it over the content until the next source swap.
            current.destroy();
            if (engine === current) engine = null;
            removeContainer();
            if (session === active) session = null;
            // Volume and mute changes made on the ad element don't reach the content
            // element on their own, so hand the viewer's choices back to it.
            video.volume = volume;
            video.muted = muted;
            // A pause made during the break stays the content's state; otherwise the
            // content resumes, preserving the play intent that opened the gate.
            if (!paused) void context.commands.play();
          },
        };

        try {
          current.prepare(host);
        } catch (error) {
          report(context, "ads-setup", error);
          active.dispose();
          return next(request);
        }

        const expiry = new Promise<"expired">((resolve) => {
          timer = setTimeout(() => resolve("expired"), timeout);
        });
        return Promise.race([current.request(), expiry])
          .catch((error) => {
            if (stale()) return;
            clearTimeout(timer);
            report(context, "ads-request", error);
            // A failure once a break is running still has to close that break cleanly.
            if (inBreak) host.breakEnd();
          })
          .then((outcome) => {
            if (stale()) return;
            clearTimeout(timer);
            // The content starts now, so a pre-roll arriving late mustn't interrupt it.
            if (outcome === "expired" && !inBreak && !breakEnded) {
              report(context, "ads-timeout", new Error("Timed out waiting for a pre-roll."));
              active.dispose();
            }
            // A break that ran resumes the content itself through breakEnd.
            if (inBreak || breakEnded) return;
            return next(request);
          });
      },
    },
    slots: { overlay: AdOverlay },
  };
});

/** Says it's an ad and how long is left, and offers skip when allowed. */
export function AdOverlay(): ReactElement | null {
  const ad = useVideoState(ads, (state) => state.ad);
  const ownsUi = useVideoState(ads, (state) => state.ownsUi);
  const player = usePlayer();
  const label = useLabel("ad", "Ad");
  const spoken = ad ? `${label}${countOf(ad)}` : null;

  // Also for an ad SDK that draws its own overlay, since this is only about what's playing.
  useEffect(() => {
    if (spoken) player.announce(spoken);
  }, [player, spoken]);

  // Mounted only during ads, since following time renders once a second.
  return ad && !ownsUi ? <ActiveAd ad={ad} /> : null;
}
AdOverlay.displayName = "Video.AdOverlay";

const countOf = (ad: AdInfo) => ((ad.total ?? 1) > 1 ? ` ${ad.position} / ${ad.total}` : "");

function ActiveAd({ ad }: { ad: AdInfo }) {
  const player = usePlayer();
  const overlay = useFocusFallback<HTMLDivElement>();
  const time = useCurrentTime();
  const { skip, clicked } = useCommands(ads);
  const label = useLabel("ad", "Ad");
  const skipAd = useLabel("skipAd", "Skip ad");
  const skipIn = useLabel("skipAdIn", "Skip in");
  const learnMore = useLabel("learnMore", "Learn more");

  const wait = ad.skipAfter === null ? null : Math.max(Math.ceil(ad.skipAfter - time), 0);
  const remaining = formatTime(Math.max(ad.duration - time, 0));
  const skippable = wait === 0;

  useEffect(() => {
    if (skippable) player.announce(skipAd);
  }, [player, skipAd, skippable]);

  return (
    <div ref={overlay} data-part="ad-overlay">
      <span data-part="ad-label">
        {label}
        {countOf(ad)} · {remaining}
      </span>
      {ad.clickThrough ? (
        <a
          data-part="ad-link"
          href={ad.clickThrough}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => clicked()}
        >
          {learnMore}
        </a>
      ) : null}
      {wait !== null ? (
        <Button data-part="ad-skip" disabled={wait > 0} onClick={() => skip()}>
          {wait > 0 ? `${skipIn} ${wait}` : skipAd}
        </Button>
      ) : null}
    </div>
  );
}
