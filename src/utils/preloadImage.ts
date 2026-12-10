interface CacheEntry {
  /** Owners currently holding this URL: an entry is cancelled only when the last owner leaves. */
  adopters: number;
  image: HTMLImageElement;
  /** Successfully resolved images stay cached forever so a URL is never downloaded twice. */
  settled: boolean;
}

const cache = new Map<string, CacheEntry>();

export interface PreloadHandle {
  cancel: () => void;
}

/**
 * Loads an image once per URL and keeps resolved images in a module-level
 * cache, so repeated hovers never trigger another download. Every caller
 * adopts the URL and must release it through the returned handle; an
 * in-flight load is only cancelled once its last adopter leaves (e.g. a
 * superseded source being torn down while another owner still needs the
 * same sprite).
 */
export function preloadImage(url: string): PreloadHandle {
  let entry = cache.get(url);

  if (!entry) {
    const image = new Image();

    entry = { adopters: 0, image, settled: false };

    image.onload = (): void => {
      const current = cache.get(url);

      if (current) {
        current.settled = true;
      }
    };
    image.onerror = (): void => {
      // Drop failed loads so a later hover can retry instead of inheriting
      // a permanently broken entry.
      cache.delete(url);
    };
    image.src = url;

    cache.set(url, entry);
  }

  entry.adopters += 1;

  let adopted = true;

  return {
    cancel(): void {
      if (!adopted) {
        return;
      }

      adopted = false;

      const current = cache.get(url);

      if (!current) {
        return;
      }

      current.adopters -= 1;

      if (current.adopters > 0 || current.settled) {
        return;
      }

      // Nobody owns this in-flight download anymore: abort it so superseded
      // sources cannot accumulate loads across rapid source switches.
      current.image.onload = null;
      current.image.onerror = null;
      current.image.src = '';
      cache.delete(url);
    },
  };
}

/** Test-only: drops every cached image between test cases. */
export function resetImagePreloadCache(): void {
  cache.clear();
}
