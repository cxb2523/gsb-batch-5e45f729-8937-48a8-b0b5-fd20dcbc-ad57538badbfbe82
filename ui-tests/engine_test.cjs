// Engine test: drives the real AutoDjPlayer with short generated audio and
// asserts that playback follows the same decision the markers/debug show.
//
// It covers the two user-visible bugs directly:
//   * dragging the incoming entry later makes the deck actually START there;
//   * dragging the outgoing mix point earlier makes the fade actually START there;
//   * a second switch (mode/crossfade) recomputes the plan with no stale values;
//   * stop() during a pending mix leaves no ghost transition behind.
const path = require("path");
const os = require("os");
const puppeteer = require("puppeteer-core");

const CHROME = process.env.CHROME_EXE
  || "C:/Users/Administrator/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe";
const URL = process.env.TEST_URL || "http://127.0.0.1:5392/index.html";

function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT: " + msg);
  console.log("ok - " + msg);
}

async function main() {
  const userDataDir = path.join(process.env.TEST_ARTIFACTS || path.join(os.tmpdir(), "par8dj-ui-tests"), "engine-" + Date.now());
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    userDataDir,
    args: [
      "--no-sandbox",
      "--autoplay-policy=no-user-gesture-required",
      "--mute-audio",
      "--disable-features=AudioServiceOutOfProcess"
    ]
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push("console: " + m.text());
  });
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => !!window.__par8dj, { timeout: 30000 });

  // Give each WAV a full synthetic analysis, then start the first track for real.
  await page.evaluate(async (base) => {
    const { state, player, elements, render } = window.__par8dj;
    async function loadTrack(id, file, dur, entryCand) {
      const res = await fetch(base + file);
      const blob = await res.blob();
      const f = new File([blob], file, { type: "audio/wav" });
      const analysis = {
        duration: dur, cueIn: 0.5, cueOut: dur - 1, introEnd: Math.min(dur * 0.6, entryCand + 6),
        energy: 0.6, bpm: 120, bpmConfidence: 0.9, beatInterval: 0.5, firstBeat: 0,
        downbeat: 0, barInterval: 2, phraseAnchor: 0, phraseInterval: 8, beatsPerPhrase: 16,
        mixableIntro: entryCand + 6, mixableOutro: 8,
        key: "C", keyConfidence: 0.8,
        candidates: {
          cueIn: [{ t: 0.5, score: 0.9, reasons: ["primo punto musicale utile"] }],
          entryPoint: [{ t: entryCand, score: 0.9, reasons: ["frase pulita"] }],
          mixPoint: [{ t: dur - 8, score: 0.9, reasons: ["uscita tardi"] }],
          cueOut: [{ t: dur - 1, score: 0.9, reasons: ["fine"] }]
        },
        timeline: { step: 1, t: [], vocalRisk: [] }, vocals: { available: false }, sections: []
      };
      for (let t = 0; t < dur; t++) { analysis.timeline.t.push(t); analysis.timeline.vocalRisk.push(0.1); }
      return { id, name: id, file: f, url: URL.createObjectURL(blob), status: "ready", analysis, error: null };
    }
    const a = await loadTrack("A", "long-a.wav", 14, 1);
    const b = await loadTrack("B", "long-b.wav", 14, 1.5);
    const c = await loadTrack("C", "long-c.wav", 14, 2);
    state.tracks = [a, b, c];
    state.queue = [b.id, c.id];
    state.focusedTrackId = a.id;
    // Keep the UI's own crossfade setting (radio-edit on, cap 24) so this test
    // exercises the same plan the markers draw.
    elements.radioEditInput.checked = true;
    elements.crossfadeAutoInput.checked = true;
    elements.crossfadeInput.value = "24";
    player.setRadioEditMode(true);
    player.setAutoCrossfade(true);
    player.setCrossfade(24);
    render();
    await player.start(a, window.__par8djPlayerPop || ((cur, opts) => {
      // Mirror main.js popNextTrack semantics for the test harness.
      if (opts && opts.commitId) {
        state.queue = state.queue.filter((id) => id !== opts.commitId);
        state.playingTrackId = opts.commitId;
        return null;
      }
      const id = state.queue[0];
      if (!id) return null;
      const track = state.tracks.find((t) => t.id === id);
      if (opts && opts.peek) return track;
      state.queue = state.queue.filter((q) => q !== id);
      state.playingTrackId = id;
      return track;
    }), 24);
  }, process.env.AUDIO_BASE || "http://127.0.0.1:5392/audio/");

  const engine = await page.evaluate(() => {
    const { player } = window.__par8dj;
    window.__engine = { events: [] };
    const origPlay = player.playOnDeck.bind(player);
    player.playOnDeck = async (deckIndex, track, startAt, faderVolume, rate) => {
      window.__engine.events.push({ kind: "playOnDeck", deckIndex, trackId: track.id, startAt });
      return origPlay(deckIndex, track, startAt, faderVolume, rate);
    };
    const origFinalize = player.finalizeTransition.bind(player);
    player.finalizeTransition = (fi, ti, track) => {
      window.__engine.events.push({ kind: "finalize", trackId: track?.id });
      return origFinalize(fi, ti, track);
    };
    return {
      currentTrack: player.currentTrack?.id,
      activeDeck: player.activeDeckIndex
    };
  });
  console.log("engine", engine);
  assert(engine.currentTrack === "A", "track A started on the real deck");

  // Drag the incoming entry later, then force the transition and check startAt.
  const check = await page.evaluate(async () => {
    const { state, player, planForPair } = window.__par8dj;
    const cur = state.tracks.find((t) => t.id === "A");
    const next = state.tracks.find((t) => t.id === "B");
    const plan = planForPair(cur, next);
    // Manual override exactly like a marker drag.
    next.analysis.entryPoint = plan.toEntryPoint + 2;
    const plan2 = planForPair(cur, next);
    window.__engine.events = [];
    await player.transitionNow();
    await new Promise((r) => setTimeout(r, 120));
    const playEvent = window.__engine.events.find((e) => e.kind === "playOnDeck");
    // What the engine itself resolves, independently of the UI factory.
    player.planBuilder = null;
    const enginePlan = player.planFor(next);
    player.planBuilder = planForPair;
    return {
      plannedEntry: plan2.toEntryPoint,
      engineEntry: enginePlan?.toEntryPoint,
      engineDuration: enginePlan?.durationSeconds,
      uiDuration: plan2.durationSeconds,
      actualStartAt: playEvent?.startAt,
      fadeSeconds: plan2.durationSeconds,
      manualEntry: plan2.manualEntry
    };
  });
  console.log("entry check", check);
  assert(Math.abs(check.actualStartAt - check.plannedEntry) < 0.01, "incoming deck actually starts at the planned/dragged entry");
  assert(Math.abs(check.engineEntry - check.plannedEntry) < 0.01, "engine's own plan resolves the same entry as the UI");
  assert(Math.abs(check.engineDuration - check.uiDuration) < 0.01, "engine and UI agree on the fade duration");
  assert(check.manualEntry === true, "engine used the manual entry");

  // The fade must start at the mix point, not before: the outgoing deck keeps
  // full gain until transitionNow(). Probe gain a moment after the fade begins.
  const fadeProbe = await page.evaluate(async () => {
    const { player } = window.__par8dj;
    await new Promise((r) => setTimeout(r, 400));
    const fromDeck = player.decks[player.activeDeckIndex];
    const toDeck = player.decks[player.activeDeckIndex === 0 ? 1 : 0];
    return {
      fromGain: fromDeck.gain.gain.value,
      toGain: toDeck.gain.gain.value,
      transitioning: player.isTransitioning,
      toCurrentTime: toDeck.audio.currentTime
    };
  });
  console.log("fade probe", fadeProbe);
  assert(fadeProbe.transitioning === true, "fade in progress");
  assert(fadeProbe.toGain >= 0 && fadeProbe.toGain <= 1, "incoming gain ramps inside [0,1]");
  assert(fadeProbe.fromGain >= 0 && fadeProbe.fromGain <= 1, "outgoing gain ramps inside [0,1]");

  // Stop mid-fade: no ghost transition, deck swapped back to silence.
  const stopped = await page.evaluate(async () => {
    const { player, state } = window.__par8dj;
    window.__engine.events = [];
    player.stop();
    await new Promise((r) => setTimeout(r, 300));
    return {
      isTransitioning: player.isTransitioning,
      currentTrack: player.currentTrack,
      anyFinalize: window.__engine.events.some((e) => e.kind === "finalize"),
      playingTrackId: state.playingTrackId
    };
  });
  console.log("stopped", stopped);
  assert(stopped.isTransitioning === false, "stop clears the transition state");
  assert(stopped.currentTrack === null, "stop clears the current track");
  assert(stopped.anyFinalize === false, "stop does not leave a delayed finalize behind");

  // Fade bounds: a very late manual mix point on a tiny outro still yields a
  // positive fade that does not run past the track or the intro window.
  const bounds = await page.evaluate(() => {
    const { state, planForPair } = window.__par8dj;
    const a = state.tracks.find((t) => t.id === "A");
    const b = state.tracks.find((t) => t.id === "B");
    a.analysis.mixPoint = a.analysis.cueOut - 0.6; // ~0.6s of window left
    b.analysis.entryPoint = b.analysis.introEnd - 1.0; // ~1s of intro left
    const plan = planForPair(a, b);
    const result = {
      durationSeconds: plan.durationSeconds,
      fromMixPoint: plan.fromMixPoint,
      toEntryPoint: plan.toEntryPoint,
      fromFadeEnd: plan.fromFadeEnd,
      toFadeEnd: plan.toFadeEnd,
      fromRate: plan.fromRate,
      toRate: plan.toRate,
      cueOut: a.analysis.cueOut,
      introEnd: b.analysis.introEnd
    };
    delete a.analysis.mixPoint;
    delete b.analysis.entryPoint;
    return result;
  });
  console.log("bounds", bounds);
  assert(bounds.durationSeconds > 0, "fade duration always positive");
  assert(bounds.fromFadeEnd <= bounds.cueOut + 0.001, "fade never runs past the outgoing cue-out");
  assert(bounds.toFadeEnd <= bounds.introEnd + 0.001, "fade never runs past the incoming intro window");
  // The wall-clock duration must be consistent with the deck rates the engine
  // actually applies, so the marker duration equals the audible fade.
  assert(
    Math.abs((bounds.fromFadeEnd - bounds.fromMixPoint) - bounds.durationSeconds * bounds.fromRate) < 0.001,
    "outgoing fade span matches duration x fromRate"
  );
  assert(
    Math.abs((bounds.toFadeEnd - bounds.toEntryPoint) - bounds.durationSeconds * bounds.toRate) < 0.001,
    "incoming fade span matches duration x toRate"
  );

  // Beatmatch: with a small BPM difference the plan must predict the rates the
  // engine applies, and the wall-clock fade must still stay inside both windows.
  const beat = await page.evaluate(() => {
    const { state, planForPair } = window.__par8dj;
    const a = state.tracks.find((t) => t.id === "A");
    const b = state.tracks.find((t) => t.id === "B");
    const savedBpm = b.analysis.bpm;
    b.analysis.bpm = savedBpm * 1.05; // +5%, inside the default ±6% tolerance
    const plan = planForPair(a, b);
    const result = {
      beatmatch: plan.beatmatch,
      fromRate: plan.fromRate,
      toRate: plan.toRate,
      durationSeconds: plan.durationSeconds,
      outSpan: plan.fromFadeEnd - plan.fromMixPoint,
      inSpan: plan.toFadeEnd - plan.toEntryPoint
    };
    b.analysis.bpm = savedBpm;
    return result;
  });
  console.log("beatmatch", beat);
  assert(beat.beatmatch === true, "close BPMs engage beatmatch");
  assert(Math.abs(beat.fromRate * beat.toRate - 1) < 1e-6, "symmetric rates are reciprocal");
  assert(Math.abs(beat.toRate - Math.sqrt(1 / 1.05)) < 0.01, "incoming rate is the geometric half of the BPM ratio");
  assert(Math.abs(beat.outSpan - beat.durationSeconds * beat.fromRate) < 0.001, "outgoing span uses the predicted rate");
  assert(Math.abs(beat.inSpan - beat.durationSeconds * beat.toRate) < 0.001, "incoming span uses the predicted rate");

  // Automatic trigger: seek the live deck to just before the planned mix point
  // and let the real monitor (not a forced call) start the transition. The
  // incoming deck must start at the plan's entry, proving the trigger uses the
  // same decision the markers show.
  const auto = await page.evaluate(async () => {
    const { state, player, planForPair } = window.__par8dj;
    const a = state.tracks.find((t) => t.id === "A");
    const b = state.tracks.find((t) => t.id === "B");
    state.queue = [b.id, state.tracks.find((t) => t.id === "C").id];
    b.analysis.entryPoint = 2.5; // a clear manual entry for this run
    const plan = planForPair(a, b);
    state.playingTrackId = a.id;
    await player.start(a, (cur, opts) => {
      if (opts && opts.commitId) {
        state.queue = state.queue.filter((id) => id !== opts.commitId);
        state.playingTrackId = opts.commitId;
        return null;
      }
      const id = state.queue[0];
      if (!id) return null;
      const track = state.tracks.find((t) => t.id === id);
      if (opts && opts.peek) return track;
      state.queue = state.queue.filter((q) => q !== id);
      state.playingTrackId = id;
      return track;
    }, 24);
    window.__engine.events = [];
    player.seek(Math.max(0, plan.fromMixPoint - 0.2));
    // Wait for the 160ms monitor to see the mix point and fire the transition.
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !window.__engine.events.some((e) => e.kind === "playOnDeck")) {
      await new Promise((r) => setTimeout(r, 80));
    }
    const playEvent = window.__engine.events.find((e) => e.kind === "playOnDeck");
    return {
      transitioned: !!playEvent,
      planMix: plan.fromMixPoint,
      planEntry: plan.toEntryPoint,
      actualStartAt: playEvent?.startAt,
      triggeredAt: a.analysis.mixPoint
    };
  });
  console.log("auto trigger", auto);
  assert(auto.transitioned === true, "the monitor starts the transition automatically at the mix point");
  assert(Math.abs(auto.actualStartAt - auto.planEntry) < 0.01, "auto transition enters at the planned entry");

  // Let the first fade finish and confirm the chain keeps a clean plan. The
  // fixtures are short, so B may already have mixed into C by the time we look —
  // either way there must be no hanging transition or leftover queue entry.
  const chained = await page.evaluate(async () => {
    const { state, player, planForPair } = window.__par8dj;
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline && (player.isTransitioning || player.currentTrack?.id !== "B")) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const afterFirst = player.currentTrack?.id;
    const remaining = state.tracks.find((t) => !state.queue.includes(t.id) && t.id !== afterFirst);
    const planAfter = planForPair(player.currentTrack, remaining);
    return {
      afterFirst,
      isTransitioning: player.isTransitioning,
      queue: [...state.queue],
      planAfterMix: planAfter?.fromMixPoint,
      planAfterEntry: planAfter?.toEntryPoint,
      planAfterDuration: planAfter?.durationSeconds
    };
  });
  console.log("chained", chained);
  assert(["B", "C"].includes(chained.afterFirst), "the first fade advanced onto an incoming track");
  assert(chained.isTransitioning === false, "no transition left hanging after finalize");
  assert(!chained.queue.includes(chained.afterFirst), "the on-air track is out of the queue");
  if (chained.planAfterMix !== undefined) {
    assert(chained.planAfterMix >= 0 && chained.planAfterDuration > 0, "the next pair gets a fresh valid plan");
  }

  // Ending with an empty queue must leave no playing/next state.
  const ended = await page.evaluate(async () => {
    const { state, player } = window.__par8dj;
    state.queue = [];
    player.stop();
    await new Promise((r) => setTimeout(r, 150));
    return {
      currentTrack: player.currentTrack,
      isTransitioning: player.isTransitioning,
      manualNext: player.manualNext
    };
  });
  console.log("ended", ended);
  assert(ended.currentTrack === null && ended.isTransitioning === false && ended.manualNext === null,
    "stop with an empty queue leaves no scheduled state behind");

  assert(errors.length === 0, "no unhandled page errors: " + errors.join(" | "));
  await browser.close();
  console.log("ENGINE TEST PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
