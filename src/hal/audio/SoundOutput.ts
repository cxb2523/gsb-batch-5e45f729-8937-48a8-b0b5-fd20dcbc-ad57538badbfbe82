/**
 * Web Audio output for the sound driver: renders the OPL2 at its own 49716 Hz, resamples to whatever the
 * browser's audio clock runs at, and schedules short buffers a little ahead of the playhead. The driver's
 * tick (the game's int 8) is counted in audio samples, so the music keeps time even when a frame is late.
 *
 * Queue lifecycle (the coherence the pause/resume and song-switch paths need):
 *
 * - `pump()` tops a **ledger** of live chunks up to AHEAD seconds. Every scheduled BufferSource is tracked
 *   and dropped from the ledger as soon as its time has passed or it is retired, so repeated frames never
 *   accumulate buffers and the lookahead stays inside one short budget.
 * - `pause()`/`resume()` (and `setPaused`) hold the stream: while held, `pump()` renders nothing and ticks
 *   the driver not at all, so no more chunks are consumed or queued. The AudioContext is suspended where the
 *   browser supports it, which freezes the already queued sources at their play positions; resume continues
 *   the same stream with no gap and no repeat.
 * - `setSong`, `stopAll` and `stopVoices` are stream boundaries: the chunks already queued belong to the
 *   previous stream, so their sources are stopped and forgotten, the schedule cursor and the resampler
 *   interpolation restart at a clean edge, and the driver applies the pending song/stop immediately. A song
 *   switch additionally runs the driver's chip silence list, so the old track's release tail cannot ring into
 *   the new song's first chunks; the new song then starts at its first track.
 * - If the audio clock jumps while the output was not held (a backgrounded tab whose context kept running,
 *   a test advancing a fake clock), the stale schedule is retired and re-based instead of letting every
 *   past-due source start at once (the overlap burst the old catch-up clamp produced).
 */
import { SoundDriver } from '../../engine/sound/driver';
import type { SoundPort } from '../../engine/sound/port';
import { OPL2, OPL_RATE } from '../../engine/sound/opl2';

const TICK_RATE = 70.086;                // the game's timer, and the driver's
const CHUNK = 0.05;                      // seconds per scheduled buffer
const AHEAD = 0.2;                       // how far ahead of the playhead to keep the queue
const LEAD = 0.05;                       // first chunk starts this far after the (re)base time
const REBASE_AFTER = CHUNK * 2;          // cursor more than this behind the clock => stale schedule

/** One scheduled 50 ms chunk still in the queue ledger. */
interface QueuedChunk {
  readonly source: AudioBufferSourceNode;
  readonly at: number;                   // AudioContext time the chunk starts at
  readonly duration: number;             // seconds
}

/** The race's recorded driver calls (src/engine/race.ts `SoundCall`), in ah order. */
export interface SoundCallLike { fn: number; arg: number }

type SuspendableContext = AudioContext & {
  suspend?: () => Promise<void>;
  resume?: () => Promise<void>;
};

export class SoundOutput implements SoundPort {
  readonly opl = new OPL2();
  readonly driver: SoundDriver;
  private ctx?: AudioContext;
  private gain?: GainNode;
  private next = 0;                      // when the next buffer should start
  private position = 0;                  // fractional position between two OPL samples
  private previous = 0; private current = 0;
  private tickCarry = 0;
  private held = false;                  // pause()/setPaused(true): the stream is frozen
  private queue: QueuedChunk[] = [];     // live scheduled chunks, oldest first

  constructor(image: Uint8Array) {
    this.driver = new SoundDriver(image, this.opl);
    this.driver.init();
    // fn 321c boots the driver with ah=2, cx=0x4287 (the PIT divisor for the 70.086 Hz int 8). The
    // shipped image's work-area word is close, but setting it here makes the sequencer tempo exact and
    // independent of the image's initial bytes.
    this.driver.setTempo(0x4287);
  }

  /** Browsers only allow this from a click or a key press. */
  start(): void {
    if (this.ctx) { if (!this.held) this.resumeContext(); return; }
    const ctx = new AudioContext() as SuspendableContext;
    this.ctx = ctx;
    this.gain = ctx.createGain();
    this.gain.gain.value = 0.7;
    this.gain.connect(ctx.destination);
    this.next = ctx.currentTime + LEAD;
    this.resumeContext();
  }

  get running(): boolean { return this.ctx !== undefined; }

  /** Whether pump is currently held (race paused or the page hidden). */
  get paused(): boolean { return this.held; }

  /** Number of scheduled chunks the ledger still holds (the bounded queue depth). */
  get queuedChunks(): number { return this.queue.length; }

  /** Total duration in seconds of the chunks the ledger still holds (the lookahead budget). */
  get queuedSeconds(): number {
    return this.queue.reduce((sum, q) => sum + q.duration, 0);
  }

  /**
   * Hold the output: stop rendering and queueing, and freeze the audio graph where the context supports
   * suspension. Already scheduled chunks stay in place and resume with the stream. Idempotent.
   */
  pause(): void {
    this.held = true;
    this.suspendContext();
  }

  /** Release a hold taken with {@link pause}; the frozen queue continues from its play position. */
  resume(): void {
    this.held = false;
    this.resumeContext();
  }

  /** The app's single pause switch: the race's paused state and document visibility both feed this. */
  setPaused(paused: boolean): void {
    if (paused) this.pause(); else this.resume();
  }

