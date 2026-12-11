// Fast, browser-free checks for the shared mix decision. Run with:
//   node --test ui-tests/mixplan.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  MIN_FADE_SECONDS,
  buildMixDecision,
  isAnalysisReady,
  octaveRatio,
  planMarkersFor,
  resolvePoint
} from "../src/mixplan.js";

function analysis(overrides = {}) {
  const duration = overrides.duration ?? 300;
  const timeline = { step: 1, t: [], vocalRisk: [] };
  for (let i = 0; i < duration; i += 1) {
    timeline.t.push(i);
    timeline.vocalRisk.push(0.1);
  }
  return {
    duration,
    cueIn: 0.5,
    cueOut: duration - 5,
    introEnd: 40,
    energy: 0.5,
    bpm: 120,
    bpmConfidence: 0.9,
    beatInterval: 0.5,
    firstBeat: 0,
    downbeat: 0,
    barInterval: 2,
    phraseAnchor: 0,
    phraseInterval: 8,
    beatsPerPhrase: 16,
    mixableIntro: 40,
    mixableOutro: 60,
    key: "C",
    keyConfidence: 0.8,
    candidates: {
      cueIn: [{ t: 0.5, score: 0.9, reasons: ["primo punto"] }],
      entryPoint: [{ t: 8, score: 0.9, reasons: ["frase pulita"] }],
      mixPoint: [{ t: duration - 30, score: 0.9, reasons: ["uscita tardi"] }],
      cueOut: [{ t: duration - 5, score: 0.9, reasons: ["fine"] }]
    },
    timeline,
    vocals: { available: false },
    sections: [],
    ...overrides
  };
}

const settings = {
  radioEdit: true,
  autoCrossfade: true,
  crossfadeCap: 24,
  beatmatch: true,
  tempoTolerance: 0.06,
  curve: "power"
};

test("automatic plan uses the top candidates and a positive phrase fade", () => {
  const plan = buildMixDecision({ analysis: analysis() }, { analysis: analysis() }, settings);
  assert.equal(plan.fromMixPoint, 270);
  assert.equal(plan.toEntryPoint, 8);
  assert.equal(plan.durationSeconds, 8);
  assert.equal(plan.manual, false);
  assert.ok(plan.durationSeconds > 0);
});

test("manual overrides win and are flagged", () => {
  const outgoing = { analysis: analysis({ mixPoint: 250 }) };
  const incoming = { analysis: analysis({ entryPoint: 16 }) };
  const plan = buildMixDecision(outgoing, incoming, settings);
  assert.equal(plan.fromMixPoint, 250);
  assert.equal(plan.toEntryPoint, 16);
  assert.equal(plan.manualMix, true);
  assert.equal(plan.manualEntry, true);
});

test("dragging the entry later and the mix earlier keeps both", () => {
  const outgoing = { analysis: analysis({ mixPoint: 200 }) };
  const incoming = { analysis: analysis({ entryPoint: 30 }) };
  const plan = buildMixDecision(outgoing, incoming, settings);
  assert.equal(plan.fromMixPoint, 200);
  assert.equal(plan.toEntryPoint, 30);
});

test("fade is shortened to the incoming intro window, never overflowing", () => {
  const incomingAnalysis = analysis({ entryPoint: 38, introEnd: 40 });
  const plan = buildMixDecision({ analysis: analysis() }, { analysis: incomingAnalysis }, settings);
  assert.ok(plan.durationSeconds <= 2 + 1e-9);
  assert.ok(plan.durationSeconds >= MIN_FADE_SECONDS);
  assert.ok(plan.toFadeEnd <= incomingAnalysis.introEnd + 1e-9);
});

test("fade is shortened to the outgoing cue-out window", () => {
  const outgoingAnalysis = analysis({ mixPoint: 280, cueOut: 285 });
  const plan = buildMixDecision({ analysis: outgoingAnalysis }, { analysis: analysis() }, settings);
  assert.ok(plan.fromFadeEnd <= outgoingAnalysis.cueOut + 1e-9);
  assert.ok(plan.durationSeconds > 0);
});

test("degenerate window still yields a positive fade", () => {
  const outgoingAnalysis = analysis({ mixPoint: 295, cueOut: 295, duration: 295 });
  const plan = buildMixDecision({ analysis: outgoingAnalysis }, { analysis: analysis() }, settings);
  assert.equal(plan.durationSeconds, MIN_FADE_SECONDS);
});

