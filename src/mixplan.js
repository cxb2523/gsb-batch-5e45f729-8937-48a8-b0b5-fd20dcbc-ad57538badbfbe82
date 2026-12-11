// Single source of truth for the automatic/manual mix decision.
//
// The UI markers (Deck A mix point, Deck B entry point), the debug panel and the
// audio engine all consume the object produced by `buildMixDecision`, so what is
// shown is exactly what plays. Manual overrides are the same analysis fields the
// markers write (`analysis.mixPoint`, `analysis.entryPoint`); the automatic
// result is the backend's best candidate, so clearing an override restores the
// automatic choice for both the marker and playback.
//
// Hard rules encoded here:
//   * the fade starts at `fromMixPoint` and the incoming track starts at
//     `toEntryPoint` (manual overrides included);
//   * the fade never runs past the outgoing track's usable end nor past the
//     incoming track's intro window: the duration is shortened instead;
//   * the duration is always a finite, positive number.

export const MIN_FADE_SECONDS = 0.5;
export const MAX_FADE_SECONDS = 180;
export const DEFAULT_CROSSFADE_SECONDS = 24;

const KEY_TO_CAMELOT = {
  "C":   { n: 8,  w: "B" }, "Am":  { n: 8,  w: "A" },
  "G":   { n: 9,  w: "B" }, "Em":  { n: 9,  w: "A" },
  "D":   { n: 10, w: "B" }, "Bm":  { n: 10, w: "A" },
  "A":   { n: 11, w: "B" }, "F#m": { n: 11, w: "A" }, "Gbm": { n: 11, w: "A" },
  "E":   { n: 12, w: "B" }, "C#m": { n: 12, w: "A" }, "Dbm": { n: 12, w: "A" },
  "B":   { n: 1,  w: "B" }, "G#m": { n: 1,  w: "A" }, "Abm": { n: 1,  w: "A" },
  "F#":  { n: 2,  w: "B" }, "Gb":  { n: 2,  w: "B" }, "D#m": { n: 2,  w: "A" }, "Ebm": { n: 2,  w: "A" },
  "Db":  { n: 3,  w: "B" }, "C#":  { n: 3,  w: "B" }, "A#m": { n: 3,  w: "A" }, "Bbm": { n: 3,  w: "A" },
  "Ab":  { n: 4,  w: "B" }, "G#":  { n: 4,  w: "B" }, "Fm":  { n: 4,  w: "A" },
  "Eb":  { n: 5,  w: "B" }, "D#":  { n: 5,  w: "B" }, "Cm":  { n: 5,  w: "A" },
  "Bb":  { n: 6,  w: "B" }, "A#":  { n: 6,  w: "B" }, "Gm":  { n: 6,  w: "A" },
  "F":   { n: 7,  w: "B" }, "Dm":  { n: 7,  w: "A" }
};

export function toCamelot(key) {
  const c = KEY_TO_CAMELOT[key];
  return c ? `${c.n}${c.w}` : null;
}

export function keyCompatibility(keyA, keyB) {
  if (!keyA || !keyB) return 0.5;
  const a = KEY_TO_CAMELOT[keyA];
  const b = KEY_TO_CAMELOT[keyB];
  if (!a || !b) return 0.5;
  if (a.n === b.n && a.w === b.w) return 1.0;
  if (a.n === b.n) return 0.8;
  const diff = Math.min(Math.abs(a.n - b.n), 12 - Math.abs(a.n - b.n));
  if (diff === 1 && a.w === b.w) return 0.85;
  if (diff === 1) return 0.6;
  return 0.1;
}

