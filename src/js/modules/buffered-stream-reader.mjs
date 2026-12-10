/* Audio file chunks read must be buffered before sending to decoder.
 * Otherwise, decoder returns white noise for odd (not even) chunk size).
 * Skipping/hissing occurs if buffer is too small or if network isn't fast enough.
 * Users must wait too long to hear audio if buffer is too large.
 *
 * Returns Promise that resolves when the entire stream has been read and
 * queued for decoding.
 *
 * Pipeline control
 * ----------------
 * The pump is a single serial loop with two independent pause gates:
 *   - user gate  : BufferedStreamReader#pause()/resume()  (Pause button)
 *   - flow gate  : setFlowBlocked() from the playback scheduler's bounded
 *                  lead/backpressure controller
 * While either gate is closed the loop does not pull another byte from the
 * network reader and does not hand a chunk to the decoder.  Pausing never
 * aborts the fetch and never discards the accumulation buffer, so resuming
 * continues at the exact same byte position (no re-download).
 * abort() is terminal: it cancels the fetch/reader and releases every gate.
 */
export class BufferedStreamReader {
  onRead;        // callback on every consumed chunk. useful for speed calcs
  onBufferFull;  // callback when buffer fills or read completes
  request;       // HTTP request we're reading
  buffer;        // buffer we're filling
  bufferPos = 0; // last filled position in buffer
  abortController;

  constructor(request, readBufferSize) {
    if (!(parseInt(readBufferSize) > 0))
      throw Error('readBufferSize not provided');

    this.request = request;
    this.buffer = new Uint8Array(readBufferSize);

    // gate state
    this._userPaused = false;
    this._flowBlocked = false;
    this._gateWaiters = [];

    // lifecycle state
    this._aborted = false;
    this._streamReader = null;
    this._readPromise = null;
  }

  get paused() {
    return this._userPaused;
  }

  get aborted() {
    return this._aborted;
  }

  // ---- user pause/resume -------------------------------------------------

  pause() {
    this._userPaused = true;
  }

  resume() {
    if (!this._userPaused) return;
    this._userPaused = false;
    this._releaseGateWaiters();
  }

  // ---- scheduler backpressure -------------------------------------------

  setFlowBlocked(blocked) {
    const next = !!blocked;
    if (next === this._flowBlocked) return;
    this._flowBlocked = next;
    if (!next) this._releaseGateWaiters();
  }

  _gateIsClosed() {
    return !this._aborted && (this._userPaused || this._flowBlocked);
  }

  // Waits until BOTH gate reasons are clear.  A waiter that is woken by one
  // reason clearing but finds another still closed re-registers itself, so a
  // user resume can never bypass an active backpressure block (or vice versa).
  _waitWhileGateClosed() {
    if (!this._gateIsClosed()) return Promise.resolve();
    return new Promise(resolve => {
      const check = () => {
        if (this._aborted || !this._gateIsClosed()) {
          resolve();
        } else {
          this._gateWaiters.push(check);
        }
      };
      this._gateWaiters.push(check);
    });
  }

  _releaseGateWaiters() {
    const waiters = this._gateWaiters;
    this._gateWaiters = [];
    for (const check of waiters) {
      try { check(); } catch (_) { /* noop */ }
    }
  }

  // ---- termination ------------------------------------------------------

  abort() {
    this._aborted = true;
    this.request = null;
    // release the pump so it can observe _aborted and exit
    this._userPaused = false;
    this._flowBlocked = false;
    this._releaseGateWaiters();

    if (this.abortController) {
      try { this.abortController.abort(); } catch (_) { /* noop */ }
    }
    if (this._streamReader) {
      try { this._streamReader.cancel().catch(() => {}); } catch (_) { /* noop */ }
    }
  }

  async read() {
    if (this._readPromise) {
      return this._readPromise;
    }

    this._readPromise = this._run()
      .catch(e => {
        if (e && e.name === 'AbortError') {
          return;
        }
        this.abort();
        throw e;
      });

    return this._readPromise;
  }

  async _run() {
    const hasAbortController =
      (typeof AbortController !== 'undefined') ||
      (typeof window !== 'undefined' && 'AbortController' in window);
    this.abortController = hasAbortController ? new AbortController() : null;
    const signal = this.abortController ? this.abortController.signal : undefined;

    const response = await fetch(this.request, signal ? { signal } : undefined);
    if (this._aborted) return;
    if (!response.ok) throw Error(response.status + ' ' + response.statusText);
    if (!response.body) throw Error('ReadableStream not yet supported in this browser - <a href="https://developer.mozilla.org/en-US/docs/Web/API/Body/body#Browser_Compatibility">browser compatibility</a>');

    const reader = response.body.getReader();
    this._streamReader = reader;
    const contentLength = response.headers.get('content-length'), // requires CORS access-control-expose-headers: content-length
          totalBytes = contentLength? parseInt(contentLength, 10) : 0;

    let totalRead = 0;

    for (;;) {
      // Freeze before pulling the next network chunk while paused/blocked.
      await this._waitWhileGateClosed();
      if (this._aborted) return;

      let chunk;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (this._aborted || (e && e.name === 'AbortError')) return;
        throw e;
      }
      if (this._aborted) return;

      // A pause/backpressure request may have arrived while the read was in
      // flight.  Hold the resolved chunk until the gate opens again so that
      // processing, decoding and the reported byte counter all stay frozen.
      await this._waitWhileGateClosed();
      if (this._aborted) return;

      const { value, done } = chunk;
      const byteLength = value ? value.byteLength : 0;
      totalRead += byteLength;

      if (this.onRead) {
        this.onRead({ bytes: value, totalRead, totalBytes, done });
      }

      this._readIntoBuffer({ value, done });

      if (done) {
        return;
      }
    }
  }

  _flushBuffer({ end, done }) {
    if (this._aborted) return;
    if (this.onBufferFull) {
      this.onBufferFull({ bytes: this.buffer.slice(0, end), done });
    }
  }

  /* read value into buffer and call onBufferFull when reached */
  _readIntoBuffer ({ value, done }) {
    if (this._aborted) return;

    if (done) {
      this._flushBuffer({ end: this.bufferPos, done });
      return;
    }

    const src = value,
          srcLen = src.byteLength,
          bufferLen = this.buffer.byteLength;
    let srcStart = 0,
        bufferPos = this.bufferPos;

    while (srcStart < srcLen) {
      const len = Math.min(bufferLen - bufferPos, srcLen - srcStart);
      const end = srcStart + len;
      this.buffer.set(src.subarray(srcStart, end), bufferPos);
      srcStart += len;
      bufferPos += len;
      if (bufferPos === bufferLen) {
        bufferPos = 0;
        this._flushBuffer({ end: bufferLen, done: false });
      }
    }

    this.bufferPos = bufferPos;
  }
}
