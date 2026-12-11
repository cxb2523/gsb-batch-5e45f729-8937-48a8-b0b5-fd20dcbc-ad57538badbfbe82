import { analyzeTrack } from "./analyzer.js";
import { AutoDjPlayer } from "./player.js?v=20261211-1";
import {
  saveTrackRecord,
  deleteTrackRecord,
  clearTrackRecords,
  getAllTrackRecords,
  saveMeta,
  getMeta
} from "./db.js";
import { initMidi, describeMessage } from "./midi.js";
import {
  buildMixDecision,
  clamp,
  isAnalysisReady,
  planMarkersFor,
  scoreTransition as scoreTransitionShared,
  snapToBeat,
  toCamelot
} from "./mixplan.js";

const state = {
  tracks: [],
  queue: [],
  playingTrackId: null,
  focusedTrackId: null,
  analyzingCount: 0
};

const elements = {
  fileInput: document.querySelector("#fileInput"),
  libraryList: document.querySelector("#libraryList"),
  queueList: document.querySelector("#queueList"),
  addAllBtn: document.querySelector("#addAllBtn"),
  autoOrderBtn: document.querySelector("#autoOrderBtn"),
  clearQueueBtn: document.querySelector("#clearQueueBtn"),
  clearLogBtn: document.querySelector("#clearLogBtn"),
  startBtn: document.querySelector("#startBtn"),
  stopBtn: document.querySelector("#stopBtn"),
  skipBtn: document.querySelector("#skipBtn"),
  crossfadeInput: document.querySelector("#crossfadeInput"),
  crossfadeAutoInput: document.querySelector("#crossfadeAutoInput"),
  crossfadeCurveInput: document.querySelector("#crossfadeCurveInput"),
  smartModeInput: document.querySelector("#smartModeInput"),
  radioEditInput: document.querySelector("#radioEditInput"),
  beatmatchInput: document.querySelector("#beatmatchInput"),
  tempoTolInput: document.querySelector("#tempoTolInput"),
  tempoTolVal: document.querySelector("#tempoTolVal"),
  bassSwapInput: document.querySelector("#bassSwapInput"),
  levelerInput: document.querySelector("#levelerInput"),
  energyArcInput: document.querySelector("#energyArcInput"),
  arcPeakInput: document.querySelector("#arcPeakInput"),
  arcPeakVal: document.querySelector("#arcPeakVal"),
  arcWeightInput: document.querySelector("#arcWeightInput"),
  arcWeightVal: document.querySelector("#arcWeightVal"),
  nowTitle: document.querySelector("#nowTitle"),
  nowMeta: document.querySelector("#nowMeta"),
  log: document.querySelector("#log"),
  deckAMeter: document.querySelector("#deckAMeter"),
  deckBMeter: document.querySelector("#deckBMeter"),
  deckAPeak: document.querySelector("#deckAPeak"),
  deckBPeak: document.querySelector("#deckBPeak"),
  deckADb: document.querySelector("#deckADb"),
  deckBDb: document.querySelector("#deckBDb"),
  platterA: document.querySelector("#platterA"),
  platterB: document.querySelector("#platterB"),
  midiStatus: document.querySelector("#midiStatus"),
  midiMap: document.querySelector("#midiMap"),
  mixDebugPanel: document.querySelector("#mixDebugPanel"),
  mixDebug: document.querySelector("#mixDebug")
};

const peakHold = { A: 0, B: 0 };
const platterAngles = { A: 0, B: 0 };
const platterScratch = new Map();

const player = new AutoDjPlayer({
  onLog: log,
  onNowPlaying: setNowPlaying,
  onMeter: (deck, level, db) => {
    const bar = deck === "A" ? elements.deckAMeter : elements.deckBMeter;
    const peak = deck === "A" ? elements.deckAPeak : elements.deckBPeak;
    const readout = deck === "A" ? elements.deckADb : elements.deckBDb;

    bar.style.width = `${Math.round(level * 100)}%`;

    // Peak-hold marker that decays slowly.
    peakHold[deck] = Math.max(level, peakHold[deck] - 0.015);
    peak.style.left = `${Math.round(peakHold[deck] * 100)}%`;

    readout.textContent = Number.isFinite(db) ? `${db.toFixed(1)} dB` : "-∞ dB";
    readout.classList.toggle("hot", db > -3);
  },
  onProgress: (currentTime, duration, track, deckName) => {
    // The playhead follows playback on whichever deck shows the playing track.
    if (track) deckScrubbers.forEach((s) => s.updatePlayhead(track, currentTime, duration));
    updatePlatterMotion(deckName, currentTime, !!track);
  }
});

function updatePlatterMotion(deckName, currentTime, active) {
  const displayDeck = deckName === player.decks?.[player.activeDeckIndex]?.name ? "A" : "B";
  const platter = displayDeck === "A" ? elements.platterA : elements.platterB;
  const disc = platter?.querySelector(".platter-disc");
  if (!platter || !disc || platterScratch.has(displayDeck)) return;

  const rpm = 33.333;
  platterAngles[displayDeck] = (currentTime * rpm * 6) % 360;
  disc.style.transform = `rotate(${platterAngles[displayDeck].toFixed(2)}deg)`;
  platter.classList.toggle("is-spinning", active);
}

function bindPlatter(platter, displayDeck) {
  if (!platter) return;

  const angleFromEvent = (event) => {
    const rect = platter.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    return Math.atan2(event.clientY - cy, event.clientX - cx);
  };

  const endScratch = (event) => {
    const scratch = platterScratch.get(displayDeck);
    if (!scratch) return;
    platterScratch.delete(displayDeck);
    platter.classList.remove("is-held");
    try {
      platter.releasePointerCapture(event.pointerId);
    } catch {}
    player.setDisplayDeckHold(displayDeck, false);
  };

  platter.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    platter.setPointerCapture(event.pointerId);
    platterScratch.set(displayDeck, {
      lastAngle: angleFromEvent(event),
      moved: false
    });
    platter.classList.add("is-held");
    player.setDisplayDeckHold(displayDeck, true);
  });

  platter.addEventListener("pointermove", (event) => {
    const scratch = platterScratch.get(displayDeck);
    if (!scratch) return;
    const angle = angleFromEvent(event);
    let delta = angle - scratch.lastAngle;
    if (delta > Math.PI) delta -= Math.PI * 2;
    if (delta < -Math.PI) delta += Math.PI * 2;
    scratch.lastAngle = angle;
    scratch.moved = scratch.moved || Math.abs(delta) > 0.003;

    const secondsPerRevolution = 1.8;
    const deltaSeconds = (delta / (Math.PI * 2)) * secondsPerRevolution;
    if (player.scratchDisplayDeck(displayDeck, deltaSeconds)) {
      platterAngles[displayDeck] = (platterAngles[displayDeck] + (delta * 180) / Math.PI) % 360;
      const disc = platter.querySelector(".platter-disc");
      if (disc) disc.style.transform = `rotate(${platterAngles[displayDeck].toFixed(2)}deg)`;
    }
  });

  platter.addEventListener("pointerup", endScratch);
  platter.addEventListener("pointercancel", endScratch);
  platter.addEventListener("lostpointercapture", (event) => {
    if (platterScratch.has(displayDeck)) endScratch(event);
  });
}

