import type { Level } from '../atoms/gameAtoms';

const levelCache = new Map<string, Level>();
const inFlight = new Map<string, Promise<Level>>();

/**
 * Fetches a level file, memoising both completed results and in-flight requests.
 * Re-entering the same level (restart, repeated level switching) never re-fetches,
 * which keeps input-to-feedback latency flat instead of growing with retries.
 */
export function loadLevel(file: string): Promise<Level> {
  const cached = levelCache.get(file);
  if (cached) {
    return Promise.resolve(cached);
  }

  const pending = inFlight.get(file);
  if (pending) {
    return pending;
  }

  const request = fetch(`/levels/${file}`)
    .then((response) => {
      if (!response.ok) {
        throw new Error(`Failed to fetch level: ${response.statusText}`);
      }
      return response.json() as Promise<Level>;
    })
    .then((levelData) => {
      if (!levelData.patterns || !levelData.ranks) {
        throw new Error('Invalid level data format');
      }
      levelCache.set(file, levelData);
      return levelData;
    })
    .finally(() => {
      inFlight.delete(file);
    });

  inFlight.set(file, request);
  return request;
}

export function getCachedLevel(file: string): Level | undefined {
  return levelCache.get(file);
}
