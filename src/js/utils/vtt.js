export const MAX_VTT_BYTES = 5 * 1024 * 1024;

// live subtitle cache limits
export const MAX_SUBTITLE_CUES = 20000;
export const LIVE_CUE_RETENTION_SECONDS = 300;

const MAX_VTT_CUES = 20000;
const MAX_VTT_CUE_TEXT_LENGTH = 16 * 1024;

// drop cues that ended before the cutoff, cues are stored roughly in time order
export const pruneExpiredCues = (cues, cutoff) => {
  let firstValid = 0;

  while (firstValid < cues.length && cues[firstValid].endTime < cutoff) {
    firstValid++;
  }

  if (firstValid > 0) {
    cues.splice(0, firstValid);
  }

  return cues;
};

export const addVttCue = (cues, cue) => {
  if (cues.length >= MAX_VTT_CUES) {
    const error = new Error(`VTT exceeds ${MAX_VTT_CUES} cues`);
    error.name = 'VttLimitError';
    throw error;
  }

  if (cue.text.length > MAX_VTT_CUE_TEXT_LENGTH) {
    const error = new Error(`VTT cue text exceeds ${MAX_VTT_CUE_TEXT_LENGTH} characters`);
    error.name = 'VttLimitError';
    throw error;
  }

  cues.push(cue);
};