test("a window smaller than the minimum shortens the fade to the window", () => {
  const outgoingAnalysis = analysis({ mixPoint: 299.8, cueOut: 300, duration: 300 });
  const plan = buildMixDecision({ analysis: outgoingAnalysis }, { analysis: analysis() }, settings);
  assert.ok(plan.durationSeconds <= 0.2 + 1e-9);
  assert.ok(plan.durationSeconds > 0);
  assert.ok(plan.fromFadeEnd <= outgoingAnalysis.cueOut + 1e-9);
});

test("restoring automatic drops manual overrides", () => {
  const outgoingAnalysis = analysis();
  const incomingAnalysis = analysis();
  const withManual = buildMixDecision({ analysis: { ...outgoingAnalysis, mixPoint: 100 } }, { analysis: incomingAnalysis }, settings);
  assert.equal(withManual.manualMix, true);
  const restored = buildMixDecision({ analysis: outgoingAnalysis }, { analysis: incomingAnalysis }, settings);
  assert.equal(restored.manualMix, false);
  assert.equal(restored.fromMixPoint, 270);
});

test("mode and crossfade settings are reflected immediately", () => {
  const a = { analysis: analysis() };
  const b = { analysis: analysis() };
  const radio = buildMixDecision(a, b, { ...settings, radioEdit: true });
  const club = buildMixDecision(a, b, { ...settings, radioEdit: false });
  assert.notEqual(radio.durationSeconds, club.durationSeconds);
  const capped = buildMixDecision(a, b, { ...settings, crossfadeCap: 12 });
  assert.equal(capped.crossfadeCap, 12);
});

test("beatmatch rates are symmetric and reciprocal", () => {
  const a = { analysis: analysis({ bpm: 120 }) };
  const b = { analysis: analysis({ bpm: 126 }) };
  const plan = buildMixDecision(a, b, settings);
  assert.equal(plan.beatmatch, true);
  assert.ok(Math.abs(plan.fromRate * plan.toRate - 1) < 1e-9);
  assert.ok(Math.abs(plan.toRate - Math.sqrt(120 / 126)) < 1e-6);
});

test("far apart BPMs disable beatmatch", () => {
  const a = { analysis: analysis({ bpm: 120 }) };
  const b = { analysis: analysis({ bpm: 150 }) };
  const plan = buildMixDecision(a, b, settings);
  assert.equal(plan.beatmatch, false);
  assert.equal(plan.fromRate, 1);
  assert.equal(plan.toRate, 1);
});

test("octave-folded ratio handles double/half tempo", () => {
  assert.ok(Math.abs(octaveRatio(120, 60) - 1) < 1e-9);
  assert.ok(Math.abs(octaveRatio(60, 120) - 1) < 1e-9);
});

test("unanalyzed tracks are rejected by isAnalysisReady", () => {
  assert.equal(isAnalysisReady(null), false);
  assert.equal(isAnalysisReady({}), false);
  assert.equal(isAnalysisReady({ duration: 0, cueIn: 0 }), false);
  assert.equal(isAnalysisReady({ duration: 200, cueIn: 0 }), true);
});

test("markers follow the resolved automatic/manual point", () => {
  const automatic = planMarkersFor({ analysis: analysis() }, settings);
  assert.equal(automatic.mixPoint, 270);
  assert.equal(automatic.entryPoint, 8);
  const manual = planMarkersFor({ analysis: analysis({ entryPoint: 12 }) }, settings);
  assert.equal(manual.entryPoint, 12);
  assert.equal(manual.entryManual, true);
});

test("resolvePoint reports which source won", () => {
  const auto = resolvePoint(analysis(), "entryPoint", NaN);
  assert.equal(auto.manual, false);
  assert.equal(auto.t, 8);
  const manual = resolvePoint(analysis({ entryPoint: 20 }), "entryPoint", NaN);
  assert.equal(manual.manual, true);
  assert.equal(manual.t, 20);
});

test("buildMixDecision tolerates missing analyses", () => {
  assert.equal(buildMixDecision(null, null, settings), null);
  assert.equal(buildMixDecision({ analysis: analysis() }, null, settings), null);
});
