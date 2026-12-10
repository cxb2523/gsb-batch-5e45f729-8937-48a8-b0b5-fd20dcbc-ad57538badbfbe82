/**
 * Single source of truth for the nine playable positions.
 *
 * Both input paths (keyboard and touch) address keys by their numeric index so
 * highlighting, judgment and audio can never disagree about which key fired.
 */
export const KEY_COUNT = 9;

export const KEY_CODES = [
  'KeyA',
  'KeyS',
  'KeyD',
  'KeyF',
  'Space',
  'KeyJ',
  'KeyK',
  'KeyL',
  'Semicolon',
] as const;

export const KEY_LABELS = ['A', 'S', 'D', 'F', 'SPACE', 'J', 'K', 'L', ';'] as const;

// Note names used by the audio manager for each index.
export const NOTE_BY_INDEX: readonly string[] = ['a', 's', 'd', 'f', ' ', 'j', 'k', 'l', ';'];

export const INDEX_BY_CODE: Readonly<Record<string, number>> = Object.fromEntries(
  KEY_CODES.map((code, index) => [code, index]),
);

export const CODE_BY_INDEX: readonly string[] = KEY_CODES;

export const ZERO_STATE = (): number[] => new Array(KEY_COUNT).fill(0);