export function bpmCompatibility(bpmA, bpmB) {
  if (!bpmA || !bpmB) return 0.35;
  const diff = Math.min(
    Math.abs(bpmA - bpmB),
    Math.abs(bpmA - bpmB * 2),
    Math.abs(bpmA * 2 - bpmB)
  );
  return 1 - Math.min(1, diff / 14);
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function beatOf(analysis, fallback = 0.5) {
  const beat = analysis?.beatInterval ?? (analysis?.bpm ? 60 / analysis.bpm : null);
  return Number.isFinite(beat) && beat > 0.05 ? beat : fallback;
}

function cleanPositive(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

// --- Manual overrides vs automatic picks -----------------------------------
//
// The markers write the single back-compat fields. An override counts only when
// it is a finite number; deleting the field (double-click on Deck B) restores
// the automatic candidate. The tolerance keeps a freshly auto-populated field
// from being mistaken for a manual edit.

export function manualPoint(analysis, kind) {
  const value = analysis?.[kind];
  return Number.isFinite(value) ? value : null;
}

export function automaticCandidate(analysis, kind) {
  const list = analysis?.candidates?.[kind];
  if (Array.isArray(list) && list.length && Number.isFinite(list[0]?.t)) {
    return { t: list[0].t, reasons: Array.isArray(list[0].reasons) ? list[0].reasons : [] };
  }
  return null;
}

// The point used for a decision: manual override first, then the automatic
// candidate, then the supplied fallback. `manual` reports which one won so the
// UI can explain it.
export function resolvePoint(analysis, kind, fallback = NaN) {
  const manual = manualPoint(analysis, kind);
  if (manual !== null) {
    const auto = automaticCandidate(analysis, kind);
    const isManual =
      !auto || Math.abs(auto.t - manual) > 0.05 || !Array.isArray(analysis?.candidates?.[kind]);
    return {
      t: manual,
      manual: isManual,
      reasons: isManual
        ? ["punto impostato manualmente"]
        : (auto?.reasons ?? []).slice(0, 3)
    };
  }
  const auto = automaticCandidate(analysis, kind);
  if (auto) return { t: auto.t, manual: false, reasons: auto.reasons.slice(0, 3) };
  if (Number.isFinite(fallback)) return { t: fallback, manual: false, reasons: [] };
  return null;
}

// --- Beat snapping and automatic fallbacks --------------------------------

export function snapToBeat(seconds, analysis) {
  const interval = analysis?.beatInterval;
  if (!Number.isFinite(interval) || interval <= 0) return seconds;
  const first = analysis.firstBeat ?? 0;
  return first + Math.round((seconds - first) / interval) * interval;
}

// Automatic mix point mirrored by the marker when the analysis has no candidate
// (or when radio-edit is off): late in the track, leaving room for the fade.
// `settings` (crossfade cap / auto crossfade) shapes the fade it leaves room for.
export function autoMixPointFor(analysis, duration, settings = {}) {
  if (!analysis) return NaN;
  const fade = estimateFadeSeconds(analysis, settings);
  const cueIn = finiteOr(analysis.cueIn, 0);
  const cueOut = finiteOr(analysis.cueOut, duration);
  const conservativeCueOut = duration
    ? Math.min(duration, Math.max(cueOut, cueIn + (duration - cueIn) * 0.78))
    : cueOut;
  return Math.max(cueIn, conservativeCueOut - fade);
}

// Automatic entry point mirrored by the marker: the first phrase boundary at or
// after the cue-in, snapped to the grid.
export function autoEntryPointFor(analysis) {
  if (!analysis) return 0;
  const cue = finiteOr(analysis.cueIn, 0);
  const anchor = analysis.phraseAnchor ?? analysis.downbeat ?? analysis.firstBeat;
  const interval = analysis.phraseInterval ?? analysis.barInterval ?? analysis.beatInterval;
  if (!Number.isFinite(anchor) || !Number.isFinite(interval) || interval <= 0) return cue;
  const k = Math.max(0, Math.round((cue - anchor) / interval));
  let entry = anchor + k * interval;
  if (entry < cue) entry += interval;
  if (entry - cue > interval) entry -= interval;
  return Math.max(0, entry);
}

// Fade length for the club (non radio-edit) mode, clamped to the outgoing
// track's mixable outro. Mirrors the old estimateFade in main.js.
export function estimateFadeSeconds(analysis, options = {}) {
  const capRaw = Number(options.crossfadeCap);
  const cap = Math.max(4, Number.isFinite(capRaw) && capRaw > 0 ? capRaw : DEFAULT_CROSSFADE_SECONDS);
  let fade = cap;
  if (options.autoCrossfade !== false && analysis?.bpm) {
    const beatSec = 60 / analysis.bpm;
    const energy = analysis.energy ?? 0.5;
    const beats = energy > 0.66 ? 16 : energy > 0.4 ? 32 : 48;
    fade = Math.min(Math.max(beats * beatSec, 8), Math.max(8, cap));
  }
  const outro = cleanPositive(analysis?.mixableOutro);
  if (outro) fade = Math.min(fade, outro);
  return clamp(fade, MIN_FADE_SECONDS, MAX_FADE_SECONDS);
}

// --- The decision ---------------------------------------------------------

function sectionsOf(analysis) {
  return Array.isArray(analysis?.sections) ? analysis.sections : [];
}

function sectionWeight(type) {
  if (type === "intro" || type === "outro") return 1;
  if (type === "break") return 0.85;
  if (type === "build") return 0.65;
  if (type === "body") return 0.5;
  if (type === "drop") return 0.2;
  return 0.4;
}

function clamp01(value) {
  return clamp(value, 0, 1);
}

// Legacy section-based radio points, used only when an analysis has no
// backend candidates (older saved analyses).
function legacyRadioEntry(analysis) {
  const cue = finiteOr(analysis?.cueIn, 0);
  const beat = finiteOr(analysis?.beatInterval, 0);
  const candidates = [];
  for (const section of sectionsOf(analysis)) {
    if (!section || section.end <= cue) continue;
    const boundary = snapToBeat(Math.max(cue, section.start ?? cue), analysis);
    const vocalPenalty = analysis.vocals?.available
      ? clamp01(((analysis.vocals.vocalDensityIntro ?? 0) + (analysis.vocals.vocalIntro ?? 0)) / 2)
      : 0.35;
    const distancePenalty = Math.max(0, boundary - cue) / Math.max(1, beat || 8);
    candidates.push({ boundary, score: sectionWeight(section.type) * 2 - vocalPenalty - distancePenalty * 0.4 });
  }
  if (!candidates.length) return autoEntryPointFor(analysis);
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].boundary;
}

function legacyRadioMix(analysis, duration) {
  const cueIn = finiteOr(analysis?.cueIn, 0);
  const cueOut = finiteOr(analysis?.cueOut, duration);
  const beat = finiteOr(analysis?.beatInterval, 0);
  const candidates = [];
  for (const section of sectionsOf(analysis)) {
    if (!section || section.start < cueIn || section.end > cueOut) continue;
    const boundary = snapToBeat(section.end ?? cueOut, analysis);
    const vocalSafe = analysis.vocals?.available
      ? 1 - clamp01((analysis.vocals.vocalDensityOutro ?? 0) * 0.9)
      : 0.5;
    const distancePenalty = Math.max(0, cueOut - boundary) / Math.max(1, beat || 8);
    candidates.push({ boundary, score: sectionWeight(section.type) * 2 + vocalSafe - distancePenalty * 0.4 });
  }
  if (!candidates.length) return autoMixPointFor(analysis, duration);
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].boundary;
}