// Snap a time to the nearest beat of a track's grid (the chosen snap mode).
// (snapToBeat is imported from mixplan.js so UI and player share one grid.)

// Live engine settings in the shape the shared decision module expects.
function mixSettings() {
  const cap = Number(elements.crossfadeInput?.value);
  return {
    radioEdit: !!elements.radioEditInput?.checked,
    autoCrossfade: !!elements.crossfadeAutoInput?.checked,
    crossfadeCap: Number.isFinite(cap) && cap > 0 ? cap : 24,
    beatmatch: !!elements.beatmatchInput?.checked,
    tempoTolerance: Number(elements.tempoTolInput?.value) || 0.06,
    curve: elements.crossfadeCurveInput?.value ?? "power"
  };
}

// The one decision consumed by markers, debug panel and player. Exposed to the
// engine via player.planBuilder so what is shown is exactly what plays.
function planForPair(outgoing, incoming) {
  return buildMixDecision(outgoing, incoming, mixSettings());
}

// A scrubber bound to one deck. `getTrack` returns the track it should display;
// `seekable` says whether click/drag seeks (only the live deck). Cue markers are
// always editable and snapped to the beat grid.
function createScrubber(suffix, getDeckTrack, seekable, entryMode = false) {
  const el = {
    bar: document.querySelector(`#seekBar${suffix}`),
    grid: document.querySelector(`#seekGrid${suffix}`),
    fill: document.querySelector(`#seekFill${suffix}`),
    handle: document.querySelector(`#seekHandle${suffix}`),
    timeCur: document.querySelector(`#timeCurrent${suffix}`),
    timeTot: document.querySelector(`#timeTotal${suffix}`),
    name: document.querySelector(`#track${suffix}`),
    markIn: document.querySelector(`#markIn${suffix}`),
    markOut: document.querySelector(`#markOut${suffix}`),
    markMix: document.querySelector(`#markMix${suffix}`),
    waveform: document.querySelector(`#waveform${suffix}`)
  };
  let dragging = null;
  let scrubbing = false;
  let duration = 0;
  let renderedWaveformSignature = null;

  const fractionFromEvent = (event) => {
    const rect = el.bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  };
  const pct = (seconds) =>
    duration ? `${Math.min(100, Math.max(0, (seconds / duration) * 100)).toFixed(3)}%` : "0%";

  // Size/state changes (resize, new track) redraw the waveform. A drag only moves
  // markers, so it skips this and stays cheap.
  function draw() {
    const track = getDeckTrack();
    const analysis = track?.analysis;
    duration = analysis?.duration ?? 0;
    el.name.textContent = track ? track.name : "—";
    el.timeTot.textContent = formatSeconds(duration);
    const waveformWidth = Math.round(el.waveform?.getBoundingClientRect().width ?? 0);
    const waveformSignature = `${track?.id ?? "empty"}:${analysis?.waveform?.peaks?.length ?? 0}:${duration}:${waveformWidth}`;
    if (waveformSignature !== renderedWaveformSignature) {
      renderedWaveformSignature = waveformSignature;
      try {
        drawWaveform(el.waveform, analysis, entryMode);
      } catch (error) {
        drawWaveformFallback(el.waveform, "errore waveform");
        log(`Waveform non disegnata (${track?.name ?? suffix}): ${error?.message ?? error}`);
      }
    }

    const place = (node, seconds) => {
      if (!node) return;
      if (!analysis || !duration || !Number.isFinite(seconds)) {
        node.style.display = "none";
        return;
      }
      node.style.display = "block";
      node.style.left = pct(seconds);
    };
    // On Deck B the green marker is the auto-chosen entry point (editable); on
    // Deck A it is the track's own cue-in. Both markers read the shared decision
    // so they match what the player will do.
    const markers = markerPlanFor(track);
    const inSeconds = entryMode ? markers.entryPoint : analysis?.cueIn;
    place(el.markIn, inSeconds);
    place(el.markOut, analysis?.cueOut);
    place(el.markMix, markers.mixPoint);

    if (analysis?.beatInterval && duration) {
      const beat = (analysis.beatInterval / duration) * 100;
      const bar = beat * 4;
      const phrase = beat * (analysis.beatsPerPhrase ?? 16);
      const offset = ((analysis.firstBeat ?? 0) / duration) * 100;
      el.grid.style.backgroundImage = [
        `repeating-linear-gradient(90deg, rgba(255,243,223,0.10) 0 1px, transparent 1px ${beat}%)`,
        `repeating-linear-gradient(90deg, rgba(255,243,223,0.22) 0 1px, transparent 1px ${bar}%)`,
        `repeating-linear-gradient(90deg, rgba(93,211,158,0.5) 0 1.5px, transparent 1.5px ${phrase}%)`
      ].join(",");
      el.grid.style.backgroundPositionX = `${offset}%, ${offset}%, ${offset}%`;
      el.grid.style.display = "block";
    } else {
      el.grid.style.display = "none";
    }

    // The playhead only makes sense on the deck that is playing. On the other
    // deck hide it so it doesn't sit on top of the (draggable) cue-in marker.
    const isLive = !!track && track.id === state.playingTrackId;
    el.handle.style.display = isLive ? "block" : "none";
    if (!isLive) {
      const start = analysis?.cueIn ?? 0;
      el.fill.style.width = "0%";
      el.timeCur.textContent = formatSeconds(start);
    }
  }

  function updatePlayhead(playingTrack, currentTime, dur) {
    const track = getDeckTrack();
    if (!track || track.id !== playingTrack.id || scrubbing || dragging) return;
    duration = dur || duration;
    const frac = duration > 0 ? Math.min(1, currentTime / duration) : 0;
    el.fill.style.width = `${(frac * 100).toFixed(2)}%`;
    el.handle.style.left = `${(frac * 100).toFixed(2)}%`;
    el.timeCur.textContent = formatSeconds(currentTime);
  }

  function moveCue(event, commit = false) {
    const track = getDeckTrack();
    const analysis = track?.analysis;
    if (!analysis?.duration) return;
    let seconds = snapToBeat(fractionFromEvent(event) * analysis.duration, analysis);
    seconds = Math.min(analysis.duration, Math.max(0, seconds));

    if (dragging === "in") {
      if (entryMode) {
        analysis.entryPoint = Math.min(Math.max(seconds, 0), (analysis.cueOut ?? analysis.duration) - 1);
      } else {
        analysis.cueIn = Math.min(seconds, (analysis.cueOut ?? analysis.duration) - 1);
      }
    } else if (dragging === "out") {
      analysis.cueOut = Math.max(seconds, (analysis.cueIn ?? 0) + 1);
    } else if (dragging === "mix") {
      analysis.mixPoint = Math.min(Math.max(seconds, analysis.cueIn ?? 0), analysis.cueOut ?? analysis.duration);
    }
    // While dragging, only the deck being edited is redrawn: a full render() on
    // every pointermove would rebuild both playlists and freeze the UI.
    draw();
    if (commit) {
      persistTrack(track);
      log(`Cue ${dragging} (${track.name}) -> ${formatSeconds(seconds)}`);
      // The drag is a real decision now: render() recomputes the plan, the debug
      // panel and BOTH decks so the manual override is what plays.
      render(); // refresh library/queue meta and both decks
    }
  }

  for (const marker of [el.markIn, el.markOut, el.markMix]) {
    if (!marker) continue;
    marker.addEventListener("pointerdown", (event) => {
      if (!getDeckTrack()?.analysis?.duration) return;
      event.stopPropagation();
      dragging = marker.dataset.cue;
      marker.setPointerCapture(event.pointerId);
      moveCue(event);
    });
    marker.addEventListener("pointermove", (event) => {
      if (dragging === marker.dataset.cue) moveCue(event);
    });
    marker.addEventListener("pointerup", (event) => {
      if (dragging !== marker.dataset.cue) return;
      moveCue(event, true);
      dragging = null;
    });
  }

  // Double-click a marker to drop the manual override and let the app pick the
  // automatic point again. The entry marker only exists on Deck B; the mix point
  // is editable on both decks, so its reset is available on both.
  const restoreAutomatic = (kind, label) => {
    const track = getDeckTrack();
    if (!track?.analysis || !Number.isFinite(track.analysis[kind])) return;
    delete track.analysis[kind];
    persistTrack(track);
    draw();
    // render() rebuilds the plan, debug panel and both decks from the restored
    // automatic choice.
    render();
    log(`${label} (${track.name}): tornato automatico`);
  };
  if (entryMode) {
    el.markIn?.addEventListener("dblclick", (event) => {
      event.preventDefault();
      restoreAutomatic("entryPoint", "Entry point");
    });
  }
  el.markMix?.addEventListener("dblclick", (event) => {
    event.preventDefault();
    restoreAutomatic("mixPoint", "Punto di mix");
  });

  const seekFromEvent = (event) => {
    const fraction = fractionFromEvent(event);
    el.fill.style.width = `${(fraction * 100).toFixed(2)}%`;
    el.handle.style.left = `${(fraction * 100).toFixed(2)}%`;
    el.timeCur.textContent = formatSeconds(fraction * duration);
    return fraction;
  };

  el.bar.addEventListener("pointerdown", (event) => {
    if (dragging) return;
    const track = getDeckTrack();
    if (!seekable() || !duration || !track || track.id !== state.playingTrackId) return;
    scrubbing = true;
    el.bar.setPointerCapture(event.pointerId);
    seekFromEvent(event);
  });
  el.bar.addEventListener("pointermove", (event) => {
    if (scrubbing) seekFromEvent(event);
  });
  el.bar.addEventListener("pointerup", (event) => {
    if (!scrubbing) return;
    const fraction = seekFromEvent(event);
    scrubbing = false;
    player.seek(fraction * duration);
  });

  return { render: draw, updatePlayhead };
}

