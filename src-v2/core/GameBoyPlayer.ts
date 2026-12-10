/**
 * Game Boy Player
 * 
 * Main entry point for the v2 synthesis engine.
 * Orchestrates MIDI parsing, track analysis, channel mapping,
 * arpeggiator, and APU scheduling.
 */

import { Midi } from '@tonejs/midi';
import { GameBoyAPU } from '../audio/apu/APU';
import { ChannelMapper } from '../audio/midi/ChannelMapper';
import { Arpeggiator } from '../audio/midi/Arpeggiator';
import { GameBoyArranger, type ArrangerConfig } from '../audio/arranger/GameBoyArranger';
import type { MIDITrack } from '../audio/midi/TrackAnalyzer';
import type { 
  ChannelNote, 
  ChannelAssignment, 
  PlaybackInfo,
  ArpNote,
  V2Config
} from '../types';

export interface GameBoyPlayerConfig extends Partial<V2Config> {
  /** Whether to auto-resume audio context on play */
  autoResume: boolean;
  
  /** Default BPM if not detected from MIDI */
  defaultBPM: number;
  
  /** Enable the arranger for fuller sound */
  enableArranger: boolean;
  
  /** Arranger configuration */
  arrangerConfig: Partial<ArrangerConfig>;
}

const DEFAULT_PLAYER_CONFIG: GameBoyPlayerConfig = {
  autoResume: true,
  defaultBPM: 120,
  masterVolume: 0.7,
  enableArranger: false, // OFF by default - too many overlapping notes causes clipping
  arrangerConfig: {},
};

/**
 * Transport lifecycle states. `position` is always the single source of truth
 * for the song position (seconds), including while paused or after a natural
 * end, so the UI clock and the audio clock can never diverge.
 */
export type PlaybackState = 'idle' | 'playing' | 'paused' | 'ended';

