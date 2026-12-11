// The four delivery aspect ratios. One timeline renders in all four; every composition below
// shares the same fps/frame count, so a given frame number means the same moment in every format.
// Dimensions follow the code-animations harness convention (1080 on the short edge).
export type FormatId = '16x9' | '9x16' | '4x5' | '1x1';

export type Format = {
  id: FormatId;
  width: number;
  height: number;
  /** width / height, the exact number used for the camera projection and width-fraction type layout */
  aspect: number;
};

export const FORMATS: Format[] = [
  {id: '16x9', width: 1920, height: 1080, aspect: 16 / 9},
  {id: '9x16', width: 1080, height: 1920, aspect: 9 / 16},
  {id: '4x5', width: 1080, height: 1350, aspect: 4 / 5},
  {id: '1x1', width: 1080, height: 1080, aspect: 1},
];

export const isFormatId = (s: string): s is FormatId => FORMATS.some((f) => f.id === s);

export const getFormat = (id: FormatId): Format => {
  const f = FORMATS.find((x) => x.id === id);
  if (!f) throw new Error(`unknown format ${id}; expected one of ${FORMATS.map((x) => x.id).join(', ')}`);
  return f;
};