function drawWaveform(canvas, analysis, accent = false) {
  if (!canvas) return;

  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(rect.width * ratio));
  const height = Math.max(1, Math.round(rect.height * ratio));

  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, width, height);

  const background = ctx.createLinearGradient(0, 0, width, height);
  background.addColorStop(0, "rgba(8, 12, 27, 0.95)");
  background.addColorStop(1, "rgba(17, 20, 42, 0.88)");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);

  const peaks = analysis?.waveform?.peaks;
  if (!Array.isArray(peaks) || peaks.length === 0) {
    drawWaveformMessage(ctx, width, height, ratio, "waveform non disponibile");
    return;
  }

  const duration = analysis?.duration ?? 0;
  const sections = normalizedWaveformSections(analysis, duration);

  for (const section of sections) {
    drawWaveformSection(ctx, peaks, section, analysis, width, height, ratio, accent);
  }

  const center = height / 2;
  ctx.strokeStyle = "rgba(238, 242, 255, 0.22)";
  ctx.lineWidth = Math.max(1, ratio);
  ctx.beginPath();
  ctx.moveTo(0, center);
  ctx.lineTo(width, center);
  ctx.stroke();

  drawBeatRulers(ctx, analysis, width, height, ratio);
  drawSectionLabels(ctx, analysis, width, height, ratio);
}

function drawWaveformFallback(canvas, message) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(rect.width * ratio));
  const height = Math.max(1, Math.round(rect.height * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, width, height);
  drawWaveformMessage(ctx, width, height, ratio, message);
}

function drawWaveformMessage(ctx, width, height, ratio, message) {
  const background = ctx.createLinearGradient(0, 0, width, height);
  background.addColorStop(0, "rgba(8, 12, 27, 0.95)");
  background.addColorStop(1, "rgba(17, 20, 42, 0.88)");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "rgba(238, 242, 255, 0.18)";
  ctx.font = `${Math.round(12 * ratio)}px sans-serif`;
  ctx.textAlign = "center";
  ctx.fillText(message, width / 2, height / 2 + 4 * ratio);
}

function normalizedWaveformSections(analysis, duration) {
  const sections = Array.isArray(analysis?.sections) ? analysis.sections : [];
  if (!duration || sections.length === 0) {
    return [{ start: 0, end: duration || 1, type: "body" }];
  }
  const normalized = sections
    .filter((section) => section && typeof section === "object")
    .map((section) => {
      const start = Number(section.start);
      const end = Number(section.end);
      return {
        start: clamp(Number.isFinite(start) ? start : 0, 0, duration),
        end: clamp(Number.isFinite(end) ? end : duration, 0, duration),
        type: typeof section.type === "string" ? section.type : "body"
      };
    })
    .filter((section) => section.end > section.start);
  return normalized.length ? normalized.slice(0, 128) : [{ start: 0, end: duration, type: "body" }];
}

