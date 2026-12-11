// Average N sub-frame passes into one motion-blurred frame sequence (180-degree shutter look).
// The headless ffmpeg bundled with Remotion has no mix/blend/overlay filters, so the averaging is
// done in Node on decoded RGBA buffers. Deterministic: integer accumulation with round-half-up and
// a fixed divisor, so the same N passes always produce the identical output.
import {decodePng, encodePng} from './png-codec.mjs';

/**
 * Average same-size RGBA images. `passes` is an array of PNG Buffers for one frame, one per sub-frame.
 * Returns a PNG Buffer of the averaged frame.
 */
export const averagePasses = (passes) => {
  if (!passes.length) throw new Error('averagePasses: no passes');
  const first = decodePng(passes[0]);
  const {width, height, data: base} = first;
  const n = passes.length;
  // Accumulate in 32-bit to avoid 8-bit overflow; add the remaining passes into the first image's buffer.
  const acc = new Uint32Array(base.length);
  for (let i = 0; i < base.length; i++) acc[i] = base[i];
  for (let p = 1; p < n; p++) {
    const img = decodePng(passes[p]);
    if (img.width !== width || img.height !== height) {
      throw new Error(`averagePasses: pass ${p} is ${img.width}x${img.height}, expected ${width}x${height}`);
    }
    const d = img.data;
    for (let i = 0; i < acc.length; i++) acc[i] += d[i];
  }
  // Round to nearest (half up) rather than truncating, so a 2-pass average of 0/1 stays correct.
  const out = Buffer.alloc(base.length);
  const half = n >> 1;
  for (let i = 0; i < acc.length; i++) out[i] = ((acc[i] + half) / n) & 0xff;
  return encodePng({width, height, data: out});
};