function vocalRiskAt(analysis, seconds) {
  const tl = analysis?.timeline;
  if (!tl?.vocalRisk?.length || !Number.isFinite(seconds)) return 0;
  const step = tl.step || 1;
  const i = Math.max(0, Math.min(tl.vocalRisk.length - 1, Math.round(seconds / step)));
  return tl.vocalRisk[i] ?? 0;
}

// Ratio between the two tempos, octave-folded into [0.71, 1.41] so a 2×/½×
// relation counts as matching. Null when either BPM is missing.
export function octaveRatio(bpmA, bpmB) {
  if (!bpmA || !bpmB || bpmA <= 0 || bpmB <= 0) return null;
  let ratio = bpmA / bpmB;
  while (ratio > 1.41) ratio /= 2;
  while (ratio < 0.71) ratio *= 2;
  return ratio;
}

function automaticMixPick(analysis, duration, radioEdit, settings = {}) {
  if (!analysis) return null;
  const fallback = radioEdit
    ? legacyRadioMix(analysis, duration)
    : autoMixPointFor(analysis, duration, settings);
  return resolvePoint(analysis, "mixPoint", fallback);
}

function automaticEntryPick(analysis, radioEdit) {
  if (!analysis) return null;
  const fallback = radioEdit ? legacyRadioEntry(analysis) : autoEntryPointFor(analysis);
  return resolvePoint(analysis, "entryPoint", fallback);
}

