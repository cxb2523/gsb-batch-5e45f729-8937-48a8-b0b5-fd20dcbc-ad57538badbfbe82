import { BufferedStreamReader } from './buffered-stream-reader.mjs';

/*
 * Streaming playback controller.
 *
 * Pipeline topology (all four stages share one session id):
 *
 *   network reader -> worker decoder -> this scheduler -> AudioContext
 *
 * Pause freezes EVERY stage:
 *   1. BufferedStreamReader user-gate stops pulling/consuming bytes
 *      (fetch is NOT aborted and the accumulation buffer is retained, so
 *      resume continues at the same byte position -- no re-download).
 *   2. No new decode messages are posted, so the worker goes idle.
 *   3. AudioContext.suspend() freezes the audio clock and every already
 *      scheduled source at its exact playback position.
 * Resume releases all three in lock-step; the contiguous scheduling timeline
 * (origin + sum of buffer durations) is therefore unchanged across a pause.
 *
 * Reset/close destroys the whole session: every scheduled source is stopped
 * and its callback detached, the reader is aborted, the worker is terminated
 * (dropping in-flight decode results and timers), and the AudioContext is
 * closed.  A monotonically increasing session id rejects any late message
 * or callback from a previous round.
 *
 * Backpressure: the scheduler keeps the total scheduled-ahead duration inside
 * a hysteresis band and blocks/resumes the reader flow-gate accordingly.
 * This bounds the number of scheduled-but-unplayed AudioBufferSourceNodes
 * across arbitrary pause/resume and reset/restart cycles.
 */

// Scheduled-ahead duration band (seconds of audio on the ctx timeline).
const FLOW_HIGH_WATER = 1.5;
const FLOW_LOW_WATER = 0.5;

// Hard bounds on queued work so repeated pause/resume/reset cycles can never
// let the set of scheduled-but-unplayed AudioBufferSourceNodes grow without
// limit (feedback from the audio clock lags a worker round-trip and a single
// large network chunk can contain many read buffers).
const MAX_LIVE_NODES = 12;     // AudioBufferSourceNodes created but not ended
const FLOW_NODE_LOW = 6;        // hysteresis release for the node cap
const MAX_PENDING_DECODED = 8; // decoded chunks waiting for schedule room

// initial scheduling latency so the first chunk does not clip
const INITIAL_START_DELAY = 0.1;

let playerSessionSequence = 0;

export class AudioStreamPlayer {
  // these shouldn't change once set
  _url;
  _readBufferSize;
  _decoderName;

  // current session (reset on every start/close)
  _sessionId;             // unique id of the active round; 0 when torn down
  _audioCtx;              // Created/Closed when this player starts/stops audio
  _worker;                // per-session decoder worker (terminated on teardown)
  _reader;
  _audioSrcNodes;         // active BufferSource nodes in schedule order
  _totalTimeScheduled;    // time scheduled of all AudioBuffers
  _playStartedAt;         // audioContext.currentTime of first scheduled buffer
  _abCreated;             // AudioBuffers created
  _abEnded;               // AudioBuffers played/ended
  _skips;                 // audio skipping caused by slow download

  // flow / lifecycle flags
  _paused;
  _pauseSeq;              // invalidates stale pause/resume state updates
  _streamDone;            // network stream reached `done`
  _finished;              // every created buffer has ended after stream end
  _downloadStartedAt;
  _bytesRead;
  _bytesTotal;
  _playState;

  constructor(url, readBufferSize, decoderName) {
    switch (decoderName) {
      case 'PCM':
      case 'OPUS':
        this._decoderName = decoderName;
        break;
      default:
        throw Error('Unsupported decoderName', decoderName);
    }

    this._url = url;
    this._readBufferSize = readBufferSize;
    this.onUpdateState = null;

    this._resetSessionState();
  }

