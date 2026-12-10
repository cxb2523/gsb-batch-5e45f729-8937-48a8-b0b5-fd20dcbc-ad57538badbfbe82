import * as Tone from 'tone';
import { NOTE_BY_INDEX } from './keyboard';

let polySynth: Tone.PolySynth | null = null;
let reverb: Tone.Reverb | null = null;
let audioInitialized = false;
let initializing: Promise<void> | null = null;

// Notes currently sustaining. Guards against re-triggering the same pitch while
// it is already held (keyboard key repeat, two fingers on the same zone).
const heldNotes = new Set<string>();

const KEYS = NOTE_BY_INDEX;

export const scales = {
  'C Major Chord': ['C2', 'E2', 'G2', 'A2', 'C3', 'G3', 'A3', 'C4', 'E4'],
  'C Major Scale': ['C2', 'D2', 'E2', 'F2', 'G2', 'A2', 'B2', 'C3', 'D3'],
  'Pentatonic':    ['C2', 'D2', 'E2', 'G2', 'A2', 'C3', 'D3', 'E3', 'G3'],
  'Harmonic Minor':['C2', 'D2', 'Eb2', 'F2', 'G2', 'Ab2', 'B2', 'C3', 'D3'],
  'Blues':         ['C2', 'Eb2', 'F2', 'F#2', 'G2', 'Bb2', 'C3', 'Eb3', 'F3'],
};

export type ScaleName = keyof typeof scales;

let currentScale: Record<string, string> = {};

function buildScaleMap(scaleName: ScaleName): Record<string, string> {
  const notes = scales[scaleName];
  const scaleMap: Record<string, string> = {};
  KEYS.forEach((key, index) => {
    scaleMap[key] = notes[index];
  });
  return scaleMap;
}

currentScale = buildScaleMap('C Major Scale');

async function initializeAudio() {
  if (audioInitialized) return;
  if (initializing) return initializing;

  initializing = (async () => {
    await Tone.start();
    reverb = new Tone.Reverb(0.7).toDestination();
    polySynth = new Tone.PolySynth(Tone.Synth, {
      volume: 10,
    }).connect(reverb);
    audioInitialized = true;
    console.log('Audio context started and initialized.');
  })();

  try {
    await initializing;
  } finally {
    initializing = null;
  }
}

function stopAllSound() {
  heldNotes.clear();
  if (!audioInitialized || !polySynth) return;
  try {
    polySynth.releaseAll(Tone.now());
  } catch (error) {
    console.warn('Failed to release all notes:', error);
  }
}

export const audioManager = {
  start: initializeAudio,
  setScale: (scaleName: ScaleName) => {
    currentScale = buildScaleMap(scaleName);
  },
  setCustomScale: (notes: string[]) => {
    const scaleMap: Record<string, string> = {};
    KEYS.forEach((key, index) => {
      scaleMap[key] = notes[index];
    });
    currentScale = scaleMap;
  },
  playNote: (key: string) => {
    if (!audioInitialized || !polySynth) return;
    const note = currentScale[key];
    if (!note || heldNotes.has(note)) return;
    heldNotes.add(note);
    polySynth.triggerAttack(note, Tone.now());
  },
  releaseNote: (key: string) => {
    if (!audioInitialized || !polySynth) return;
    const note = currentScale[key];
    if (!note || !heldNotes.has(note)) return;
    heldNotes.delete(note);
    polySynth.triggerRelease(note, Tone.now());
  },
  releaseAll: stopAllSound,
  isInitialized: () => audioInitialized,
};