// Where the fade must end: the outgoing track's usable end. Never earlier than
// the mix point itself (a degenerate window collapses to the minimum fade).
function outgoingEnd(analysis, fromMixPoint) {
  const raw = analysis?.cueOut;
  if (Number.isFinite(raw) && raw > fromMixPoint) return raw;
  const duration = cleanPositive(analysis?.duration);
  if (duration && duration > fromMixPoint) return duration;
  return fromMixPoint;
}

// The incoming track's intro must absorb the whole fade: entry -> introEnd.
function incomingWindowEnd(analysis, toEntryPoint) {
  const introEnd = analysis?.introEnd;
  if (Number.isFinite(introEnd) && introEnd > toEntryPoint) return introEnd;
  return null;
}

function sanitizeDuration(seconds, window = Infinity) {
  // Always positive. Prefer at least MIN_FADE_SECONDS, but when the real mix
  // window is smaller than that, shrink to the window instead of overflowing it
  // (a genuinely zero window keeps the minimum: nothing can fit there anyway).
  const lower = Number.isFinite(window) && window > 0
    ? Math.min(MIN_FADE_SECONDS, Math.max(0.05, window))
    : MIN_FADE_SECONDS;
  if (!Number.isFinite(seconds)) return lower;
  return clamp(seconds, lower, MAX_FADE_SECONDS);
}

/**
 * Build the shared mix decision for an outgoing/incoming pair.
 *
 * @param {object|null} current   outgoing track (needs `.analysis`)
 * @param {object|null} incoming  incoming track (needs `.analysis`)
 * @param {object} settings       { radioEdit, autoCrossfade, crossfadeCap,
 *                                  beatmatch, tempoTolerance, curve }
 * @returns {object|null} the decision consumed by the player, markers and debug
 */
