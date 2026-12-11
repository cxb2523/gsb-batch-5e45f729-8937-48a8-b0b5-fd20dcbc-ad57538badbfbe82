// Worker-thread job management for the spectral feature: bounded concurrency,
// first-class cooperative cancellation and resource-lifecycle helpers.
//
// Every spectral job gets a fresh short-lived Worker (the DSP modules keep
// per-process FFT caches; a fresh worker is a clean isolation boundary).
// Cancellation is cooperative: the worker answers a {type:'cancel'} message by
// flipping its token, which the chunked denoise loop and the STFT frame loops
// poll. When the worker unwinds, all synchronous file handles in runJob's
// finally blocks are closed before the failure result is posted, so the caller
// can delete the temp output immediately — even on Windows, where an open
// handle makes unlink fail with EBUSY/EPERM. A queued job that is cancelled
// never starts a worker; a running job that does not unwind within the backstop
// is terminated as a last resort (its handles are released by thread teardown
// and removeTempFile retries the unlink).
import { Worker } from 'node:worker_threads';
import fs from 'node:fs/promises';
import os from 'node:os';
import { OpError, newId } from '../ops.js';

const WORKER_URL = new URL('./spectral-worker.js', import.meta.url);
const DEFAULT_MAX_WORKERS = Math.max(2, Math.min(4, os.cpus().length - 1));
const CANCEL_BACKSTOP_MS = 15_000;

// Delete a temp file, retrying briefly on Windows where a just-closed handle
// can still make unlink report EBUSY/EPERM/EACCES for a moment. ENOENT is success.
export async function removeTempFile(file, { attempts = 10, delayMs = 50 } = {}) {
  if (!file) return;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { await fs.rm(file, { force: true }); return; }
    catch (err) {
      lastErr = err;
      if (err?.code === 'ENOENT') return;
      if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(err?.code)) throw err;
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  try { await fs.rm(file, { force: true }); } catch { throw lastErr; }
}

export const cancelledError = (reason) => new OpError(reason || 'Spectral job cancelled', 'cancelled', 499);

// This module is a helper imported by spectral.js; the server's feature loader
// imports every *.js in features/ and calls register, so provide the same
// no-op register as spectral-dsp.js / spectral-worker.js.
export async function register() {}

export class SpectralJobManager {
  constructor({ maxWorkers = DEFAULT_MAX_WORKERS, workerUrl = WORKER_URL } = {}) {
    this.maxWorkers = maxWorkers;
    this.workerUrl = workerUrl;
    this.running = 0;
    this.queue = [];
    this.jobs = new Map(); // jobId -> entry
  }

  // Start a job. Returns { id, promise, cancel }. The promise resolves with the
  // worker result or rejects with an OpError (code 'cancelled' on cancellation).
  start(job, { jobId = newId('job') } = {}) {
    // A SharedArrayBuffer cancel flag is polled directly by the synchronous DSP
    // frame loops (a worker 'message' is a macrotask that cannot be delivered
    // while a long STFT pass hogs the thread). Atomics.store is visible to the
    // worker immediately, giving frame-granular cancellation without yields.
    const cancelBuffer = new SharedArrayBuffer(4);
    const cancelArr = new Int32Array(cancelBuffer);
    const entry = {
      id: jobId, job, status: 'queued', worker: null,
      cancelled: false, settled: false, cancelArr,
      resolve: null, reject: null, backstop: null,
    };
    const promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    this.jobs.set(jobId, entry);
    this.queue.push(entry);
    this.pump();
    return { id: jobId, promise, cancel: (reason) => this.cancel(jobId, reason) };
  }

  // Run a one-off job and return its promise (learn / pitch / spectrogram /
  // produce flows). An optional AbortSignal cancels the job when aborted.
  // The registry entry is dropped once the job settles (the worker exits on
  // its own after posting), so a long-lived server does not accumulate entries.
  run(job, { signal = null, jobId } = {}) {
    const handle = this.start(job, jobId ? { jobId } : {});
    if (signal) {
      if (signal.aborted) handle.cancel('Request aborted');
      else signal.addEventListener('abort', () => handle.cancel('Request aborted'), { once: true });
    }
    handle.promise.finally(() => this.dispose(handle.id));
    return handle.promise;
  }

  get(id) { return this.jobs.get(id) || null; }
  activeIds() { return [...this.jobs.values()].filter((e) => e.status === 'running' || e.status === 'queued').map((e) => e.id); }

  cancel(id, reason = 'Cancelled by user') {
    const e = this.jobs.get(id);
    if (!e || e.settled) return false;
    e.cancelled = true;
    e.cancelReason = reason;
    try { Atomics.store(e.cancelArr, 0, 1); } catch { /* SharedArrayBuffer unavailable */ }
    if (e.status === 'queued') {
      const i = this.queue.indexOf(e);
      if (i >= 0) this.queue.splice(i, 1);
      this.settle(e, null, cancelledError(reason));
      return true;
    }
    if (e.worker) {
      try { e.worker.postMessage({ type: 'cancel', reason }); } catch { /* worker already gone */ }
      clearTimeout(e.backstop);
      e.backstop = setTimeout(() => {
        if (!e.settled && e.worker) e.worker.terminate().catch(() => {});
      }, CANCEL_BACKSTOP_MS);
      e.backstop.unref?.();
    }
    return true;
  }

  // Drop the registry entry once the caller has finished its own cleanup.
  dispose(id) {
    const e = this.jobs.get(id);
    if (e?.backstop) clearTimeout(e.backstop);
    this.jobs.delete(id);
  }

  settle(e, result, err) {
    if (e.settled) return;
    e.settled = true;
    if (e.backstop) clearTimeout(e.backstop);
    if (err) e.reject(err); else e.resolve(result);
  }

  pump() {
    while (this.running < this.maxWorkers && this.queue.length) {
      const e = this.queue.shift();
      if (e.cancelled) { this.settle(e, null, cancelledError(e.cancelReason)); continue; }
      e.status = 'running';
      this.running++;
      let worker;
      try {
        // The cancel SAB is shared with the worker and polled by its DSP loops.
        worker = new Worker(this.workerUrl, { workerData: { klangSpectral: { ...e.job, cancelBuffer: e.cancelArr.buffer } } });
      } catch (err) {
        this.running--;
        this.settle(e, null, err instanceof OpError ? err : new OpError(err.message, 'spectral_failed', 500));
        this.pump();
        continue;
      }
      e.worker = worker;
      // Use 'message' (not once): future progress messages can arrive before
      // the final { ok, result } / { ok:false, error } envelope.
      worker.on('message', (m) => {
        if (e.settled || !m || m.type === 'progress') return;
        if (m.ok) this.settle(e, m.result);
        else this.settle(e, null, new OpError(m.error?.message || 'Spectral worker failed', m.error?.code || 'spectral_failed', m.error?.status || 422));
      });
      worker.on('error', (err) => {
        if (e.settled) return;
        this.settle(e, null, err instanceof OpError ? err : new OpError(err.message || 'Spectral worker error', 'spectral_failed', 500));
      });
      worker.on('exit', (code) => {
        this.running--;
        if (!e.settled) {
          if (e.cancelled) this.settle(e, null, cancelledError(e.cancelReason));
          else this.settle(e, null, new OpError(`Spectral worker exited (${code})`, 'spectral_failed', 500));
        }
        this.pump();
      });
    }
  }
}

// Process-wide pool shared by every spectral route and MCP tool.
export const spectralJobs = new SpectralJobManager();
