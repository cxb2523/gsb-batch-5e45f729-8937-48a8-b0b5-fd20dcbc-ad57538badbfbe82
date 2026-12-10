import { createRuntime } from '../runtime.js';
import { PRESETS } from '../presets.js';

const blank = (width = 64, height = 48) => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

export function source(name, color, width = 23, height = 11) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#ffffff';
  context.fillRect(1, 1, 3, 3);
  context.fillStyle = '#00f0ff';
  context.fillRect(width - 4, height - 3, 2, 2);
  return canvas;
}

const pixels = canvas => Array.from(canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data);
const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
const nonBlank = canvas => pixels(canvas).some(Boolean);
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const settleFrames = async (count = 2) => { for (let index = 0; index < count; index++) await frame(); };

window.runtimeFixture = {
  blank, pixels, nonBlank, same, settleFrames,
  sources: {
    red: source('red', '#ff4040'),
    blue: source('blue', '#3030ff'),
    green: source('green', '#40ff40'),
  },

  /** Only the newest request for one canvas takes effect; the rest end with AbortError. */
  async latestWins() {
    const runtime = createRuntime();
    const output = blank();
    try {
      const order = ['red', 'blue', 'red', 'blue', 'red'];
      const settled = await Promise.all(order.map((name, index) => runtime.render({
        source: this.sources[name], output, width: 64, height: 48, sourceVersion: index,
      }).then(() => 'resolved', error => error.name)));
      await settleFrames();
      const expected = blank();
      const reference = createRuntime();
      await reference.render({
        source: this.sources['red'], output: expected, width: 64, height: 48, sourceVersion: order.length - 1,
      });
      reference.dispose();
      return {
        outcomes: settled,
        paintsMatchLatest: same(pixels(output), pixels(expected)),
        queued: runtime.stats.queued,
      };
    } finally { runtime.dispose(); }
  },

  /** An aborted or superseded job must end immediately and never paint its output. */
  async cancelBeforePaint() {
    const runtime = createRuntime();
    const output = blank();
    try {
      const controller = new AbortController();
      const job = runtime.render({
        source: this.sources.red, output, width: 64, height: 48, sourceVersion: 1, signal: controller.signal,
      }).then(() => 'resolved', error => error.name);
      controller.abort();
      const outcome = await job;
      await settleFrames();
      const untouched = !nonBlank(output);
      // A later request on the same canvas still renders normally.
      await runtime.render({ source: this.sources.blue, output, width: 64, height: 48, sourceVersion: 2 });
      return { outcome, untouched, reopens: nonBlank(output), queued: runtime.stats.queued };
    } finally { runtime.dispose(); }
  },

  /** A pre-aborted request still supersedes the request it replaces. */
  async preAbortedSupersedes() {
    const runtime = createRuntime();
    const output = blank();
    try {
      const first = runtime.render({
        source: this.sources.red, output, width: 64, height: 48, sourceVersion: 1,
      }).then(() => 'resolved', error => error.name);
      const controller = new AbortController();
      controller.abort();
      const second = runtime.render({
        source: this.sources.blue, output, width: 64, height: 48, sourceVersion: 2, signal: controller.signal,
      }).then(() => 'resolved', error => error.name);
      const [a, b] = await Promise.all([first, second]);
      await settleFrames();
      return { first: a, second: b, servedNewest: nonBlank(output), queued: runtime.stats.queued };
    } finally { runtime.dispose(); }
  },

  /** An invalid newer request also supersedes, so the older pending paint never lands. */
  async invalidSupersedes() {
    const runtime = createRuntime();
    const output = blank();
    try {
      const first = runtime.render({
        source: this.sources.red, output, width: 64, height: 48, sourceVersion: 1,
      }).then(() => 'resolved', error => error.name);
      const second = runtime.render({
        source: this.sources.blue, output, width: 64, height: 48, sourceVersion: 2, preset: 'nope',
      }).then(() => 'resolved', error => error.name);
      const [a, b] = await Promise.all([first, second]);
      await settleFrames();
      return { first: a, second: b, staleSuppressed: !nonBlank(output), queued: runtime.stats.queued };
    } finally { runtime.dispose(); }
  },

  /** Settings-only updates repaint but never re-upload the source texture. */
  async settingsReuseUpload() {
    const runtime = createRuntime();
    const output = blank();
    try {
      await runtime.render({ source: this.sources.red, output, width: 64, height: 48, sourceVersion: 1 });
      const initial = pixels(output);
      const uploads = runtime.stats.sourceUploads;
      await runtime.render({
        source: this.sources.red, output, width: 64, height: 48, sourceVersion: 1,
        settings: { exposure: 1.33, beam: 0.31 },
      });
      const tuned = pixels(output);
      const uploadsAfterTuning = runtime.stats.sourceUploads;
      await runtime.render({ source: this.sources.blue, output, width: 64, height: 48, sourceVersion: 2 });
      return {
        uploadsAfterTuning: uploadsAfterTuning - uploads,
        uploadsAfterImage: runtime.stats.sourceUploads - uploadsAfterTuning,
        repainted: !same(initial, tuned),
      };
    } finally { runtime.dispose(); }
  },

  /** Mixed rapid switching with closes: final frames equal the last request; closed canvases stay blank. */
  async mixedSwitchAndClose({ steps = 240, canvases = 6 } = {}) {
    let seed = 5;
    const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const names = ['red', 'blue', 'green'];
    const runtime = createRuntime({ frameBudget: 4 });
    const outputs = Array.from({ length: canvases }, () => blank());
    const open = new Set(outputs.map((_, index) => index));
    const last = new Map();
    const errors = [];
    const version = { value: 0 };
    try {
      for (let step = 0; step < steps; step++) {
        const index = Math.floor(random() * canvases);
        if (random() < 0.16) {
          // Close: abort any queued work and stop requesting this canvas.
          open.delete(index);
          outputs[index].getContext('2d').clearRect(0, 0, 64, 48);
          continue;
        }
        open.add(index);
        const name = names[Math.floor(random() * names.length)];
        last.set(index, name);
        runtime.render({
          source: this.sources[name], output: outputs[index], width: 64, height: 48,
          sourceVersion: version.value += 1, settings: { exposure: 0.9, beam: 0.2 },
        }).catch(error => { if (error.name !== 'AbortError') errors.push(error.message); });
        if (step % 4 === 0) await frame();
      }
      // Give every open canvas one final, awaited request.
      for (const index of open) {
        const name = last.get(index) ?? 'red';
        await runtime.render({
          source: this.sources[name], output: outputs[index], width: 64, height: 48,
          sourceVersion: version.value += 1, settings: { exposure: 1.11, beam: 0.24 },
        });
      }
      await settleFrames();
      const verdict = [];
      for (let index = 0; index < canvases; index++) {
        if (!open.has(index)) { verdict.push({ index, open: false, blank: !nonBlank(outputs[index]) }); continue; }
        const name = last.get(index) ?? 'red';
        const oracle = blank();
        const reference = createRuntime();
        await reference.render({
          source: this.sources[name], output: oracle, width: 64, height: 48,
          sourceVersion: 1, settings: { exposure: 1.11, beam: 0.24 },
        });
        reference.dispose();
        verdict.push({ index, open: true, match: same(pixels(outputs[index]), pixels(oracle)) });
      }
      return { verdict, errors, queued: runtime.stats.queued };
    } finally { runtime.dispose(); }
  },

  /** Repeated work grows linearly and retained caches stay inside their budgets. */
  async linearWork({ cycles = 120 } = {}) {
    const runtime = createRuntime({
      frameBudget: 100,
      imageBytes: 23 * 11 * 4 * 2,
      cacheBytes: 64 * 48 * 4 * 3,
      targetBytes: 64 * 48 * 8 * 3,
      sourceBytes: 23 * 11 * 4 * 2,
    });
    const outputs = [blank(), blank(), blank()];
    const names = ['red', 'blue', 'green'];
    const run = async count => {
      const start = { ...runtime.stats };
      for (let index = 0; index < count; index++) {
        const slot = index % outputs.length;
        await runtime.render({
          source: this.sources[names[(index + 1) % names.length]], output: outputs[slot],
          width: 64, height: 48, sourceVersion: index,
          settings: { exposure: 0.8 + (index % 7) * 0.05, beam: 0.2 + (index % 5) * 0.02 },
        });
      }
      const end = runtime.stats;
      return {
        renders: end.renders - start.renders,
        draws: end.drawCalls - start.drawCalls,
        uploads: end.sourceUploads - start.sourceUploads,
        allocations: end.targetAllocations - start.targetAllocations,
        cacheBytes: end.cacheBytes, targetBytes: end.targetBytes, sourceBytes: end.sourceBytes,
        imageBytes: end.imageBytes, queued: end.queued,
      };
    };
    try {
      const first = await run(cycles);
      const second = await run(cycles);
      const limits = { cacheBytes: 64 * 48 * 4 * 3, targetBytes: 64 * 48 * 8 * 3, sourceBytes: 23 * 11 * 4 * 2, imageBytes: 23 * 11 * 4 * 2 };
      const within = Object.entries(limits).every(([key, limit]) => second[key] <= limit);
      const linear = second.renders === first.renders && second.draws === first.draws &&
        second.uploads === first.uploads && second.allocations <= first.allocations;
      return { first, second, within, linear };
    } finally { runtime.dispose(); }
  },

  /** Disposing cancels every queued job; nothing is left pending or reported as an error. */
  async disposeCancels() {
    const runtime = createRuntime();
    const outputs = Array.from({ length: 8 }, () => blank());
    const jobs = outputs.map((output, index) => runtime.render({
      source: this.sources.red, output, width: 64, height: 48, sourceVersion: index,
    }).then(() => 'resolved', error => error.name));
    runtime.dispose();
    const outcomes = await Promise.all(jobs);
    await settleFrames();
    return {
      outcomes, disposed: runtime.stats.disposed, queued: runtime.stats.queued,
      allBlank: outputs.every(output => !nonBlank(output)),
    };
  },

  presets: Object.keys(PRESETS),
};