export function buildMixDecision(current, incoming, settings = {}) {
  const a = current?.analysis;
  const b = incoming?.analysis;
  if (!a || !b) return null;

  const radioEdit = settings.radioEdit !== false;
  const crossfadeCap = Number(settings.crossfadeCap);

  const fromPick = automaticMixPick(a, a.duration ?? 0, radioEdit, settings);
  const toPick = automaticEntryPick(b, radioEdit);
  if (!fromPick || !toPick) return null;

  const fromMixPoint = fromPick.t;
  const toEntryPoint = toPick.t;
  const reasons = [];

  // Base duration: radio edit is one clean phrase; club mode follows energy and
  // the user's crossfade cap, like the old autoFade.
  const beatA = beatOf(a);
  const beatB = beatOf(b);
  const energy = ((a.energy ?? 0.5) + (b.energy ?? 0.5)) / 2;
  let durationBeats;
  if (radioEdit) {
    durationBeats = 16;
    reasons.push("radio edit: transizione di una frase, precisa ma musicale");
  } else {
    durationBeats = energy > 0.66 ? 16 : energy > 0.4 ? 32 : 48;
    reasons.push(`durata ${durationBeats} beat in base all'energia`);
  }

  // Vocal-clash risk at the two mix zones (always-on timeline VAD).
  const fromVocal = vocalRiskAt(a, fromMixPoint);
  const toVocal = vocalRiskAt(b, toEntryPoint);
  const bothVocal = fromVocal > 0.45 && toVocal > 0.45;

  let curve = settings.curve === "smooth" || settings.curve === "cut" ? settings.curve : "power";
  if (bothVocal) {
    durationBeats = Math.max(8, Math.min(durationBeats, 16));
    curve = "power";
    reasons.push("voce su entrambi i brani: power breve con mid-duck (niente taglio)");
  } else if (durationBeats >= 24 && keyCompatibility(a.key, b.key) > 0.6) {
    curve = "smooth";
    reasons.push("smooth: mix armonico lungo");
  } else {
    reasons.push("power: curva di default equal-power");
  }
  if (fromVocal < 0.35) reasons.push("uscita su zona poco vocale");

  // Beatmatch: the two decks meet at the geometric-mean tempo, so the outgoing
  // deck runs at `fromRate` and the incoming at `toRate` during the fade. The
  // gate is the same one the engine used to apply (close enough BPMs AND inside
  // the user's tempo tolerance), so the decision is made once here.
  const tolerance = Number.isFinite(Number(settings.tempoTolerance))
    ? Math.max(0.005, Number(settings.tempoTolerance))
    : 0.06;
  const ratioRaw = octaveRatio(a.bpm, b.bpm);
  const bpmClose = bpmCompatibility(a.bpm, b.bpm) > 0.4;
  const insideTolerance = ratioRaw !== null && Math.abs(ratioRaw - 1) <= tolerance;
  const beatmatch = !!settings.beatmatch && bpmClose && insideTolerance;
  const ratio = beatmatch && ratioRaw ? ratioRaw : 1;
  const fromRate = beatmatch ? 1 / Math.sqrt(ratio) : 1;
  const toRate = beatmatch ? Math.sqrt(ratio) : 1;

  // Duration is shortened so the fade fits BOTH windows. Track which limit bit.
  const outEnd = outgoingEnd(a, fromMixPoint);
  const inEnd = incomingWindowEnd(b, toEntryPoint);
  const outWindow = Math.max(0, outEnd - fromMixPoint) / Math.max(0.01, fromRate);
  const inWindow = inEnd !== null
    ? Math.max(0, inEnd - toEntryPoint) / Math.max(0.01, toRate)
    : Infinity;

  let durationSeconds = Math.max(MIN_FADE_SECONDS, durationBeats * beatA);

  // Align the natural duration to the phrase length of the incoming track so the
  // entry phrase stays coherent when the duration has to shrink.
  const shrunkByOut = outWindow < durationSeconds;
  if (shrunkByOut) {
    durationSeconds = outWindow;
    reasons.push("durata limitata alla fine del brano uscente (suona fino in fondo)");
  }
  if (inWindow < durationSeconds) {
    durationSeconds = inWindow;
    reasons.push("durata limitata alla fine dell'intro entrante (canzone non persa)");
  }
  if (!shrunkByOut && inWindow >= durationSeconds && Number.isFinite(beatB)) {
    // Keep whole bars when there is room, but never exceed the natural duration.
    // Beat length is in wall-clock seconds at the incoming deck's rate.
    const beatBWall = beatB / Math.max(0.01, toRate);
    const bars = Math.floor(durationSeconds / beatBWall / 4) * 4 * beatBWall;
    if (bars >= MIN_FADE_SECONDS && bars <= durationSeconds) durationSeconds = bars;
  }

  durationSeconds = sanitizeDuration(durationSeconds, Math.min(outWindow, inWindow));

  reasons.push(beatmatch ? "beatmatch attivo" : "nessun beatmatch (BPM distanti)");

  const eqStrategy = bothVocal ? "bass-swap-mid-duck" : "bass-swap";

  const manualMix = fromPick.manual;
  const manualEntry = toPick.manual;

  return {
    fromMixPoint,
    toEntryPoint,
    // Window ends in TRACK seconds (for drawing), plus the rates the engine uses
    // so the wall-clock duration can be verified against them.
    fromFadeEnd: Math.min(outEnd, fromMixPoint + durationSeconds * fromRate),
    toFadeEnd: toEntryPoint + durationSeconds * toRate,
    fromRate,
    toRate,
    mixOutEnd: outEnd,
    mixInEnd: inEnd,
    durationBeats: Math.max(1, Math.round(durationSeconds / beatA)),
    durationSeconds,
    crossfadeCap: Number.isFinite(crossfadeCap) ? crossfadeCap : DEFAULT_CROSSFADE_SECONDS,
    curve,
    beatmatch,
    eqStrategy,
    manual: manualMix || manualEntry,
    manualMix,
    manualEntry,
    reasons: [
      ...reasons,
      ...(fromPick.reasons ?? []).slice(0, 1).map((r) => `uscita: ${r}`),
      ...(toPick.reasons ?? []).slice(0, 1).map((r) => `ingresso: ${r}`)
    ]
  };
}

