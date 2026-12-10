import { GameBoyPlayer, type PlaybackState } from '../../src-v2/core/GameBoyPlayer';
import { audioBufferToWavBytesAsync } from '../utils/export';
import { unlockAudio } from '../utils/audioUnlock';

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Bridges the main player controls to the Game Boy synthesis engine.
 *
 * This facade is the single place the UI talks to the transport: pause,
 * resume, seek and stop all operate on the engine's one shared position, and
 * export always renders the cached arrangement from the start, independent of
 * the current transport position.
 */
export class WarioPlayer {
  private player: GameBoyPlayer | null = null;
  private volume = 0.8;
  private duration = 0;

  // Coalesce concurrent export requests so rapid double-clicks never start
  // two offline renders at once.
  private exportPromise: Promise<Uint8Array> | null = null;
  // Bumped on every prepare so an export render started for an older song can
  // never populate the cache of the newly prepared arrangement.
  private prepareEpoch = 0;
  // The canonical first-30-seconds WAV for the currently prepared song.
  // Rendering is always from song time 0 with the cached arrangement, so the
  // result is independent of pause/seek position and prior playback. Caching
  // it makes every later export byte-identical (repeated downloads are stable
  // and instant) and avoids re-rendering the same clip. Invalidated by prepare().
  private cachedWav: Uint8Array | null = null;

  async prepare(buffer: ArrayBuffer): Promise<void> {
    const context = await unlockAudio();
    this.player ??= new GameBoyPlayer({}, context);
    // Stop any previous segment and reset the shared position before loading
    // the new arrangement.
    this.player.stop();
    const info = this.player.prepareMIDI(buffer);
    if (!info.noteCount || info.duration <= 0) {
      throw new Error('No playable notes found in this MIDI.');
    }
    this.duration = info.duration;
    this.player.setVolume(this.volume);
    // New song -> the cached export belongs to the previous arrangement.
    this.prepareEpoch++;
    this.cachedWav = null;
  }

  /** Resume playback from the retained position (or from 0 after stop/end). */
  async play(): Promise<void> {
    if (!this.player) return;
    await this.player.play();
  }

  /** Pause and retain the current heard position. */
  pause(): void {
    this.player?.pause();
  }

  /** Explicit stop: silence immediately and reset position to 0. */
  stop(): void {
    this.player?.stop();
  }

  /** Natural end: silence and park the position at the duration. */
  complete(): void {
    this.player?.complete();
  }

  /** Seek by fraction (0..1) of the song duration. Works while playing or paused. */
  seek(progress: number): void {
    this.seekSeconds(clamp01(progress) * this.duration);
  }

  /** Seek to an absolute song time in seconds. */
  seekSeconds(seconds: number): void {
    if (!this.player) return;
    const target = Number.isFinite(seconds) ? Math.max(0, Math.min(this.duration, seconds)) : 0;
    this.player.seekTo(target);
  }

  setVolume(volume: number): void {
    this.volume = clamp01(volume);
    this.player?.setVolume(this.volume);
  }

  getDuration(): number {
    return this.duration;
  }

  /** The one shared playback position in seconds, in every transport state. */
  getCurrentTime(): number {
    if (!this.player) return 0;
    return Math.max(0, Math.min(this.duration, this.player.getPosition()));
  }

  getProgress(): number {
    return this.duration > 0 ? this.getCurrentTime() / this.duration : 0;
  }

  getState(): PlaybackState | 'unloaded' {
    return this.player ? this.player.getState() : 'unloaded';
  }

  /** Diagnostics snapshot forwarded from the engine. */
  getTransportSnapshot() {
    return this.player?.getTransportSnapshot() ?? null;
  }

  hasGeneratedContent(): boolean {
    return this.duration > 0;
  }

  /**
   * Render the first up-to-30 seconds of the loaded arrangement to WAV bytes.
   *
   * The canonical clip is rendered once from song time 0 using the cached
   * notes and channel timbre settings (identical to hearing the song from the
   * start), then cached for the lifetime of the prepared song. Therefore the
   * result is unaffected by the current pause/seek position or previous
   * playback, and repeated exports return byte-identical bytes. Scheduling and
   * WAV encoding yield to the event loop so the page stays responsive;
   * concurrent calls share one render.
   */
  async exportMotifWAVBytes(onProgress?: (fraction: number) => void): Promise<Uint8Array> {
    if (this.cachedWav) return this.cachedWav;
    if (this.exportPromise) return this.exportPromise;

    const epoch = this.prepareEpoch;
    const promise = this.renderWav(onProgress)
      .then((bytes) => {
        // Only cache if this render still belongs to the current song.
        if (epoch === this.prepareEpoch) this.cachedWav = bytes;
        return bytes;
      })
      .finally(() => {
        if (this.exportPromise === promise) this.exportPromise = null;
      });
    this.exportPromise = promise;
    return promise;
  }

  private async renderWav(onProgress?: (fraction: number) => void): Promise<Uint8Array> {
    if (!this.player) throw new Error('Nothing to export.');

    const buffer = await this.player.renderToBuffer(22050, 30, (fraction) => {
      onProgress?.(fraction);
    });
    if (!buffer) throw new Error('Nothing to export.');

    return audioBufferToWavBytesAsync(buffer, (encodeFraction) => {
      // Encoding occupies the final 10% of the reported progress.
      onProgress?.(0.9 + 0.1 * encodeFraction);
    });
  }
}