function drawWaveformSection(ctx, peaks, section, analysis, width, height, ratio, accent) {
  const duration = analysis?.duration || 1;
  const startX = Math.max(0, Math.floor((section.start / duration) * width));
  const endX = Math.min(width, Math.ceil((section.end / duration) * width));
  if (endX <= startX) return;

  const center = height / 2;
  const maxAmp = height * 0.43;
  const fill = ctx.createLinearGradient(startX, 0, endX, height);
  const base = sectionRgb(section.type, accent);
  fill.addColorStop(0, `rgba(${base[0]}, ${base[1]}, ${base[2]}, 0.82)`);
  fill.addColorStop(0.48, `rgba(${base[0]}, ${base[1]}, ${base[2]}, 0.98)`);
  fill.addColorStop(1, `rgba(${base[0]}, ${base[1]}, ${base[2]}, 0.68)`);

  // Soft coloured section bed, like commercial DJ waveforms.
  ctx.fillStyle = `rgba(${base[0]}, ${base[1]}, ${base[2]}, 0.08)`;
  ctx.fillRect(startX, 0, endX - startX, height);

  ctx.beginPath();
  for (let x = startX; x <= endX; x += 1) {
    const peak = interpolatedPeak(peaks, x / width);
    const y = center - Math.max(0.018, peak) * maxAmp;
    if (x === startX) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  for (let x = endX; x >= startX; x -= 1) {
    const peak = interpolatedPeak(peaks, x / width);
    ctx.lineTo(x, center + Math.max(0.018, peak) * maxAmp);
  }
  ctx.closePath();

  ctx.save();
  ctx.shadowColor = `rgba(${base[0]}, ${base[1]}, ${base[2]}, 0.42)`;
  ctx.shadowBlur = 9 * ratio;
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = `rgba(${base[0]}, ${base[1]}, ${base[2]}, 0.72)`;
  ctx.lineWidth = Math.max(1, 0.7 * ratio);
  ctx.stroke();
}

function interpolatedPeak(peaks, fraction) {
  if (!peaks.length) return 0;
  const position = clamp(fraction, 0, 1) * (peaks.length - 1);
  const left = Math.floor(position);
  const right = Math.min(peaks.length - 1, left + 1);
  const mix = position - left;
  const value = (peaks[left] ?? 0) * (1 - mix) + (peaks[right] ?? 0) * mix;
  return clamp(value, 0, 1);
}

function waveformColor(seconds, analysis, accent) {
  const section = sectionAt(seconds, analysis?.sections);
  if (section) return sectionColor(section.type, seconds, analysis);

  const beatInterval = analysis?.beatInterval;
  const firstBeat = analysis?.firstBeat ?? 0;
  if (!beatInterval || seconds < firstBeat) {
    return accent ? "rgba(244, 114, 182, 0.82)" : "rgba(34, 211, 238, 0.82)";
  }

  const beat = Math.floor((seconds - firstBeat) / beatInterval);
  const beatsPerPhrase = analysis?.beatsPerPhrase ?? 16;
  if (beat % beatsPerPhrase === 0) return "rgba(244, 114, 182, 0.98)";
  if (beat % 4 === 0) return "rgba(34, 211, 238, 0.96)";
  if (beat % 2 === 0) return "rgba(74, 222, 128, 0.88)";
  return accent ? "rgba(168, 85, 247, 0.78)" : "rgba(238, 242, 255, 0.72)";
}

function sectionAt(seconds, sections) {
  if (!Array.isArray(sections)) return null;
  return sections.find((section) => (
    section &&
    Number.isFinite(section.start) &&
    Number.isFinite(section.end) &&
    seconds >= section.start &&
    seconds < section.end
  )) ?? null;
}

function sectionColor(type, seconds, analysis) {
  const rgb = sectionRgb(type);
  const beatInterval = analysis?.beatInterval;
  const firstBeat = analysis?.firstBeat ?? 0;
  let alpha = 0.72;

  if (beatInterval && seconds >= firstBeat) {
    const beat = Math.floor((seconds - firstBeat) / beatInterval);
    const beatsPerPhrase = analysis?.beatsPerPhrase ?? 16;
    if (beat % beatsPerPhrase === 0) alpha = 1;
    else if (beat % 4 === 0) alpha = 0.92;
    else if (beat % 2 === 0) alpha = 0.8;
  }

  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

function sectionRgb(type, accent = false) {
  const palette = {
    intro: [34, 211, 238],
    build: [250, 204, 21],
    drop: [244, 63, 94],
    break: [168, 85, 247],
    body: accent ? [244, 114, 182] : [238, 242, 255],
    outro: [74, 222, 128]
  };
  return palette[type] ?? palette.body;
}

function drawBeatRulers(ctx, analysis, width, height, ratio) {
  const duration = analysis?.duration;
  const beatInterval = analysis?.beatInterval;
  if (!Number.isFinite(duration) || !Number.isFinite(beatInterval) || duration <= 0 || beatInterval <= 0.08) return;

  const firstBeat = analysis.firstBeat ?? 0;
  const beatsPerPhrase = Math.max(1, Math.round(analysis.beatsPerPhrase ?? 16));
  const startBeat = Math.ceil((0 - firstBeat) / beatInterval);
  const endBeat = Math.floor((duration - firstBeat) / beatInterval);
  if (endBeat - startBeat > 2000) return;

  for (let beat = startBeat; beat <= endBeat; beat += 1) {
    const seconds = firstBeat + beat * beatInterval;
    const x = (seconds / duration) * width;
    if (x < 0 || x > width) continue;

    const isPhrase = beat % beatsPerPhrase === 0;
    const isBar = beat % 4 === 0;
    if (!isPhrase && !isBar) continue;

    ctx.strokeStyle = isPhrase ? "rgba(244, 114, 182, 0.65)" : "rgba(34, 211, 238, 0.42)";
    ctx.lineWidth = isPhrase ? 2 * ratio : 1 * ratio;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
}

function drawSectionLabels(ctx, analysis, width, height, ratio) {
  const duration = analysis?.duration;
  const sections = analysis?.sections;
  if (!Number.isFinite(duration) || duration <= 0 || !Array.isArray(sections)) return;

  ctx.font = `${Math.round(10 * ratio)}px sans-serif`;
  ctx.textBaseline = "top";
  for (const section of sections.slice(0, 128)) {
    if (!section || !Number.isFinite(section.start) || !Number.isFinite(section.end)) continue;
    const startX = (section.start / duration) * width;
    const endX = (section.end / duration) * width;
    const labelWidth = endX - startX;
    if (labelWidth < 42 * ratio) continue;

    const type = typeof section.type === "string" ? section.type : "body";
    const label = type.toUpperCase();
    ctx.fillStyle = "rgba(6, 7, 15, 0.52)";
    ctx.fillRect(startX + 4 * ratio, 5 * ratio, Math.min(labelWidth - 8 * ratio, 54 * ratio), 16 * ratio);
    ctx.fillStyle = sectionColor(type, section.start, analysis).replace(/, [0-9.]+\)$/, ", 0.95)");
    ctx.fillText(label, startX + 8 * ratio, 8 * ratio);
  }
}

// Deck A shows the live track (or a track focused for editing); Deck B shows the
// next track that will be mixed in, so its intro/cues are adjustable in advance.
function deckATrack() {
  return getTrack(state.focusedTrackId) ?? getTrack(state.playingTrackId);
}

// Deck B shows the track about to be mixed in — or the one already entering
// while a fade is running, so the markers never jump to a not-yet-playing track
// the moment the crossfade starts.
function deckBTrack() {
  return player.manualNext
    ?? getTrack(selectNextTrackId(selectionAnchorTrack()));
}

const deckScrubbers = [
  createScrubber("A", deckATrack, () => true),
  createScrubber("B", deckBTrack, () => false, true)
];

bindPlatter(elements.platterA, "A");
bindPlatter(elements.platterB, "B");

function renderScrubber() {
  for (const scrubber of deckScrubbers) {
    try {
      scrubber.render();
    } catch (error) {
      log(`Deck non aggiornato: ${error?.message ?? error}`);
    }
  }
}

elements.fileInput.addEventListener("change", async (event) => {
  const files = Array.from(event.target.files ?? []);
  for (const file of files) {
    addTrack(file);
  }
  render();
  analyzePendingTracks();
  elements.fileInput.value = "";
});

elements.addAllBtn.addEventListener("click", () => {
  for (const track of state.tracks) {
    if (!state.queue.includes(track.id) && track.id !== state.playingTrackId) {
      state.queue.push(track.id);
    }
  }
  render();
});

elements.clearQueueBtn.addEventListener("click", () => {
  state.queue = [];
  render();
});

elements.autoOrderBtn.addEventListener("click", () => {
  autoOrderQueue();
});

elements.arcPeakInput.addEventListener("input", () => {
  elements.arcPeakVal.textContent = `${Math.round(Number(elements.arcPeakInput.value) * 100)}%`;
});

elements.arcWeightInput.addEventListener("input", () => {
  elements.arcWeightVal.textContent = `${Math.round(Number(elements.arcWeightInput.value) * 100)}%`;
});

elements.clearLogBtn.addEventListener("click", () => {
  elements.log.textContent = "";
});

elements.startBtn.addEventListener("click", async () => {
  if (player.currentTrack) {
    log("Riproduzione già attiva.");
    return;
  }

  if (!state.queue.length && state.tracks.length) {
    state.queue = state.tracks
      .filter((track) => track.id !== state.playingTrackId)
      .map((track) => track.id);
  }

  const first = popNextTrack(null, { allowUnanalyzed: true, forStart: true });
  if (!first) {
    log("Playlist vuota: importa o aggiungi brani alla coda.");
    return;
  }

  try {
    log(`Avvio: ${first.name}`);
    await player.start(first, popNextTrack, Number(elements.crossfadeInput.value));
  } catch (error) {
    state.playingTrackId = null;
    if (!state.queue.includes(first.id)) state.queue.unshift(first.id);
    log(`Errore avvio audio: ${error?.message ?? error}`);
  } finally {
    render();
  }
});

elements.stopBtn.addEventListener("click", () => {
  stopPlayback();
});

elements.skipBtn.addEventListener("click", () => {
  player.skip();
});

elements.crossfadeInput.addEventListener("change", () => {
  player.setCrossfade(Number(elements.crossfadeInput.value));
  // Marker duration and debug panel both come from the shared plan; render()
  // refreshes them and the decks in one place.
  renderScrubber();
  refreshMixDebugPanel();
});

elements.crossfadeAutoInput.addEventListener("change", () => {
  const auto = elements.crossfadeAutoInput.checked;
  player.setAutoCrossfade(auto);
  elements.crossfadeInput.title = auto ? "Durata massima del crossfade automatico" : "Durata fissa del crossfade";
  renderScrubber();
  refreshMixDebugPanel();
});

elements.crossfadeCurveInput?.addEventListener("change", () => {
  player.setCrossfadeCurve(elements.crossfadeCurveInput.value);
  refreshMixDebugPanel();
});

elements.smartModeInput.addEventListener("change", () => {
  // The next track (and therefore the whole planned mix) may change immediately.
  render();
});

player.setAutoCrossfade(elements.crossfadeAutoInput.checked);
player.setCrossfadeCurve(elements.crossfadeCurveInput?.value ?? "power");
player.setRadioEditMode(elements.radioEditInput?.checked ?? true);
player.setCrossfade(Number(elements.crossfadeInput.value));
// The engine asks the UI for the one shared decision, so the markers, the debug
// panel and playback always agree.
player.planBuilder = planForPair;

elements.radioEditInput?.addEventListener("change", () => {
  player.setRadioEditMode(elements.radioEditInput.checked);
  render();
});

elements.beatmatchInput.addEventListener("change", () => {
  player.setBeatmatch(elements.beatmatchInput.checked);
  refreshMixDebugPanel();
});

elements.bassSwapInput.addEventListener("change", () => {
  player.setBassSwap(elements.bassSwapInput.checked);
});

elements.levelerInput.addEventListener("change", () => {
  player.setLeveler(elements.levelerInput.checked);
});

elements.tempoTolInput.addEventListener("input", () => {
  const value = Number(elements.tempoTolInput.value);
  player.setTempoTolerance(value);
  elements.tempoTolVal.textContent = `±${Math.round(value * 100)}%`;
  // The tolerance decides whether the decks beatmatch, which changes the rates
  // and therefore the wall-clock fade duration: refresh the decision.
  refreshMixDebugPanel();
});

player.setBeatmatch(elements.beatmatchInput.checked);
player.setBassSwap(elements.bassSwapInput.checked);
player.setTempoTolerance(Number(elements.tempoTolInput.value));
player.leveler = elements.levelerInput.checked;

function addTrack(file) {
  const id = crypto.randomUUID();
  const track = {
    id,
    file,
    name: stripExtension(file.name),
    url: URL.createObjectURL(file),
    status: "pending",
    analysis: null,
    error: null
  };

  state.tracks.push(track);
  state.queue.push(track.id);
  persistTrack(track);
}

// Persist a track's data (minus the session-only object URL) to IndexedDB.
function persistTrack(track) {
  saveTrackRecord({
    id: track.id,
    file: track.file,
    name: track.name,
    status: track.status,
    analysis: track.analysis,
    error: track.error
  }).catch((error) => log(`Persistenza non riuscita: ${error?.message ?? error}`));
}

let queueSaveTimer = null;
function persistQueue() {
  window.clearTimeout(queueSaveTimer);
  queueSaveTimer = window.setTimeout(() => {
    saveMeta("queue", [...state.queue]).catch(() => {});
  }, 300);
}

function removeTrackFromLibrary(id) {
  const track = getTrack(id);
  if (track?.url) URL.revokeObjectURL(track.url);
  state.tracks = state.tracks.filter((item) => item.id !== id);
  state.queue = state.queue.filter((item) => item !== id);
  if (state.playingTrackId === id) state.playingTrackId = null;
  deleteTrackRecord(id).catch(() => {});
}

// Restore the library and playlist saved in a previous session.
async function restoreLibrary() {
  let records = [];
  try {
    records = (await getAllTrackRecords()) ?? [];
  } catch {
    return;
  }
  if (!records.length) return;

  for (const record of records) {
    state.tracks.push({
      id: record.id,
      file: record.file,
      name: record.name,
      url: URL.createObjectURL(record.file),
      // Tracks interrupted mid-analysis are re-queued for analysis.
      status: record.status === "ready" || record.status === "error" ? record.status : "pending",
      analysis: record.analysis ?? null,
      error: record.error ?? null
    });
  }

  const savedQueue = await getMeta("queue").catch(() => null);
  if (Array.isArray(savedQueue)) {
    state.queue = savedQueue.filter((id) => getTrack(id));
  } else {
    state.queue = state.tracks.map((track) => track.id);
  }

  log(`Libreria ripristinata: ${state.tracks.length} brani.`);
  render();
  analyzePendingTracks();
}

async function analyzePendingTracks() {
  const pending = state.tracks.filter((track) => track.status === "pending");
  if (!pending.length) return;

  for (const track of pending) {
    track.status = "analyzing";
    state.analyzingCount += 1;
  }
  render();

  // Essentia/MusicExtractor is CPU-heavy and the local FastAPI server is a
  // single worker. Parallel requests make the backend look frozen, so analyze
  // sequentially and let the browser fallback handle backend timeouts.
  const CONCURRENCY = 1;
  const pool = [...pending];

  async function analyzeOne() {
    while (pool.length > 0) {
      const track = pool.shift();
      if (!track) break;
      try {
        const analysis = await analyzeTrack(track.file);
        // A deleted track must not resurface: only apply the result if it is
        // still in the library.
        if (getTrack(track.id)) {
          track.analysis = analysis;
          track.status = "ready";
          log(`Analizzato: ${track.name} | ${formatTrackAnalysis(track.analysis)}`);
        }
      } catch (error) {
        track.status = "error";
        track.error = error instanceof Error ? error.message : String(error);
        log(`Errore analisi: ${track.name} | ${track.error}`);
      } finally {
        state.analyzingCount = Math.max(0, state.analyzingCount - 1);
        if (getTrack(track.id)) persistTrack(track);
        // The freshly analyzed track can now be the planned next one; render()
        // refreshes selection, plan, debug panel and both decks.
        render();
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, analyzeOne));
}

function popNextTrack(currentTrack, options = {}) {
  if (options.commitId) {
    const committed = getTrack(options.commitId);
    if (!committed) return null;
    state.queue = state.queue.filter((id) => id !== options.commitId);
    state.playingTrackId = options.commitId;
    render();
    return committed;
  }

  const nextId = selectNextTrackId(currentTrack, options);
  if (!nextId) return null;

  const next = getTrack(nextId);
  if (options.peek) return next;

  state.queue = state.queue.filter((id) => id !== nextId);
  state.playingTrackId = nextId;
  render();
  return next;
}

function readyQueueIds(options = {}) {
  return state.queue.filter((id) => {
    const track = getTrack(id);
    if (!track || id === state.playingTrackId) return false;
    if (options.allowUnanalyzed) return track.status !== "analyzing";
    return track.status === "ready" && isAnalysisReady(track.analysis);
  });
}

function selectionAnchorTrack() {
  return player.currentTrack ?? getTrack(state.playingTrackId) ?? null;
}

// Tracks that may become the next one: analyzed, still in the queue, not on air.
// A track whose analysis is not finished can never be selected for planning.
function validNextIds() {
  return readyQueueIds();
}

// Single source of truth for "what comes next". Deck B preview, queue highlight,
// auto transition and manual MIDI crossfade all use this exact selector.
function selectNextTrackId(currentTrack, options = {}) {
  let readyIds = validNextIds();
  if (!readyIds.length && options.allowUnanalyzed) {
    // Explicit unanalyzed starts (the very first track) may use pending tracks.
    // A track mid-analysis is only acceptable when it IS the first start; it must
    // never be chosen as the next track for a planned mix.
    readyIds = state.tracks
      .filter((track) => track.id !== state.playingTrackId
        && (options.forStart || track.status !== "analyzing"))
      .map((track) => track.id);
  }
  if (!readyIds.length) return null;

  if (!elements.smartModeInput.checked || !currentTrack?.analysis) {
    return readyIds[0];
  }

  const scoredIds = readyIds.filter((id) => getTrack(id)?.analysis);
  if (!scoredIds.length) return readyIds[0];
  const scored = scoredIds
    .map((id) => ({ id, score: scoreTransition(currentTrack, getTrack(id)) }))
    .sort((a, b) => b.score - a.score)[0]?.id ?? readyIds[0];
  return scored;
}

// Refresh the debug panel from the shared decision for the current pair. Called
// whenever the selection or any mix setting changes, so the panel can never show
// stale entry/mix/duration after a mode switch or crossfade edit. An unanalyzed
// next track yields no plan and the panel hides instead of guessing. While a
// fade is running, the panel shows the pair actually playing (manualNext), not
// the selection for the transition after it.
function refreshMixDebugPanel() {
  const current = selectionAnchorTrack();
  const next = player.manualNext ?? getTrack(selectNextTrackId(current));
  if (current?.analysis && next?.analysis) {
    updateDebugPanel(current, next, planForPair(current, next));
  } else {
    updateDebugPanel(current, null, null);
  }
}

// Smart score shared with the set ordering; settings come from the live UI.
function scoreTransition(current, candidate) {
  return scoreTransitionShared(current, candidate, mixSettings());
}

// Where the markers should point when no outgoing/incoming pair exists yet.
function markerPlanFor(track) {
  return planMarkersFor(track, mixSettings());
}

// Reorder the playlist into a coherent set: greedy nearest-neighbour on the same
// transition score (BPM, key/Camelot, energy curve, mix windows, vocal clash).
function autoOrderQueue() {
  const ready = state.queue.filter((id) => {
    const track = getTrack(id);
    return track?.status === "ready" && track.analysis;
  });
  const rest = state.queue.filter((id) => !ready.includes(id));

  if (ready.length < 2) {
    log("Servono almeno 2 brani analizzati per ordinare il set.");
    return;
  }

  const useArc = elements.energyArcInput.checked;
  const peakAt = Number(elements.arcPeakInput.value) || 0.65;
  const arcWeight = Number(elements.arcWeightInput.value); // 0 = solo compat, 1 = solo energia
  const total = ready.length;
  const pool = new Set(ready);
  const ordered = [];

  // Seed: continue from the track on air if any, otherwise open with the
  // lowest-energy track so the set builds upward.
  let current = getTrack(state.playingTrackId);
  if (!current || !pool.has(state.playingTrackId)) {
    let seedId = ready[0];
    let lowest = Infinity;
    for (const id of ready) {
      const energy = getTrack(id).analysis.energy ?? 1;
      if (energy < lowest) {
        lowest = energy;
        seedId = id;
      }
    }
    ordered.push(seedId);
    pool.delete(seedId);
    current = getTrack(seedId);
  }

  while (pool.size) {
    const position = ordered.length;
    const target = energyArcTarget(position, total, peakAt);

    let bestId = null;
    let bestScore = -Infinity;
    for (const id of pool) {
      const candidate = getTrack(id);
      // Compatibility (0..1) plus, optionally, how well the candidate's energy
      // matches the desired point on the arc, blended by the user's weight.
      const compat = scoreTransition(current, candidate) / 100;
      const arcFit = 1 - Math.abs((candidate.analysis.energy ?? 0.5) - target);
      const score = useArc ? compat * (1 - arcWeight) + arcFit * arcWeight : compat;
      if (score > bestScore) {
        bestScore = score;
        bestId = id;
      }
    }
    ordered.push(bestId);
    pool.delete(bestId);
    current = getTrack(bestId);
  }

  state.queue = [...ordered, ...rest];
  render();
  log(
    useArc
      ? `Set ordinato: ${ordered.length} brani con arco di energia (calmo → picco → chiusura).`
      : `Set ordinato: ${ordered.length} brani per flusso armonico.`
  );
}

// Desired energy at a given position in the set: rises to a peak at `peakAt`
// (fraction of the set), then comes down — the classic DJ-set energy arc.
function energyArcTarget(position, total, peakAt = 0.65) {
  if (total <= 1) return 0.6;
  const t = position / (total - 1);
  if (t <= peakAt) return 0.25 + (1.0 - 0.25) * (t / Math.max(0.001, peakAt));
  return 1.0 - (1.0 - 0.5) * ((t - peakAt) / Math.max(0.001, 1 - peakAt));
}

function render() {
  renderLibrary();
  renderQueue();
  updateStartButton();
  elements.addAllBtn.disabled = state.tracks.length === 0;
  // The debug decision shown always matches the current selection/settings, so
  // every render refreshes it (mode switches, marker edits, queue changes).
  refreshMixDebugPanel();
  renderScrubber();
  persistQueue();
}

function updateStartButton() {
  const isPlaying = !!player.currentTrack;
  const hasTracks = state.tracks.length > 0;
  const hasQueue = state.queue.length > 0;
  const hasReady = state.queue.some((id) => getTrack(id)?.status === "ready");

  elements.startBtn.disabled = false;
  elements.startBtn.classList.toggle("is-playing", isPlaying);
  elements.startBtn.classList.toggle("is-ready", !isPlaying && (hasQueue || hasTracks));
  elements.startBtn.classList.toggle("is-empty", !isPlaying && !hasQueue && !hasTracks);
  elements.startBtn.textContent = isPlaying ? "In onda" : "Start";
  elements.startBtn.title = isPlaying
    ? "Riproduzione attiva"
    : hasReady
      ? "Avvia la playlist"
      : hasTracks
        ? "Avvia anche se l'analisi non e' ancora pronta"
        : "Importa o aggiungi brani alla playlist";
}

function renderLibrary() {
  if (!state.tracks.length) {
    elements.libraryList.className = "track-list empty";
    elements.libraryList.innerHTML = "<p>Nessun brano importato.</p>";
    return;
  }

  elements.libraryList.className = "track-list";
  elements.libraryList.innerHTML = state.tracks.map((track) => trackTemplate(track, "library")).join("");
  bindTrackActions(elements.libraryList);
}

function renderQueue() {
  if (!state.queue.length) {
    elements.queueList.className = "track-list empty";
    elements.queueList.innerHTML = "<p>Playlist vuota.</p>";
    return;
  }

  elements.queueList.className = "track-list";
  elements.queueList.innerHTML = state.queue
    .map((id, index) => trackTemplate(getTrack(id), "queue", index))
    .join("");
  bindTrackActions(elements.queueList);
}

function trackTemplate(track, context, index = -1) {
  if (!track) return "";

  const analysis = track.analysis;
  const meta = analysis
    ? [
        `${formatSeconds(analysis.duration)}`,
        analysis.bpm ? `${analysis.bpm} BPM` : "BPM n/d",
        analysis.key ? (toCamelot(analysis.key) ?? `key ${analysis.key}`) : "key n/d",
        `energia ${Math.round(analysis.energy * 100)}%`,
        `in ${formatSeconds(analysis.cueIn)}`,
        `out ${formatSeconds(analysis.cueOut)}`,
        `intro ${formatSeconds(analysis.mixableIntro)}`
      ]
    : [statusLabel(track)];

  const isPlaying = state.playingTrackId === track.id;
  const isFocused = state.focusedTrackId === track.id;
  const isNext = context === "queue" && track.id === selectNextTrackId(selectionAnchorTrack());
  const editBtn = track.status === "ready"
    ? `<button data-action="focus" data-id="${track.id}" title="Modifica cue / griglia">✎</button>`
    : "";
  const queueActions = context === "queue"
    ? `
      ${editBtn}
      <button data-action="up" data-id="${track.id}" title="Su" ${index <= 0 ? "disabled" : ""}>↑</button>
      <button data-action="down" data-id="${track.id}" title="Giù" ${index >= state.queue.length - 1 ? "disabled" : ""}>↓</button>
      <button data-action="remove" data-id="${track.id}" title="Rimuovi">×</button>
    `
    : `
      ${editBtn}
      <button data-action="enqueue" data-id="${track.id}" title="Aggiungi">+</button>
      <button data-action="delete" data-id="${track.id}" title="Elimina dalla libreria">🗑</button>
    `;

  return `
    <div class="track ${isPlaying ? "playing" : ""} ${isFocused ? "focused" : ""} ${isNext ? "next-up" : ""}">
      <div>
        <h3>${escapeHtml(track.name)}</h3>
        <div class="track-meta">
          ${meta.map((item) => `<span class="pill">${escapeHtml(item)}</span>`).join("")}
        </div>
      </div>
      <div class="track-actions">${queueActions}</div>
    </div>
  `;
}

function bindTrackActions(root) {
  root.querySelectorAll("button[data-action]").forEach((button) => {
    button.addEventListener("click", () => {
      const action = button.dataset.action;
      const id = button.dataset.id;

      if (action === "enqueue" && id && !state.queue.includes(id)) state.queue.push(id);
      if (action === "remove" && id) state.queue = state.queue.filter((item) => item !== id);
      if (action === "delete" && id) removeTrackFromLibrary(id);
      if (action === "up" && id) moveQueueItem(id, -1);
      if (action === "down" && id) moveQueueItem(id, 1);
      if (action === "focus" && id) {
        state.focusedTrackId = id;
        renderScrubber();
      }

      render();
    });
  });
}

function moveQueueItem(id, delta) {
  const index = state.queue.indexOf(id);
  const nextIndex = index + delta;
  if (index < 0 || nextIndex < 0 || nextIndex >= state.queue.length) return;
  const next = [...state.queue];
  [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
  state.queue = next;
}

function setNowPlaying(track) {
  state.playingTrackId = track?.id ?? null;
  // Follow the playing track in the scrubber (unless the user is editing another).
  if (track) state.focusedTrackId = track.id;
  elements.nowTitle.textContent = track?.name ?? "Nessun brano";
  elements.nowMeta.textContent = track?.analysis
    ? formatTrackAnalysis(track.analysis)
    : "Carica una playlist per iniziare.";
  // New track on air: the next selection (and its plan) is recomputed before the
  // decks are drawn, and nothing from the previous pair is left scheduled.
  render();
}

// Stop playback and drop every piece of scheduled state: no half-planned next
// track, no stale debug plan, no marker from the previous pair.
function stopPlayback() {
  player.stop();
  state.playingTrackId = null;
  render();
}

function getTrack(id) {
  return state.tracks.find((track) => track.id === id);
}

function log(message) {
  const timestamp = new Date().toLocaleTimeString();
  elements.log.textContent = `[${timestamp}] ${message}\n${elements.log.textContent}`;
}

// Lightweight inspectable view of the decision in use (mix/entry/duration/curve/
// EQ + reasons) plus the alternative candidates. Hidden until there is a pair.
function updateDebugPanel(current, next, plan) {
  const panel = elements.mixDebugPanel;
  const out = elements.mixDebug;
  if (!panel || !out) return;
  const a = current?.analysis;
  const b = next?.analysis;
  if (!a || !b) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const candBlock = (analysis, kind, label) => {
    const list = analysis?.candidates?.[kind];
    if (!Array.isArray(list) || !list.length) return `<div class="dbg-row"><b>${label}</b> n/d (analisi legacy)</div>`;
    const items = list.slice(0, 3).map((c) =>
      `<li>${formatSeconds(c.t)} · ${Math.round((c.score ?? 0) * 100)}% — ${escapeHtml((c.reasons ?? []).join(", "))}</li>`
    ).join("");
    return `<div class="dbg-row"><b>${label}</b><ol>${items}</ol></div>`;
  };

  // The first block is the decision actually used; the candidates below are the
  // alternatives for context. Manual overrides are marked explicitly, and the
  // reasons explain the automatic choices.
  const chosenBlock = () => {
    if (!plan) return `<div class="dbg-row"><b>Decisione in uso</b> n/d</div>`;
    const from = plan.manualMix ? "manuale" : "automatico";
    const to = plan.manualEntry ? "manuale" : "automatico";
    return `<div class="dbg-row"><b>Decisione in uso</b><ul>
        <li>mix ${formatSeconds(plan.fromMixPoint)} (${from}) → entry ${formatSeconds(plan.toEntryPoint)} (${to})</li>
        <li>durata ${formatSeconds(plan.durationSeconds)} (${plan.durationBeats} beat, cap ${formatSeconds(plan.crossfadeCap)})</li>
        <li>curva ${plan.curve} · beatmatch ${plan.beatmatch ? "sì" : "no"} · EQ ${plan.eqStrategy}</li>
        <li>${escapeHtml(plan.reasons.join(" · "))}</li>
      </ul></div>`;
  };

  out.innerHTML = `
    ${chosenBlock()}
    <div class="dbg-track">Uscente: ${escapeHtml(current.name)}</div>
    ${candBlock(a, "mixPoint", "Mix point (uscente)")}
    ${candBlock(a, "cueOut", "Cue out (uscente)")}
    <div class="dbg-track">Entrante: ${escapeHtml(next.name)}</div>
    ${candBlock(b, "entryPoint", "Entry point (entrante)")}
    ${candBlock(b, "cueIn", "Cue in (entrante)")}
  `;
}

function statusLabel(track) {
  if (track.status === "pending") return "in attesa";
  if (track.status === "analyzing") return "analisi...";
  if (track.status === "error") return `errore: ${track.error}`;
  return "n/d";
}

function formatTrackAnalysis(analysis) {
  return [
    analysis.bpm ? `${analysis.bpm} BPM` : "BPM n/d",
    analysis.key ? (toCamelot(analysis.key) ?? `key ${analysis.key}`) : "key n/d",
    `energia ${Math.round(analysis.energy * 100)}%`,
    `cue ${formatSeconds(analysis.cueIn)}-${formatSeconds(analysis.cueOut)}`,
    `conf ${Math.round((analysis.bpmConfidence ?? 0) * 100)}%`
  ].join(" | ");
}

function formatSeconds(value) {
  if (!Number.isFinite(value)) return "0:00";
  const seconds = Math.max(0, Math.round(value));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function stripExtension(name) {
  return name.replace(/\.[^.]+$/, "");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// --- MIDI control (Web MIDI + learn) ---
const MIDI_ACTIONS = [
  { key: "start", label: "Start", kind: "trigger" },
  { key: "stop", label: "Stop", kind: "trigger" },
  { key: "skip", label: "Skip mix", kind: "trigger" },
  { key: "order", label: "Ordina set", kind: "trigger" },
  { key: "crossfade", label: "Crossfade (durata)", kind: "knob" },
  { key: "tolerance", label: "Tolleranza", kind: "knob" },
  { key: "xfader", label: "Crossfader manuale", kind: "knob" },
  { key: "eqLow", label: "EQ Bassi", kind: "knob" },
  { key: "eqMid", label: "EQ Medi", kind: "knob" },
  { key: "eqHigh", label: "EQ Alti", kind: "knob" },
  { key: "jog", label: "Jog (nudge)", kind: "relative" }
];

// Map a 0..127 EQ knob to dB: centre (64) = 0, full left = -26, full right = +6.
function eqKnobToDb(value) {
  return value <= 64 ? (value / 64 - 1) * 26 : ((value - 64) / 63) * 6;
}

let midiBindings = {};
try {
  midiBindings = JSON.parse(localStorage.getItem("midiBindings") || "{}");
} catch {
  midiBindings = {};
}
let midiLearn = null;

function saveMidiBindings() {
  localStorage.setItem("midiBindings", JSON.stringify(midiBindings));
}

function renderMidiMap() {
  elements.midiMap.innerHTML = MIDI_ACTIONS.map((action) => {
    const bound = midiBindings[action.key];
    const learning = midiLearn === action.key;
    const status = learning ? "premi un controllo…" : bound ?? "non assegnato";
    return `
      <div class="midi-row ${learning ? "learning" : ""}">
        <span class="midi-label">${action.label}</span>
        <span class="midi-bound">${escapeHtml(status)}</span>
        <button data-midi-learn="${action.key}">${learning ? "…" : "Learn"}</button>
        <button data-midi-clear="${action.key}" ${bound ? "" : "disabled"}>×</button>
      </div>
    `;
  }).join("");

  elements.midiMap.querySelectorAll("button[data-midi-learn]").forEach((button) => {
    button.addEventListener("click", () => {
      midiLearn = midiLearn === button.dataset.midiLearn ? null : button.dataset.midiLearn;
      renderMidiMap();
    });
  });
  elements.midiMap.querySelectorAll("button[data-midi-clear]").forEach((button) => {
    button.addEventListener("click", () => {
      delete midiBindings[button.dataset.midiClear];
      saveMidiBindings();
      renderMidiMap();
    });
  });
}

function handleMidiMessage(event) {
  const message = describeMessage(event.data);
  if (!message) return;

  if (midiLearn) {
    if (message.kind === "noteoff") return; // bind to the press, not the release
    midiBindings[midiLearn] = message.id;
    saveMidiBindings();
    log(`MIDI: "${midiLearn}" assegnato a ${message.label}`);
    midiLearn = null;
    renderMidiMap();
    return;
  }

  for (const [key, id] of Object.entries(midiBindings)) {
    if (id !== message.id) continue;
    dispatchMidiAction(key, message);
  }
}

function dispatchMidiAction(key, message) {
  if (message.kind === "note") {
    if (key === "start") elements.startBtn.click();
    if (key === "stop") elements.stopBtn.click();
    if (key === "skip") elements.skipBtn.click();
    if (key === "order") elements.autoOrderBtn.click();
  }
  if (message.kind === "cc") {
    const norm = message.value / 127;
    if (key === "crossfade") {
      elements.crossfadeInput.value = String(Math.round(4 + norm * (96 - 4)));
      elements.crossfadeInput.dispatchEvent(new Event("change"));
    }
    if (key === "tolerance") {
      elements.tempoTolInput.value = (0.02 + norm * (0.12 - 0.02)).toFixed(2);
      elements.tempoTolInput.dispatchEvent(new Event("input"));
    }
    if (key === "xfader") player.setManualCrossfade(norm);
    if (key === "eqLow") player.setManualEq("low", eqKnobToDb(message.value));
    if (key === "eqMid") player.setManualEq("mid", eqKnobToDb(message.value));
    if (key === "eqHigh") player.setManualEq("high", eqKnobToDb(message.value));
    if (key === "jog") {
      // Relative encoder: 1..63 = forward, 65..127 = backward (two's complement).
      const delta = message.value < 64 ? message.value : message.value - 128;
      player.nudge(delta * 0.002);
    }
  }
}

renderMidiMap();
initMidi({
  onMessage: handleMidiMessage,
  onStatus: (text) => {
    elements.midiStatus.textContent = text;
  }
});

render();
restoreLibrary();

// Minimal inspection handle for debugging and automated UI tests: the same
// player/state the app uses, plus the decision builder so a test can assert the
// markers and the engine read one and the same plan.
window.__par8dj = {
  player,
  state,
  elements,
  planForPair,
  mixSettings,
  render,
  selectNextTrackId: (track, options) => selectNextTrackId(track ?? selectionAnchorTrack(), options),
  refreshMixDebugPanel
};