// Lightweight auto markers for one track when no pair exists yet: what the UI
// should show for the outgoing mix point / incoming entry point.
export function planMarkersFor(track, settings = {}) {
  const analysis = track?.analysis;
  if (!analysis) return { mixPoint: NaN, entryPoint: NaN, mixManual: false, entryManual: false, reasons: [] };
  const radioEdit = settings.radioEdit !== false;
  const mixPick = automaticMixPick(analysis, analysis.duration ?? 0, radioEdit, settings);
  const entryPick = automaticEntryPick(analysis, radioEdit);
  // The outgoing deck shows the mix point; the incoming deck shows the entry but
  // still needs a mix marker, so it keeps the track's own automatic mix point.
  return {
    mixPoint: Number.isFinite(mixPick?.t) ? mixPick.t : NaN,
    entryPoint: Number.isFinite(entryPick?.t) ? entryPick.t : NaN,
    mixManual: !!mixPick?.manual,
    entryManual: !!entryPick?.manual,
    reasons: [
      ...(mixPick?.reasons ?? []).map((r) => `mix: ${r}`),
      ...(entryPick?.reasons ?? []).map((r) => `entry: ${r}`)
    ]
  };
}

// Score used by the smart selector and "Ordina set". Keeps the old weights so
// selection behaviour is unchanged, but reads the same resolved points.
export function scoreTransition(current, candidate, settings = {}) {
  const a = current?.analysis;
  const b = candidate?.analysis;
  if (!a || !b) return 0;

  const bpmScore = bpmCompatibility(a.bpm, b.bpm);
  const keyScore = keyCompatibility(a.key, b.key);
  const keyConf = Math.max(0.5, a.keyConfidence ?? 0.5) * Math.max(0.5, b.keyConfidence ?? 0.5);
  const energyDelta = (b.energy ?? 0.5) - (a.energy ?? 0.5);
  const energyScore = energyDelta >= 0
    ? 1 - Math.min(1, energyDelta / 0.6)
    : 1 - Math.min(1, Math.abs(energyDelta) / 0.35);

  const fade = Math.max(4, Number.isFinite(Number(settings.crossfadeCap))
    ? Number(settings.crossfadeCap)
    : DEFAULT_CROSSFADE_SECONDS);
  const introScore = Math.min(1, (b.mixableIntro ?? 0) / fade);
  const outroScore = Math.min(1, (a.mixableOutro ?? 0) / fade);
  const radioEdit = settings.radioEdit !== false;

  const entryPoint = radioEdit ? automaticEntryPick(b, true)?.t : NaN;
  const mixPoint = radioEdit ? automaticMixPick(a, a.duration ?? b.duration ?? 0, true, settings)?.t : NaN;
  const entryScore = Number.isFinite(entryPoint)
    ? Math.min(1, Math.max(0, (entryPoint - finiteOr(b.cueIn, 0)) / Math.max(1, fade)))
    : 0;
  const mixScore = Number.isFinite(mixPoint)
    ? Math.min(1, Math.max(0, (finiteOr(a.cueOut, a.duration ?? 0) - mixPoint) / Math.max(1, fade)))
    : 0;

  let vocalScore = 0.5;
  if (a.vocals?.available && b.vocals?.available) {
    const outroSafe = clamp01((a.vocals.vocalOutro ?? 0) / fade);
    const introSafe = clamp01((b.vocals.vocalIntro ?? 0) / fade);
    const clashPenalty = (a.vocals.vocalDensityOutro ?? 0) * (b.vocals.vocalDensityIntro ?? 0);
    vocalScore = clamp01((outroSafe + introSafe) / 2 - clashPenalty);
  }

  return (
    bpmScore * 32 +
    keyScore * keyConf * 20 +
    energyScore * 16 +
    introScore * 10 +
    outroScore * 7 +
    vocalScore * 15 +
    entryScore * (radioEdit ? 10 : 0) +
    mixScore * (radioEdit ? 10 : 0)
  );
}

// --- Analysis gate --------------------------------------------------------

// Was this analysis actually resolved? A track still being analyzed (or one
// whose analysis failed) has no duration/cue and must never be planned as next.
export function isAnalysisReady(analysis) {
  if (!analysis || typeof analysis !== "object") return false;
  const duration = Number(analysis.duration);
  if (!Number.isFinite(duration) || duration <= 0) return false;
  const cueIn = Number(analysis.cueIn);
  const cueOut = Number(analysis.cueOut);
  if (!Number.isFinite(cueIn) && !Number.isFinite(cueOut)) return false;
  return true;
}
