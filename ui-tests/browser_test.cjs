const path = require("path");
const os = require("os");
const puppeteer = require("puppeteer-core");

const CHROME = process.env.CHROME_EXE
  || "C:/Users/Administrator/AppData/Local/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe";
const URL = process.env.TEST_URL || "http://127.0.0.1:5199/index.html";

function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT: " + msg);
  console.log("ok - " + msg);
}

async function main() {
  // Profiles go to the OS temp dir, never into the repo (kept out of git).
  const outDir = process.env.TEST_ARTIFACTS || path.join(os.tmpdir(), "par8dj-ui-tests");
  const userDataDir = path.join(outDir, "chrome-profile-" + Date.now());
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    userDataDir,
    args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required", "--mute-audio"]
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push("console: " + m.text());
  });
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => !!window.__par8dj, { timeout: 30000 });

  // Inject two synthetic analyzed tracks and one still analyzing.
  await page.evaluate(() => {
    const { state, refreshMixDebugPanel } = window.__par8dj;
    function analysis(dur, seed) {
      const tl = {
        step: 1, t: [], vocalRisk: [], rms: [], onset: [], beatStrength: [],
        low: [], mid: [], high: [], brightness: [], tension: []
      };
      for (let t = 0; t < dur; t++) {
        tl.t.push(t); tl.vocalRisk.push(0.1); tl.rms.push(0.4); tl.onset.push(0.2);
        tl.beatStrength.push(0.5); tl.low.push(0.4); tl.mid.push(0.4); tl.high.push(0.3);
        tl.brightness.push(0.4); tl.tension.push(0.3);
      }
      return {
        duration: dur, cueIn: 0.5, cueOut: dur - 2, introEnd: 30 + seed, energy: 0.6,
        bpm: 120, bpmConfidence: 0.9, beatInterval: 0.5, firstBeat: 0,
        downbeat: 0, barInterval: 2, phraseAnchor: 0, phraseInterval: 8, beatsPerPhrase: 16,
        mixableIntro: 30, mixableOutro: 50, key: "C", keyConfidence: 0.8,
        candidates: {
          cueIn: [{ t: 0.5, score: 0.9, reasons: ["primo punto musicale utile"] }],
          entryPoint: [{ t: 8 + seed * 2, score: 0.9, reasons: ["frase pulita"] }],
          mixPoint: [{ t: dur - 30 - seed * 2, score: 0.9, reasons: ["uscita tardi"] }],
          cueOut: [{ t: dur - 2, score: 0.9, reasons: ["fine"] }]
        },
        timeline: tl, vocals: { available: false }, sections: []
      };
    }
    const mk = (id, dur, seed, status) => ({
      id, name: id, url: "", file: null, status,
      analysis: status === "ready" ? analysis(dur, seed) : null,
      error: null
    });
    state.tracks = [
      mk("t1", 200, 0, "ready"),
      mk("t2", 210, 1, "ready"),
      mk("t3", 220, 2, "ready"),
      mk("t4", 230, 0, "analyzing")
    ];
    state.queue = ["t1", "t2", "t3", "t4"];
    state.playingTrackId = "t1";
    state.focusedTrackId = "t1";
    window.__par8dj.render();
  });
  await new Promise((r) => setTimeout(r, 350));

  const snap = () =>
    page.evaluate(() => {
      const { state, planForPair, selectNextTrackId, elements } = window.__par8dj;
      const cur = state.tracks.find((t) => t.id === state.playingTrackId);
      const nextId = selectNextTrackId(cur);
      const next = state.tracks.find((t) => t.id === nextId);
      const plan = planForPair(cur, next);
      const pctToSec = (node, dur) => {
        if (!node) return null;
        const left = parseFloat(node.style.left);
        if (Number.isNaN(left)) return null;
        return (left / 100) * dur;
      };
      return {
        nextId,
        plan,
        markerEntryB: pctToSec(document.querySelector("#markInB"), next?.analysis?.duration ?? 1),
        markerMixB: pctToSec(document.querySelector("#markMixB"), next?.analysis?.duration ?? 1),
        markerMixA: pctToSec(document.querySelector("#markMixA"), cur?.analysis?.duration ?? 1),
        trackB: document.querySelector("#trackB")?.textContent,
        debugText: elements.mixDebug?.textContent ?? "",
        debugHidden: elements.mixDebugPanel?.hidden,
        playlistHasAnalyzingHighlight: document.querySelectorAll(".track.next-up").length
      };
    });

  let s = await snap();
  console.log("plan", JSON.stringify(s.plan).slice(0, 320)); 
  assert(s.nextId && s.nextId !== "t4", "unanalyzed track t4 is never selected");
  assert(Math.abs(s.markerEntryB - s.plan.toEntryPoint) < 0.6, "Deck B entry marker equals plan entry");
  assert(Math.abs(s.markerMixA - s.plan.fromMixPoint) < 0.6, "Deck A mix marker equals plan mix");

  const dragMarker = async (sel, toFraction) => {
    await page.evaluate((selector) => {
      document.querySelector(selector)?.scrollIntoView({ block: "center" });
    }, sel);
    await new Promise((r) => setTimeout(r, 80));
    const box = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      const r = el.parentElement.getBoundingClientRect();
      const left = parseFloat(el.style.left);
      return {
        x: r.left,
        y: r.top,
        w: r.width,
        h: r.height,
        mx: r.left + r.width * (Number.isNaN(left) ? 0 : left / 100)
      };
    }, sel);
    const y = box.y + box.h / 2;
    await page.mouse.move(box.mx, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.w * toFraction, y, { steps: 12 });
    await page.mouse.up();
    await new Promise((r) => setTimeout(r, 120));
  };

  // Drag the incoming entry later.
  await dragMarker("#markInB", 0.5);
  s = await snap();
  const nextAnalysis = await page.evaluate(() => {
    const { state, selectNextTrackId } = window.__par8dj;
    const cur = state.tracks.find((t) => t.id === state.playingTrackId);
    return state.tracks.find((t) => t.id === selectNextTrackId(cur)).analysis;
  });
  assert(Number.isFinite(nextAnalysis.entryPoint), "entry override written by drag");
  assert(s.plan.manualEntry === true, "plan flags manual entry");
  assert(Math.abs(s.plan.toEntryPoint - nextAnalysis.entryPoint) < 0.01, "plan uses the dragged entry");
  assert(Math.abs(s.markerEntryB - s.plan.toEntryPoint) < 0.6, "after drag: Deck B marker still equals plan entry");

  // Drag the outgoing mix point earlier.
  await dragMarker("#markMixA", 0.6);
  s = await snap();
  const curAnalysis = await page.evaluate(() => {
    const { state } = window.__par8dj;
    return state.tracks.find((t) => t.id === state.playingTrackId).analysis;
  });
  assert(s.plan.manualMix === true, "plan flags manual mix");
  assert(Math.abs(s.plan.fromMixPoint - curAnalysis.mixPoint) < 0.01, "plan uses the dragged mix point");
  assert(Math.abs(s.markerMixA - s.plan.fromMixPoint) < 0.6, "Deck A marker equals plan mix after drag");
  assert(s.plan.durationSeconds > 0 && s.plan.durationSeconds <= 180, "duration positive and bounded after drags");

  // Fade window guard: shrink the incoming intro so the natural fade no longer fits.
  const guarded = await page.evaluate(() => {
    const { state, planForPair } = window.__par8dj;
    const cur = state.tracks.find((t) => t.id === state.playingTrackId);
    const next = state.tracks.find((t) => t.id === state.tracks[1].id);
    const before = planForPair(cur, next);
    const saved = next.analysis.introEnd;
    // Shrink the incoming intro so a one-phrase fade no longer fits.
    next.analysis.introEnd = before.toEntryPoint + 1.2;
    const after = planForPair(cur, next);
    next.analysis.introEnd = saved;
    return {
      before: before.durationSeconds,
      after: after.durationSeconds,
      window: next.analysis.introEnd === undefined ? 0 : 1.2
    };
  });
  console.log("fade shrink", guarded);
  assert(guarded.after <= guarded.window + 0.01, "fade shortened to the incoming intro window instead of overflowing");
  assert(guarded.after >= 0.5, "shortened fade stays positive");

  // Mode switch recomputes the plan and the debug panel immediately.
  const radioOn = s.plan.durationSeconds;
  await page.click("#radioEditInput");
  await new Promise((r) => setTimeout(r, 150));
  s = await snap();
  assert(s.plan.durationSeconds > 0, "plan valid after radio-edit switch");
  assert(s.debugText.includes("Decisione in uso"), "debug panel refreshed after mode switch");
  console.log("radio-off duration", s.plan.durationSeconds, "radio-on duration", radioOn);
  await page.click("#radioEditInput");
  await new Promise((r) => setTimeout(r, 150));

  // Crossfade cap change must reach the plan/debug.
  await page.evaluate(() => {
    const el = document.querySelector("#crossfadeInput");
    el.value = "12";
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 150));
  s = await snap();
  assert(s.plan.crossfadeCap === 12, "debug/plan picks up the new crossfade cap");
  assert(s.debugText.includes("cap 0:12"), "debug text shows the new cap");

  // Restore automatic on both markers.
  await page.evaluate(() => {
    document.querySelector("#markInB").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    document.querySelector("#markMixA").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 180));
  s = await snap();
  console.log("manual flags after restore", s.plan.manualEntry, s.plan.manualMix);
  assert(s.plan.manualEntry === false && s.plan.manualMix === false, "double-click restores automatic for both");
  const restored = await page.evaluate(() => {
    const { state, selectNextTrackId } = window.__par8dj;
    const cur = state.tracks.find((t) => t.id === state.playingTrackId);
    const next = state.tracks.find((t) => t.id === selectNextTrackId(cur));
    return {
      entryField: next.analysis.entryPoint,
      mixField: cur.analysis.mixPoint,
      autoEntry: next.analysis.candidates.entryPoint[0].t,
      autoMix: cur.analysis.candidates.mixPoint[0].t
    };
  });
  console.log("restored", restored);
  assert(restored.entryField === undefined, "entry override removed from the analysis");
  assert(restored.mixField === undefined, "mix override removed from the analysis");
  assert(Math.abs(s.plan.toEntryPoint - restored.autoEntry) < 0.01, "markers/plan back to automatic entry");
  assert(Math.abs(s.plan.fromMixPoint - restored.autoMix) < 0.01, "playback plan back to automatic mix");

  // Stress: rapid toggles + drags + renders.
  const started = Date.now();
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => {
      const r = document.querySelector("#radioEditInput");
      r.checked = !r.checked;
      r.dispatchEvent(new Event("change", { bubbles: true }));
      const sm = document.querySelector("#smartModeInput");
      sm.checked = !sm.checked;
      sm.dispatchEvent(new Event("change", { bubbles: true }));
      window.__par8dj.refreshMixDebugPanel();
    });
    await dragMarker("#markMixA", 0.5 + (i % 3) * 0.1);
    await dragMarker("#markInB", 0.05 + (i % 4) * 0.15);
  }
  s = await snap();
  assert(s.plan && s.plan.durationSeconds >= 0.5, "duration stays positive after stress");
  console.log("stress elapsed ms", Date.now() - started);

  // Queue emptied: no next track, debug panel hidden, no crash.
  await page.evaluate(() => {
    const { state, refreshMixDebugPanel } = window.__par8dj;
    state.queue = [];
    refreshMixDebugPanel();
  });
  await new Promise((r) => setTimeout(r, 120));
  s = await snap();
  assert(s.nextId === null || s.nextId === undefined, "no next track when queue is empty");
  assert(s.debugHidden === true, "debug panel hidden when there is no next track");

  // A track mid-analysis can still be the explicit first start, but is never
  // chosen as the planned next. A pending (not analyzing) one can be next.
  const selection = await page.evaluate(() => {
    const { state } = window.__par8dj;
    const current = state.tracks.find((t) => t.id === "t1");
    state.tracks = [
      current,
      { id: "t2", name: "t2", analysis: null, status: "analyzing", error: null },
      { ...state.tracks.find((t) => t.id === "t3"), status: "ready" }
    ];
    state.queue = ["t2", "t3"];
    state.playingTrackId = "t1";
    const nextForMix = window.__par8dj.selectNextTrackId(current);
    // Simulate the empty-queue fallback path used by Start: only the analyzing
    // track is available, so forStart must still allow it.
    state.tracks = [current, { id: "t2", name: "t2", analysis: null, status: "analyzing", error: null }];
    state.queue = [];
    const firstStart = window.__par8dj.selectNextTrackId(null, { allowUnanalyzed: true, forStart: true });
    return { nextForMix, firstStart };
  });
  console.log("selection", selection);
  assert(selection.nextForMix === "t3", "mid-analysis track is skipped for the next-track selection");
  assert(selection.firstStart === "t2", "start path still allows an unanalyzed first track");

  assert(errors.length === 0, "no unhandled page errors: " + errors.join(" | "));
  await browser.close();
  console.log("BROWSER TEST PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
