import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { preloadImage, resetImagePreloadCache } from '../preloadImage';

class MockImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  src = '';

  load(): void {
    this.onload?.();
  }

  fail(): void {
    this.onerror?.();
  }
}

describe('preloadImage', () => {
  let images: MockImage[];

  beforeEach(() => {
    images = [];
    resetImagePreloadCache();
    vi.stubGlobal(
      'Image',
      vi.fn(() => {
        const image = new MockImage();
        images.push(image);
        return image;
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetImagePreloadCache();
  });

  it('creates a single image and assigns the url once', () => {
    preloadImage('sprite-a.jpg');

    expect(images).toHaveLength(1);
    expect(images[0].src).toBe('sprite-a.jpg');
  });

  it('reuses an in-flight load instead of downloading the same url twice', () => {
    const first = preloadImage('sprite-a.jpg');
    const second = preloadImage('sprite-a.jpg');

    expect(images).toHaveLength(1);

    first.cancel();

    // The shared load stays alive while at least one adopter owns it.
    expect(images[0].src).toBe('sprite-a.jpg');

    second.cancel();

    expect(images[0].src).toBe('');
  });

  it('cancels an in-flight load when its last adopter leaves', () => {
    const handle = preloadImage('sprite-a.jpg');

    handle.cancel();

    expect(images[0].src).toBe('');
    expect(images[0].onload).toBeNull();
    expect(images[0].onerror).toBeNull();
  });

  it('keeps a resolved image cached and never loads the url again', () => {
    const handle = preloadImage('sprite-a.jpg');
    images[0].load();
    handle.cancel();

    preloadImage('sprite-a.jpg');
    preloadImage('sprite-a.jpg');

    expect(images).toHaveLength(1);
  });

  it('evicts a failed load so a later owner can retry once', () => {
    const handle = preloadImage('sprite-a.jpg');
    images[0].fail();
    handle.cancel();

    preloadImage('sprite-a.jpg');

    expect(images).toHaveLength(2);
    expect(images[1].src).toBe('sprite-a.jpg');
  });

  it('cancelling twice is a no-op', () => {
    const handle = preloadImage('sprite-a.jpg');

    handle.cancel();
    handle.cancel();

    expect(images[0].src).toBe('');
  });
});