function clampSeconds(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

/** Yield to the event loop so long export scheduling never freezes the page. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export class GameBoyPlayer {
  private apu: GameBoyAPU;
  private mapper: ChannelMapper;
  private arpeggiator: Arpeggiator;
  private arranger: GameBoyArranger;
  private config: GameBoyPlayerConfig;
  
  // ---- Shared transport state ------------------------------------------------
  // Every control (play / pause / resume / seek / stop / natural end) reads and
  // writes this one position. `position` is retained across pause and end and
  // reset to 0 only by an explicit stop or a fresh song.
  private state: PlaybackState = 'idle';
  private position: number = 0;

  // Clock anchor for the currently running segment: song position
  // `segmentStartPosition` is heard at AudioContext time `segmentClockOrigin`.
  // A small lead (START_LEAD) is added so the first note of a segment can be
  // scheduled slightly in the future; getPosition() reports the *heard*
  // coordinate, keeping the UI clock aligned with what is audible.
  private segmentStartPosition: number = 0;
  private segmentStartCtxTime: number = 0;
  private segmentClockOrigin: number = 0;
  private readonly START_LEAD_SECONDS = 0.06;
  private readonly END_TAIL_MS = 250;

  // Monotonic generation token: every (re)start, pause, stop or seek bumps it.
  // Stale scheduler callbacks and the auto-end timer from an old segment see
  // a mismatched generation and become no-ops, so rapid repeated operations
  // can never let an old round of scheduling survive.
  private generation = 0;

  // Progressive scheduling state for the current segment
  private scheduleCursor: number = 0;
  // Cache of the last arranged song so pause/resume/seek/export reuse the same
  // notes (and therefore the same mapping/timbre) instead of re-parsing or
  // re-randomising the arrangement.
  private loadedNotes: ChannelNote[] = [];
  private loadedDuration: number = 0;
  private loadedAssignments: ChannelAssignment[] = [];
  private currentPlaybackInfo: PlaybackInfo | null = null;
  private schedulerInterval: ReturnType<typeof setInterval> | null = null;
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly SCHEDULE_AHEAD_TIME = 2.0; // Schedule 2 seconds ahead
  private readonly SCHEDULER_INTERVAL_MS = 250; // Check every 250ms
  
  constructor(config: Partial<GameBoyPlayerConfig> = {}, audioContext?: AudioContext) {
    this.config = { ...DEFAULT_PLAYER_CONFIG, ...config };
    this.apu = new GameBoyAPU(audioContext, this.config);
    this.mapper = new ChannelMapper();
    this.arpeggiator = new Arpeggiator({ bpm: this.config.defaultBPM });
    this.arranger = new GameBoyArranger(this.config.arrangerConfig);
  }
  
  /**
   * Get the APU instance for direct channel control.
   */
  getAPU(): GameBoyAPU {
    return this.apu;
  }
  
  /**
   * Parse and play a MIDI file from an optional offset.
   *
   * @param midiData - MIDI file as ArrayBuffer
   * @param startOffset - Song position in seconds to start from
   * @returns Playback information
   */
  async playMIDI(midiData: ArrayBuffer, startOffset: number = 0): Promise<PlaybackInfo> {
    // Resume audio context if needed
    if (this.config.autoResume) {
      await this.apu.resume();
    }

    const info = this.prepare(midiData);
    this.startSegment(clampSeconds(startOffset, 0, this.loadedDuration));
    return info;
  }

  /**
   * Parse, map and arrange a MIDI into GB channel notes and cache the result,
   * WITHOUT starting playback. Lets the WAV export render without a sound.
   * Preparing a new song also resets the shared transport to position 0.
   */
  prepareMIDI(midiData: ArrayBuffer): PlaybackInfo {
    const info = this.prepare(midiData);
    this.resetTransport();
    return info;
  }

  private prepare(midiData: ArrayBuffer): PlaybackInfo {
    const midi = new Midi(midiData);
    const bpm = midi.header.tempos[0]?.bpm || this.config.defaultBPM;
    this.arpeggiator.setBPM(bpm);
    this.arranger.setBPM(bpm);

    const tracks = this.convertMIDITracks(midi);
    const assignments = this.mapper.mapTracks(tracks);
    let gbNotes = this.convertToGBNotes(tracks, assignments);

    if (this.config.enableArranger) {
      const result = this.arranger.arrange(gbNotes, assignments, midi.duration);
      gbNotes = result.notes;
    }

    // Cache the arranged song so pause/resume/seek/export reuse the same notes.
    this.loadedNotes = gbNotes;
    this.loadedDuration = midi.duration;
    this.loadedAssignments = assignments;
    const info = {
      duration: midi.duration,
      assignments,
      noteCount: gbNotes.length,
    };
    this.currentPlaybackInfo = info;
    return info;
  }

  // ===== Shared transport API ===============================================

  /**
   * Resume playback from the retained position. Pause stores the position;
   * after an explicit stop or a fresh prepare the position is 0; after a
   * natural end a Play press restarts the song from the beginning.
   */
  async play(): Promise<void> {
    if (this.loadedNotes.length === 0) return;
    await this.apu.resume();
    if (this.state === 'playing') return;

    let start = this.position;
    if (this.state === 'idle' || this.state === 'ended' || start >= this.loadedDuration - 0.02) {
      start = 0;
    }
    this.startSegment(clampSeconds(start, 0, this.loadedDuration));
  }

  /**
   * Pause at the current heard position. All scheduled voices are cancelled so
   * the audio stops immediately; the position is retained for resume.
   */
  pause(): void {
    if (this.state !== 'playing') return;
    this.position = clampSeconds(this.getPosition(), 0, this.loadedDuration);
    this.bumpGenerationAndTearDown();
    this.state = this.position >= this.loadedDuration - 0.001 ? 'ended' : 'paused';
  }

  /**
   * Explicit stop: silence everything and return the shared position to 0.
   * Used when loading another song or when the user presses Stop.
   */
  stop(): void {
    this.bumpGenerationAndTearDown();
    this.state = 'idle';
    this.position = 0;
    this.segmentStartPosition = 0;
    this.segmentClockOrigin = 0;
    this.scheduleCursor = 0;
  }

  /**
   * Natural end of the song: silence residual voices but keep the progress
   * parked at the end (never reset to zero). Idempotent.
   */
  complete(): void {
    if (this.state === 'ended') return;
    this.bumpGenerationAndTearDown();
    this.state = 'ended';
    this.position = this.loadedDuration;
    this.segmentStartPosition = this.loadedDuration;
    this.scheduleCursor = this.loadedNotes.length;
  }

  /**
   * Move the shared playback position to `seconds`.
   *
   * While playing this restarts the scheduler from the new offset (after
   * cancelling the previous segment's voices, so no pre-jump notes can leak).
   * While paused/ended/idle it only moves the retained position and makes no
   * sound; the next play() continues from exactly this point.
   */
  seekTo(seconds: number): void {
    if (this.loadedNotes.length === 0) return;
    const target = clampSeconds(seconds, 0, this.loadedDuration);

    if (this.state === 'playing') {
      this.startSegment(target);
      return;
    }

    // Paused / ended / idle scrub: tear down any lingering segment and store
    // the new shared position without scheduling anything.
    this.bumpGenerationAndTearDown();
    this.position = target;
    this.segmentStartPosition = target;
    this.segmentClockOrigin = 0;
    this.scheduleCursor = this.firstNoteIndexAtOrAfter(target);
    this.state = target >= this.loadedDuration - 0.001 ? 'ended' : 'paused';
  }

  /**
   * (Re)start playback of the currently loaded song from a time offset in
   * seconds. Kept as the explicit primitive behind playMIDI and legacy
   * callers; UI seek uses seekTo so paused scrubbing stays silent.
   */
  playFrom(offsetSec: number): void {
    if (this.loadedNotes.length === 0) return;
    this.startSegment(clampSeconds(offsetSec, 0, this.loadedDuration));
  }

  /**
   * Current song position in seconds. Always valid in every transport state:
   * while playing it is derived from the audio clock anchor; otherwise it is
   * the retained paused/ended/stopped position.
   */
  getPosition(): number {
    if (this.state === 'playing') {
      const heard = this.segmentStartPosition + (this.apu.getCurrentTime() - this.segmentClockOrigin);
      return clampSeconds(heard, 0, this.loadedDuration || heard);
    }
    return this.position;
  }

  /** Compatibility alias used by the original WarioPlayer bridge/tests. */
  getElapsedTime(): number {
    return this.getPosition();
  }

  getState(): PlaybackState {
    return this.state;
  }

  getIsPlaying(): boolean {
    return this.state === 'playing';
  }

  /** Snapshot for UI synchronization and diagnostics/verification. */
  getTransportSnapshot(): {
    state: PlaybackState;
    position: number;
    duration: number;
    generation: number;
    cursor: number;
    noteCount: number;
    activeVoices: number;
  } {
    return {
      state: this.state,
      position: this.getPosition(),
      duration: this.loadedDuration,
      generation: this.generation,
      cursor: this.scheduleCursor,
      noteCount: this.loadedNotes.length,
      activeVoices: this.apu.getActiveVoiceCount(),
    };
  }

  private resetTransport(): void {
    this.bumpGenerationAndTearDown();
    this.state = 'idle';
    this.position = 0;
    this.segmentStartPosition = 0;
    this.segmentStartCtxTime = 0;
    this.segmentClockOrigin = 0;
    this.scheduleCursor = 0;
  }

  /** Invalidate all stale asynchronous work and silence the APU. */
  private bumpGenerationAndTearDown(): void {
    this.generation++;
    this.stopScheduler();
    if (this.endTimer !== null) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    this.apu.stopAll();
  }

  /**
   * Start a fresh scheduling segment at `offset` (song seconds). This is the
   * single implementation behind play() resume, seek-while-playing and
   * playMIDI/playFrom. Every call fully replaces the previous segment.
   */
  private startSegment(offsetSec: number): void {
    const offset = clampSeconds(offsetSec, 0, this.loadedDuration);

    // New generation first: any old interval/timer callback becomes a no-op.
    this.generation++;
    const generation = this.generation;

    this.stopScheduler();
    if (this.endTimer !== null) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    // Kill every voice (including future-scheduled ones) from the old segment.
    this.apu.stopAll();

    this.segmentStartPosition = offset;
    this.position = offset;
    this.segmentStartCtxTime = this.apu.getCurrentTime();
    // Song time `offset` is mapped to this context time (one small lead ahead).
    this.segmentClockOrigin = this.segmentStartCtxTime + this.START_LEAD_SECONDS;
    this.state = 'playing';
    this.scheduleCursor = this.firstNoteIndexAtOrAfter(offset);

    this.scheduleNextBatch(generation);
    this.startScheduler(generation);

    // Backstop for natural end. The UI clock usually completes the transport
    // a touch earlier; this timer guarantees the segment settles at the end
    // even if the UI interval is throttled.
    const remainingMs = Math.max(0, (this.loadedDuration - offset) * 1000);
    this.endTimer = setTimeout(() => {
      this.endTimer = null;
      if (generation !== this.generation || this.state !== 'playing') return;
      this.complete();
    }, remainingMs + this.END_TAIL_MS);
  }

  /** First index whose note starts at or after `offset` (notes are sorted). */
  private firstNoteIndexAtOrAfter(offset: number): number {
    const notes = this.loadedNotes;
    let lo = 0;
    let hi = notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (notes[mid].startTime < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Map a song-time offset to an absolute AudioContext time for this segment. */
  private songTimeToContextTime(songTime: number): number {
    return this.segmentClockOrigin + (songTime - this.segmentStartPosition);
  }

  /**
   * Render the currently loaded song to an AudioBuffer offline (faster than
   * real time). Used to export a WAV. Returns null if nothing is loaded.
   *
   * The export always renders from song time 0 with the exact cached note
   * list and the same per-channel timbre settings as live playback, so the
   * first 30 seconds match what is heard from the start regardless of the
   * current pause/seek position or previous playback. Note scheduling is
   * chunked with event-loop yields so dense songs do not freeze the page, and
   * no notes are dropped or subsampled.
   */
  async renderToBuffer(
    sampleRate: number = 22050,
    maxSeconds: number = 30,
    onProgress?: (fraction: number) => void
  ): Promise<AudioBuffer | null> {
    if (this.loadedNotes.length === 0) return null;

    // Bound the clip to the first `maxSeconds` plus a short release tail and
    // use a chiptune-appropriate sample rate so exports stay fast and small.
    const clipSeconds = Math.min(this.loadedDuration, maxSeconds);
    const totalDuration = clipSeconds + 0.5; // small release tail
    const notes = this.loadedNotes.filter((n) => n.startTime < clipSeconds);

    const offline = new OfflineAudioContext(2, Math.ceil(totalDuration * sampleRate), sampleRate);
    // Match the live master level (setVolume may have moved it from default).
    const offlineApu = new GameBoyAPU(offline as unknown as AudioContext, {
      ...this.config,
      masterVolume: this.apu.getMasterVolume(),
    });

    // Re-apply the per-channel settings this arrangement used, in the same
    // way prepare() applied them to the live APU (duty / wave preset / noise
    // mode are part of each voice's timbre).
    for (const a of this.loadedAssignments) {
      if (a.channelId.startsWith('p') && a.dutyCycle !== undefined) {
        offlineApu.setPulseDuty(a.channelId as never, a.dutyCycle);
      } else if (a.channelId.startsWith('w') && a.wavePreset) {
        offlineApu.setWavePreset(a.channelId as never, a.wavePreset);
      } else if (a.channelId.startsWith('n') && a.noiseMode) {
        offlineApu.setNoiseMode(a.channelId as never, a.noiseMode);
      }
    }

    // Schedule in chunks and yield between chunks so the UI remains responsive
    // and the export progress callback can paint.
    const CHUNK_SIZE = 256;
    for (let i = 0; i < notes.length; i++) {
      offlineApu.scheduleNote(notes[i]);
      if ((i + 1) % CHUNK_SIZE === 0 && i + 1 < notes.length) {
        onProgress?.(0.05 + 0.55 * ((i + 1) / notes.length));
        await yieldToEventLoop();
      }
    }
    onProgress?.(0.65);

    const rendered = await offline.startRendering();
    onProgress?.(0.9);
    return rendered;
  }
  
  /**
   * Convert tonejs/midi tracks to our format.
   */
  private convertMIDITracks(midi: InstanceType<typeof Midi>): MIDITrack[] {
    return midi.tracks.map((track) => ({
      channel: track.channel,
      name: track.name,
      notes: track.notes.map(note => ({
        midi: note.midi,
        time: note.time,
        duration: note.duration,
        velocity: Math.round(note.velocity * 127),
      })),
    }));
  }
  
  /**
   * Convert MIDI notes to GB channel notes using assignments.
   */
  private convertToGBNotes(
    tracks: MIDITrack[],
    assignments: ChannelAssignment[]
  ): ChannelNote[] {
    const gbNotes: ChannelNote[] = [];
    
    for (const assignment of assignments) {
      const track = tracks[assignment.trackIndex];
      if (!track || track.notes.length === 0) continue;
      
      // Apply channel-specific settings
      this.applyChannelSettings(assignment);
      
      // Get notes from track
      let notes: ArpNote[] = track.notes.map(n => ({
        midiNote: n.midi,
        time: n.time,
        duration: n.duration,
        velocity: n.velocity,
      }));
      
      // Apply arpeggiator if needed
      if (assignment.shouldArpeggiate) {
        notes = this.arpeggiator.arpeggiate(notes);
      }
      
      // Convert to ChannelNote format
      for (const note of notes) {
        gbNotes.push({
          channel: assignment.channelId,
          midiNote: note.midiNote,
          startTime: note.time,
          duration: note.duration,
          velocity: note.velocity,
        });
      }
    }
    
    // Sort by start time for efficient scheduling
    return gbNotes.sort((a, b) => a.startTime - b.startTime);
  }
  
  /**
   * Apply channel-specific settings from assignment.
   */
  private applyChannelSettings(assignment: ChannelAssignment): void {
    const { channelId, dutyCycle, wavePreset, noiseMode } = assignment;
    
    if (channelId.startsWith('p') && dutyCycle !== undefined) {
      this.apu.setPulseDuty(channelId as any, dutyCycle);
    }
    
    if (channelId.startsWith('w') && wavePreset) {
      this.apu.setWavePreset(channelId as any, wavePreset);
    }
    
    if (channelId.startsWith('n') && noiseMode) {
      this.apu.setNoiseMode(channelId as any, noiseMode);
    }
  }
  
  /**
   * Schedule notes within the lookahead window for the current segment.
   * The generation guard makes a stale scheduler (from a segment that was
   * replaced by a rapid pause/seek) a complete no-op.
   */
  private scheduleNextBatch(generation: number): void {
    if (generation !== this.generation || this.state !== 'playing') return;

    const currentTime = this.apu.getCurrentTime();
    const heardPosition = this.segmentStartPosition + (currentTime - this.segmentClockOrigin);
    const scheduleUntil = heardPosition + this.SCHEDULE_AHEAD_TIME;

    while (this.scheduleCursor < this.loadedNotes.length) {
      const note = this.loadedNotes[this.scheduleCursor];

      // If note is beyond our scheduling window, wait for the next tick.
      if (note.startTime > scheduleUntil) {
        break;
      }

      // Map song time onto this segment's AudioContext timeline.
      this.apu.scheduleNote({
        ...note,
        startTime: this.songTimeToContextTime(note.startTime),
      });

      this.scheduleCursor++;
    }

    // Every note has been handed to the audio graph; the interval is no longer
    // needed (voices end on their own; the end timer settles the transport).
    if (this.scheduleCursor >= this.loadedNotes.length) {
      this.stopScheduler();
    }
  }

  /**
   * Start the progressive scheduler for one segment generation.
   */
  private startScheduler(generation: number): void {
    this.stopScheduler();

    this.schedulerInterval = setInterval(() => {
      if (generation !== this.generation) {
        this.stopScheduler();
        return;
      }
      if (this.state !== 'playing') {
        this.stopScheduler();
        return;
      }

      this.scheduleNextBatch(generation);
    }, this.SCHEDULER_INTERVAL_MS);
  }

  /**
   * Stop the progressive scheduler.
   */
  private stopScheduler(): void {
    if (this.schedulerInterval) {
      clearInterval(this.schedulerInterval);
      this.schedulerInterval = null;
    }
  }

  /**
   * Get current playback info.
   */
  getPlaybackInfo(): PlaybackInfo | null {
    return this.currentPlaybackInfo;
  }
  
  /**
   * Set master volume.
   */
  setVolume(volume: number): void {
    this.apu.setMasterVolume(volume);
  }
  
  /**
   * Get master volume.
   */
  getVolume(): number {
    return this.apu.getMasterVolume();
  }
  
  /**
   * Resume audio context (required after user interaction in most browsers).
   */
  async resume(): Promise<void> {
    await this.apu.resume();
  }
  
  /**
   * Enable or disable the arranger.
   */
  setArrangerEnabled(enabled: boolean): void {
    this.config.enableArranger = enabled;
    console.log(`Arranger ${enabled ? 'enabled' : 'disabled'}`);
  }
  
  /**
   * Check if arranger is enabled.
   */
  isArrangerEnabled(): boolean {
    return this.config.enableArranger ?? true;
  }
  
  /**
   * Get the arranger instance for configuration.
   */
  getArranger(): GameBoyArranger {
    return this.arranger;
  }
  
  /**
   * Parse MIDI without playing (for analysis/preview).
   */
  analyzeMIDI(midiData: ArrayBuffer): {
    duration: number;
    trackCount: number;
    noteCount: number;
    bpm: number;
    assignments: ChannelAssignment[];
  } {
    const midi = new Midi(midiData);
    const tracks = this.convertMIDITracks(midi);
    const assignments = this.mapper.mapTracks(tracks);
    
    return {
      duration: midi.duration,
      trackCount: midi.tracks.length,
      noteCount: midi.tracks.reduce((sum, t) => sum + t.notes.length, 0),
      bpm: midi.header.tempos[0]?.bpm || this.config.defaultBPM,
      assignments,
    };
  }
  
  /**
   * Get detailed track analysis.
   */
  getTrackAnalysis(midiData: ArrayBuffer) {
    const midi = new Midi(midiData);
    const tracks = this.convertMIDITracks(midi);
    return this.mapper.analyzeTracks(tracks);
  }
}
