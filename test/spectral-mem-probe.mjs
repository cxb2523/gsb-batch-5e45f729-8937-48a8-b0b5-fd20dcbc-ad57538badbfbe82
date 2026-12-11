// Standalone A4 memory-scaling probe (NOT a node:test file, so `npm test` does
// not run it). Runs the chunked noise reducer on a synthetic signal of the
// requested duration with chunks generated on the fly (no duration-sized buffer
// or WAV file) and prints one JSON line with peak memory and timing.
//
//   node test/spectral-mem-probe.mjs 10   # 10 minutes
//   node test/spectral-mem-probe.mjs 60   # 60 minutes
//
// Invariant: peak RSS / array-buffer high-water mark stays roughly flat when the
// duration grows 6× (the old whole-file read path grew ~8 MB per second of mono
// float32, i.e. hundreds of MB per hour).
import * as dsp from '../server/features/spectral-dsp.js';

const minutes = +(process.argv[2] || 10);
const SR = 48000;
const totalFrames = Math.round(minutes * 60 * SR);

// A noise-print-like power profile (the driver only needs per-bin power).
const profile = {
  version: 1, sampleRate: SR, fftSize: 2048, frames: 100, start: 0, end: 1, rmsDbfs: -26,
  channels: [Float64Array.from({ length: 1025 }, (_, k) => 1e-4 * (1 + 0.5 * Math.sin(k / 17)))],
};

let seed = 1234567;
const lcg = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 - 0.5; };

const samples = [];
const sampler = setInterval(() => {
  const m = process.memoryUsage();
  samples.push({ rss: m.rss, ab: m.arrayBuffers });
}, 100);
// The DSP pass is synchronous between chunk boundaries and can starve the
// timer phase, so also sample the high-water mark from inside the chunk
// callbacks (each block is a real allocation/processing point).
let maxRssCb = 0, maxAbCb = 0;
const sampleNow = () => {
  const m = process.memoryUsage();
  if (m.rss > maxRssCb) maxRssCb = m.rss;
  if (m.arrayBuffers > maxAbCb) maxAbCb = m.arrayBuffers;
};

const t0 = Date.now();
let written = 0;
const stats = await dsp.reduceNoiseChunked({
  sr: SR, profile, params: { reductionDb: 18, sensitivity: 5, smoothing: 0.5 },
  channelCount: 1, totalFrames, chunkFrames: 65536,
  readChunk: (f0, nf) => {
    const a = new Float32Array(nf);
    for (let i = 0; i < nf; i++) {
      a[i] = 0.05 * lcg() + 0.15 * Math.sin((2 * Math.PI * 1000 * (f0 + i)) / SR);
    }
    sampleNow();
    return [a];
  },
  writeChunk: (f0, chs, count) => { written += count; sampleNow(); },
});
clearInterval(sampler);
sampleNow();

const timerMaxRss = samples.length ? Math.max(...samples.map((s) => s.rss)) : 0;
const timerMaxAb = samples.length ? Math.max(...samples.map((s) => s.ab)) : 0;
const maxRss = Math.max(maxRssCb, timerMaxRss);
const maxAb = Math.max(maxAbCb, timerMaxAb);
console.log(JSON.stringify({
  minutes, totalFrames, written, ms: Date.now() - t0,
  framesProcessed: stats.framesProcessed,
  maxRssMB: +(maxRss / 1e6).toFixed(1),
  maxArrayBuffersMB: +(maxAb / 1e6).toFixed(1),
  finalRssMB: +(process.memoryUsage().rss / 1e6).toFixed(1),
}));
process.exit(0);