  _resetSessionState() {
    this._sessionId = 0;
    this._audioCtx = null;
    this._worker = null;
    this._reader = null;
    this._audioSrcNodes = [];
    this._totalTimeScheduled = 0;
    this._playStartedAt = 0;
    this._abCreated = 0;
    this._abEnded = 0;
    this._skips = 0;
    this._paused = false;
    this._pauseSeq = 0;
    this._streamDone = false;
    this._finished = false;
    this._downloadStartedAt = 0;
    this._bytesRead = 0;
    this._bytesTotal = 0;
    this._playState = 'init';
    this._pendingDecoded = []; // decoded chunks waiting for schedule room
    this._pumpRunning = false;
  }

  // ---- teardown ----------------------------------------------------------

  /* Fully stop one round.  Idempotent and safe to call on a never-started
   * player (the AudioPlayer constructor calls reset() once). */
  close() {
    this._destroySession();
    this._resetSessionState();
  }

  _destroySession() {
    const sessionId = this._sessionId;

    // Invalidate every pending pause/resume reconciliation and late callback.
    this._sessionId = 0;
    this._pauseSeq++;
    this._paused = false;

    // 1) Silence and detach every scheduled source BEFORE closing the context.
    const nodes = this._audioSrcNodes || [];
    for (const node of nodes) {
      try { node.onended = null; } catch (_) { /* noop */ }
      try { node.disconnect(); } catch (_) { /* noop */ }
      try { node.stop(); } catch (_) { /* noop */ }
    }
    this._audioSrcNodes = [];

    // 2) Stop the network pump (abort cancels fetch and releases gates).
    const reader = this._reader;
    this._reader = null;
    if (reader) {
      reader.onRead = null;
      reader.onBufferFull = null;
      try { reader.abort(); } catch (_) { /* noop */ }
    }

    // 3) Kill the decoder worker so in-flight messages, wasm decode and the
    //    Opus trailing-flush timer can never reach the new round.
    const worker = this._worker;
    this._worker = null;
    if (worker) {
      try {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      } catch (_) { /* noop */ }
    }

    // 4) Close the audio context (clock + graph).  Nodes were already stopped.
    const ctx = this._audioCtx;
    this._audioCtx = null;
    if (ctx) {
      try {
        if (ctx.state !== 'closed') {
          const p = ctx.close();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }
      } catch (_) { /* noop */ }
    }

    if (sessionId) {
      try { performance.clearMarks(this._downloadMarkKeyFor(sessionId)); } catch (_) { /* noop */ }
    }
  }

  // ---- session start -----------------------------------------------------

  start() {
    // Restart safety: Start may be invoked after a natural end or without a
    // preceding reset; tear down any live round first.
    if (this._sessionId || this._worker || this._audioCtx || this._reader) {
      this._destroySession();
      this._resetSessionState();
    }

    const sessionId = ++playerSessionSequence;
    this._sessionId = sessionId;
    this._playState = 'playing';
    this._downloadStartedAt = performance.now();
    try { performance.mark(this._downloadMarkKeyFor(sessionId)); } catch (_) { /* noop */ }

    const Ctor = window.AudioContext || window.webkitAudioContext;
    this._audioCtx = new Ctor({ latencyHint: 'interactive' });

    this._worker = this._createWorker(sessionId);

    const reader = new BufferedStreamReader(new Request(this._url), this._readBufferSize);
    reader.onRead = this._downloadProgress.bind(this);
    reader.onBufferFull = this._decode.bind(this);
    this._reader = reader;

    reader.read().catch(e => {
      if (this._sessionId !== sessionId) return;
      this._updateState({ error: (e && e.message) ? e.message : String(e) });
    });

    // Enter running state within the user gesture that triggered start.
    const ctx = this._audioCtx;
    const resumePromise = (ctx.state === 'suspended' && typeof ctx.resume === 'function')
      ? ctx.resume()
      : Promise.resolve();
    Promise.resolve(resumePromise).then(() => {
      if (this._sessionId !== sessionId) return;
      this._updateState({ playState: 'playing' });
    }).catch(() => {});

    this._updateState({ playState: 'playing' });
  }