  /** Call once per animation frame (or clock beat): tops the queue up. */
  pump(): void {
    const ctx = this.ctx;
    if (!ctx || !this.gain || this.held) return;
    const now = ctx.currentTime;

    // A cursor far behind the clock means the schedule went stale (a long background gap, or a clock the
    // test advanced while held): the old sources are past their times and re-scheduling from the old cursor
    // would pile past-due starts on top of each other. Retire them and re-base at the current clock.
    if (this.next < now - REBASE_AFTER) this.rebase(now);
    this.prune(now);

    while (this.next < now + AHEAD) {
      const frames = Math.round(CHUNK * ctx.sampleRate);
      const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
      const out = buffer.getChannelData(0);
      const step = OPL_RATE / ctx.sampleRate;
      for (let i = 0; i < frames; i++) {
        while (this.position >= 1) { this.previous = this.current; this.current = this.sample(); this.position -= 1; }
        out[i] = this.previous + (this.current - this.previous) * this.position;
        this.position += step;
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.gain);
      const chunk: QueuedChunk = { source, at: this.next, duration: frames / ctx.sampleRate };
      source.onended = (): void => {
        const i = this.queue.indexOf(chunk);
        if (i >= 0) this.queue.splice(i, 1);
      };
      source.start(chunk.at);
      this.queue.push(chunk);
      this.next += chunk.duration;
    }
    this.prune(now);
  }

  /** Drop ledger entries whose whole interval has passed; their sources have naturally ended. */
  private prune(now: number): void {
    while (this.queue.length > 0 && this.queue[0]!.at + this.queue[0]!.duration <= now) {
      this.queue.shift();
    }
    // The ledger is oldest-first and chunks are scheduled contiguously, so a finished prefix is all that
    // can be pruned by time; the onended handler removes any straggler by identity.
  }

  /** Stop and forget every tracked chunk, then put the schedule cursor at a fresh lead. */
  private retireQueue(): void {
    for (const chunk of this.queue) this.stopSource(chunk.source);
    this.queue.length = 0;
    if (this.ctx) this.next = this.ctx.currentTime + LEAD;
  }

  /** Stale-clock recovery: cancel the old schedule and start the cursor over. The synthesis stream itself
   *  is deliberately left continuous: nothing was rendered while the pump was held, so the driver and the
   *  resampler are exactly at the musical position to continue from. */
  private rebase(now: number): void {
    this.retireQueue();
    this.next = now + LEAD;
  }

  /**
   * A stream boundary for a song/stop call: cancel the PCM already queued (it belongs to the old stream),
   * reset the resampler interpolation and the driver-tick phase to a clean edge, and optionally force the
   * chip quiet. The driver's pending control transition is applied immediately so the next rendered sample
   * already sees the new song/state.
   */
  private beginBoundary(hushChip: boolean): void {
    this.retireQueue();
    this.position = 0;
    this.previous = 0;
    this.current = 0;
    this.tickCarry = 0;
    if (hushChip) this.driver.hush();
    this.driver.applyPending();
  }

  private stopSource(source: AudioBufferSourceNode): void {
    try {
      const s = source as AudioBufferSourceNode & { stop?: (when?: number) => void };
      if (typeof s.stop === 'function') s.stop();
    } catch {
      // A source that already ended, or a stand-in context without stop(), is nothing to cancel.
    }
  }

  private suspendContext(): void {
    const ctx = this.ctx as SuspendableContext | undefined;
    if (!ctx || typeof ctx.suspend !== 'function') return;
    try { const p = ctx.suspend(); void p?.catch?.(() => { /* the context may already be closed */ }); }
    catch { /* suspension is a nicety; the pump gate already holds rendering */ }
  }

  private resumeContext(): void {
    const ctx = this.ctx as SuspendableContext | undefined;
    if (!ctx || typeof ctx.resume !== 'function') return;
    try { const p = ctx.resume(); void p?.catch?.(() => { /* autoplay policy: the next gesture's start() retries */ }); }
    catch { /* the pump keeps working with whatever clock the context has */ }
  }

  /** One OPL sample, running the driver's tick on the way past. */
  private sample(): number {
    if (this.tickCarry <= 0) { this.driver.tick(); this.tickCarry += OPL_RATE / TICK_RATE; }
    this.tickCarry--;
    return this.opl.sample();
  }

  /**
   * Drain the `{fn, arg}` call log a Race records while stepping (the far calls the original race made to
   * the driver). The single-player and online pages share this so ah=6/7 reach stopAll/stopVoices instead of
   * being mistaken for a sound effect.
   */
  drainCalls(calls: readonly SoundCallLike[]): void {
    for (const { fn, arg } of calls) {
      if (fn === 5) this.play(arg);
      else if (fn === 8) this.play(arg, true);
      else if (fn === 6) this.stopAll();
      else if (fn === 7) this.stopVoices();
      else if (fn === 0x0A) { if (!this.isPlaying(arg)) this.play(arg); }
      // the race records only these driver functions; anything else is a no-op here
    }
  }

  // what the game's code calls, as the far calls to the driver did (SoundPort)
  setSong(n: number): void { this.driver.requestSong(n); this.beginBoundary(true); }
  songPlaying(n: number): boolean { return this.driver.songPlaying(n); }
  play(n: number, music = false): void { this.driver.play(n, music); }
  isPlaying(n: number): boolean { return this.driver.isPlaying(n); }
  stopAll(): void { this.driver.stopAll(); this.beginBoundary(false); }
  stopVoices(): void { this.driver.stopVoices(); this.beginBoundary(false); }
  engine(car: number, pitch: number, running: boolean): void { this.driver.engine(car, pitch, running); }
}
