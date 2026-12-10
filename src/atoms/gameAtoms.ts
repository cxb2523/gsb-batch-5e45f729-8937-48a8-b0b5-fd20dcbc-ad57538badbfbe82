import { atom } from 'jotai';
import { type ScaleName } from '../lib/audio';

// --- Types ---
export type Screen = 'levelSelect' | 'game' | 'result';

export interface Level {
  name: string;
  patterns: number[][];
  ranks: number[];
}

export interface LevelIndexInfo {
  id: number;
  name: string;
  file: string;
}

// --- Atoms ---

// Controls which screen is currently visible
export const screenAtom = atom<Screen>('levelSelect');

// Asynchronously fetches and holds the list of all available levels
export const levelIndexAtom = atom(async () => {
  const response = await fetch('/levels/index.json');
  if (!response.ok) {
    throw new Error('Failed to fetch level index');
  }
  return response.json() as Promise<LevelIndexInfo[]>;
});

// Synchronous mirror of the level index, published once the async atom resolves.
// Screens that are rendered without a Suspense boundary (result screen) read this.
export const levelIndexDataAtom = atom<LevelIndexInfo[] | null>(null);

// Controls the currently selected musical scale
export const scaleAtom = atom<ScaleName | 'Custom'>('C Major Scale');

// Holds the info for the level the user has selected
export const selectedLevelInfoAtom = atom<LevelIndexInfo | null>(null);

// Holds the index of the current level being played
export const currentLevelIndexAtom = atom<number>(-1);

// Synchronous snapshot of the loaded level data.
// Input handling, judgment, the timer and the result screen all read this atom,
// so they can never observe a half-loaded or stale level.
export const levelDataAtom = atom<Level | null>(null);

// Set when a level failed to load; keeps the game screen from silently freezing.
export const levelErrorAtom = atom<string | null>(null);

// Represents the player's current key presses [A, S, D, F, Space, J, K, L, ;].
// This is the ONLY pressed-state source: highlight, judgment and audio all derive
// from it, so touch and keyboard can never disagree.
export const playerStateAtom = atom<number[]>([0, 0, 0, 0, 0, 0, 0, 0, 0]);

// The current step/pattern the player is on within a level
export const currentStepAtom = atom<number>(0);

// Tracks the start time of the game (in milliseconds). 0 means "not started yet";
// it is set from the first accepted input of a session.
export const startTimeAtom = atom<number>(0);

// Holds the final time when a level is completed
export const finalTimeAtom = atom<number>(0);