  _createWorker(sessionId) {
    let worker;
    switch (this._decoderName) {
      case 'PCM':
        worker = new Worker('../worker-decoder-wav.js');
        break;
      case 'OPUS':
        worker = new Worker('../worker-decoder-opus.js');
        break;
      default:
        throw Error('Unsupported decoderName', this._decoderName);
    }

    worker.onerror = event => {
      if (this._worker !== worker || this._sessionId !== sessionId) return;
      const message = (event && event.message) ? event.message : 'decoder error';
      this._updateState({ error: message });
    };
    worker.onmessage = event => this._onWorkerMessage(event, sessionId);
    return worker;
  }

  // ---- pause / resume ----------------------------------------------------

  pause() {
    const sessionId = this._sessionId;
    if (!sessionId) return Promise.resolve();

    const seq = ++this._pauseSeq;
    this._paused = true;

    // Freeze the input pipeline first (synchronous gate flag).
    if (this._reader) this._reader.pause();

    // Reflect state immediately so the UI/automation flips without waiting on
    // the context suspension promise.
    this._setPlayState('paused');

    const ctx = this._audioCtx;
    if (ctx && ctx.state === 'running' && typeof ctx.suspend === 'function') {
      return Promise.resolve(ctx.suspend()).then(() => {
        if (seq !== this._pauseSeq || this._sessionId !== sessionId) return;
        this._setPlayState('paused');
      }).catch(() => {});
    }
    return Promise.resolve();
  }

  resume() {
    const sessionId = this._sessionId;
    if (!sessionId) return Promise.resolve();

    const seq = ++this._pauseSeq;
    this._paused = false;

    // Release the input gate before/alongside the audio clock.  The retained
    // buffer and in-flight chunk continue from the exact byte position.
    if (this._reader) this._reader.resume();

    this._setPlayState('playing');

    const ctx = this._audioCtx;
    if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      return Promise.resolve(ctx.resume()).then(() => {
        if (seq !== this._pauseSeq || this._sessionId !== sessionId) return;
        this._setPlayState('playing');
        this._updateFlowControl();
      }).catch(() => {});
    }
    if (ctx && ctx.state === 'running') {
      this._updateFlowControl();
    }
    return Promise.resolve();
  }

  _setPlayState(playState) {
    if (this._playState === playState) {
      // still push a snapshot so counters stay in sync for observers
      this._updateState({});
      return;
    }
    this._playState = playState;
    this._updateState({ playState });
  }

  // ---- state reporting ---------------------------------------------------

  _updateState(props = {}) {
    const abState = {
      abCreated: this._abCreated,
      abEnded: this._abEnded,
      abRemaining: this._abCreated - this._abEnded,
      skips: this._skips
    };
    const state = Object.assign(abState, props);
    if (props.playState) this._playState = props.playState;
    if (this.onUpdateState) {
      this.onUpdateState(state);
    }
  }

  // Read-only snapshot used by tests/automation and the optional global hook.
  getState() {
    const ctx = this._audioCtx;
    return {
      sessionId: this._sessionId,
      playState: this._playState,
      paused: this._paused,
      abCreated: this._abCreated,
      abEnded: this._abEnded,
      abRemaining: this._abCreated - this._abEnded,
      skips: this._skips,
      bytesRead: this._bytesRead,
      bytesTotal: this._bytesTotal,
      streamDone: this._streamDone,
      finished: this._finished,
      activeNodes: this._audioSrcNodes.length,
      pendingDecoded: this._pendingDecoded.length,
      readerUserPaused: this._reader ? this._reader.paused : null,
      readerFlowBlocked: this._reader ? this._reader._flowBlocked : null,
      ctxState: ctx ? ctx.state : null,
      currentTime: ctx ? ctx.currentTime : null,
      scheduledEnd: this._playStartedAt ? this._playStartedAt + this._totalTimeScheduled : null
    };
  }

  get _downloadMarkKey() {
    return this._downloadMarkKeyFor(this._sessionId);
  }
  _downloadMarkKeyFor(sessionId) {
    return `download-start-${sessionId}`;
  }
  _getDownloadStartTime() {
    const key = this._downloadMarkKey;
    const entries = performance.getEntriesByName(key);
    return entries.length ? entries[0].startTime : this._downloadStartedAt;
  }

  _downloadProgress({ bytes, totalRead, totalBytes, done }) {
    const sessionId = this._sessionId;
    if (!sessionId) return;

    this._bytesRead = totalRead;
    if (totalBytes) this._bytesTotal = totalBytes;
    if (done) this._streamDone = true;

    const elapsedMs = Math.max(1, performance.now() - this._getDownloadStartTime());
    // totalRead*8 bits / elapsed ms => kbit/s (bit/ms == kbit/s)
    const dlRate = totalRead * 8 / elapsedMs;

    this._updateState({
      bytesRead: totalRead,
      bytesTotal: this._bytesTotal,
      dlRate
    });
  }

  // ---- decode hand-off ---------------------------------------------------

  _decode({ bytes, done }) {
    const sessionId = this._sessionId;
    const worker = this._worker;
    if (!sessionId || !worker || this._sessionId !== sessionId) return;

    if (bytes && bytes.byteLength > 0) {
      // bytes is a private slice copy; transfer its buffer to the worker.
      worker.postMessage(
        { decode: bytes.buffer, sessionId, done: !!done },
        [bytes.buffer]
      );
    } else if (done) {
      // End-of-stream control with no residual bytes: lets the decoder flush
      // its own coalesced tail immediately.
      worker.postMessage({ decode: null, sessionId, done: true });
    }
  }

  // prevent race condition by checking sessionId
  _onWorkerMessage(event, expectedSessionId) {
    const { decoded, sessionId } = event.data || {};
    if (!decoded || !decoded.channelData) return;

    if (this._sessionId !== expectedSessionId || this._sessionId !== sessionId) {
      // Stale result from a previous/terminated session -- drop it.
      return;
    }

    this._enqueueDecoded(decoded);
  }

  // ---- scheduling --------------------------------------------------------

  /* Decoded chunks are queued and pumped only while the number of live
   * scheduled-but-unplayed sources is under the cap.  This applies hard
   * backpressure at the scheduler boundary so a decode burst can never create
   * an unbounded number of AudioBufferSourceNodes. */
  _enqueueDecoded(decoded) {
    this._pendingDecoded.push(decoded);
    this._pumpScheduled();
  }

  _pumpScheduled() {
    const sessionId = this._sessionId;
    if (!sessionId) return;

    // The pump is synchronous; the guard also keeps recursive entry safe.
    if (this._pumpRunning) return;
    this._pumpRunning = true;
    try {
      while (this._sessionId === sessionId) {
        if (this._abCreated - this._abEnded >= MAX_LIVE_NODES) break;
        const decoded = this._pendingDecoded.shift();
        if (!decoded) break;
        this._scheduleOne(decoded);
      }
    } finally {
      this._pumpRunning = false;
    }
    this._updateFlowControl();
  }

  _scheduleOne({ channelData, length, numberOfChannels, sampleRate }) {
    const sessionId = this._sessionId;
    const ctx = this._audioCtx;
    if (!sessionId || !ctx || this._sessionId !== sessionId) return;
    // A zero-length decode (e.g. a WAV tail smaller than one sample frame)
    // cannot become an AudioBuffer and must not count as a scheduled buffer.
    if (!length || length <= 0 || !channelData || !channelData.length) return;

    const audioSrc = ctx.createBufferSource();
    const audioBuffer = ctx.createBuffer(numberOfChannels, length, sampleRate);

    audioSrc.onended = () => this._onNodeEnded(audioSrc, sessionId);
    this._abCreated++;
    this._audioSrcNodes.push(audioSrc);
    this._updateState();

    // Use performant copyToChannel() if browser supports it
    for (let c = 0; c < numberOfChannels; c++) {
      if (audioBuffer.copyToChannel) {
        audioBuffer.copyToChannel(channelData[c], c);
      } else {
        const toChannel = audioBuffer.getChannelData(c);
        for (let i = 0; i < channelData[c].byteLength; i++) {
          toChannel[i] = channelData[c][i];
        }
      }
    }

    // Initialize first play position.  Initial clipping/choppiness sometimes
    // occurs and intentional start latency is needed:
    // https://github.com/WebAudio/web-audio-api/issues/296#issuecomment-257100626
    if (!this._playStartedAt) {
      // 100ms allows enough time for the largest 60ms Opus frame to decode
      this._playStartedAt = ctx.currentTime + INITIAL_START_DELAY;
      this._updateState({
        latency: performance.now() - this._getDownloadStartTime() + INITIAL_START_DELAY * 1000
      });
    }

    audioSrc.buffer = audioBuffer;
    audioSrc.connect(ctx.destination);

    // Contiguous timeline: every buffer is placed right after the previous one
    // on the AudioContext clock.  suspend() freezes currentTime during pause,
    // so these absolute slots stay aligned with the frozen playback position.
    const startAt = this._playStartedAt + this._totalTimeScheduled;
    if (ctx.currentTime >= startAt) {
      this._skips++;
    }
    audioSrc.start(startAt);

    this._totalTimeScheduled += audioBuffer.duration;

    this._updateState();
    this._updateFlowControl();
  }

  _onNodeEnded(node, sessionId) {
    if (this._sessionId !== sessionId) return;

    const index = this._audioSrcNodes.indexOf(node);
    if (index !== -1) {
      this._audioSrcNodes.splice(index, 1);
    }
    this._abEnded++;

    this._updateState();
    // Room opened under the live-node cap: release queued decoded chunks.
    this._pumpScheduled();
    this._updateFlowControl();
    this._maybeFinish();
  }

  /* Bounded-ahead backpressure across the whole pipeline:
   *  - scheduled audio duration stays inside a hysteresis band (slow-network
   *    cushion without huge pre-roll);
   *  - the number of live scheduled nodes has a hard cap;
   *  - decoded chunks waiting for schedule room also feed back to the reader.
   * While blocked the reader gate stops pulling/consuming bytes, so download
   * and decoding idle instead of piling up work. */
  _updateFlowControl() {
    const reader = this._reader;
    const ctx = this._audioCtx;
    if (!reader || !ctx) return;
    if (ctx.state === 'closed') return;

    const remainingNodes = this._abCreated - this._abEnded;
    const pending = this._pendingDecoded.length;
    let lead = 0;
    if (this._playStartedAt) {
      lead = this._playStartedAt + this._totalTimeScheduled - ctx.currentTime;
    }

    const shouldBlock =
      lead >= FLOW_HIGH_WATER ||
      remainingNodes >= MAX_LIVE_NODES ||
      pending >= MAX_PENDING_DECODED;
    const shouldRelease =
      lead <= FLOW_LOW_WATER &&
      remainingNodes <= FLOW_NODE_LOW &&
      pending === 0;

    if (shouldBlock) {
      reader.setFlowBlocked(true);
    } else if (shouldRelease) {
      reader.setFlowBlocked(false);
    }
  }

  _maybeFinish() {
    if (this._finished) return;
    if (!this._streamDone) return;
    if (this._abCreated === 0) return;
    if (this._abEnded < this._abCreated) return;

    this._finished = true;
    // All buffers were played: counts are exactly consistent (remaining 0).
    if (this._reader) this._reader.setFlowBlocked(false);
    this._setPlayState('ended');
  }
}
