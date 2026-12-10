/**
 * Test harness for SoundOutput queue tests: a deterministic stand-in AudioContext with a modeled source
 * lifecycle, and a synthetic but DRIVER1-shaped image (fixed driver offsets, OPL channel table, silence
 * list, frequency/block tables, song/sound banks and instrument records) with two looping songs an
 * octave apart. This lets the queue coherence scenarios run with no copyrighted game data.
 */
import { SoundOutput } from '../../src/hal/audio/SoundOutput';

export const SR = 48000;
export const CHUNK_SECONDS = 0.05;

// Driver offsets (mirror src/engine/sound/driver.ts).
export const CHANNEL_OPS = 0x1038;
const SILENCE_LIST = 0x104A;
const PIT_DIVISOR = 0x1254;
const TEMPO_A = 0x125E, TEMPO_B = 0x125F;
const SONG_BANK_PTR = 0x13F0, BANK_PTR = 0x13F2, INSTRUMENT_PTR = 0x13F4;
const BLOCK_TABLE = 0x09D3, FNUM_TABLE = 0x0A38;
const SONG_BANK = 0x2000, SOUND_BANK = 0x2400, INST_AREA = 0x2800;
const SONG1_HEADER = 0x2010, SONG2_HEADER = 0x2020;
const SEQ_A = 0x2200, SEQ_B = 0x2280, SEQ_SFX = 0x2420;
const INST0 = INST_AREA + 0x80;
const INST1 = INST0 + 16;

export class FakeBuffer {
  readonly data: Float32Array;
  constructor(readonly length: number) { this.data = new Float32Array(length); }
  getChannelData(): Float32Array { return this.data; }
}

export interface FakeSourceNode {
  buffer?: FakeBuffer;
  onended: (() => void) | null;
  at: number;
  duration: number;
  state: 'scheduled' | 'playing' | 'ended' | 'stopped';
  connect(): void;
  start(at?: number): void;
  stop(): void;
}

export class FakeContext {
  currentTime = 0;
  readonly sampleRate = SR;
  state: 'running' | 'suspended' = 'running';
  readonly scheduled: { at: number; buffer: FakeBuffer; source: FakeSource }[] = [];
  readonly live = new Set<FakeSource>();
  suspendCalls = 0;
  resumeCalls = 0;
  createGain(): { gain: { value: number }; connect(): void } {
    return { gain: { value: 0 }, connect: () => undefined };
  }
  createBuffer(_channels: number, length: number): FakeBuffer { return new FakeBuffer(length); }
  createBufferSource(): FakeSource { return new FakeSource(this); }
  get destination(): unknown { return {}; }
  suspend(): Promise<void> { this.state = 'suspended'; this.suspendCalls++; return Promise.resolve(); }
  resume(): Promise<void> { this.state = 'running'; this.resumeCalls++; return Promise.resolve(); }

  /** Advance the clock and move source lifecycles with it (the fake's own playback model). */
  advance(seconds: number): void {
    this.currentTime += seconds;
    for (const s of [...this.live]) {
      if (s.at <= this.currentTime) s.state = 'playing';
      if (s.at + s.duration <= this.currentTime) s.finish();
    }
  }
}

export class FakeSource implements FakeSourceNode {
  buffer?: FakeBuffer;
  onended: (() => void) | null = null;
  at = 0;
  duration = 0;
  state: FakeSourceNode['state'] = 'scheduled';
  constructor(private readonly ctx: FakeContext) {}
  connect(): void { /* graph is a no-op */ }
  start(at?: number): void {
    this.at = at ?? this.ctx.currentTime;
    this.duration = (this.buffer?.length ?? 0) / this.ctx.sampleRate;
    this.state = 'scheduled';
    this.ctx.live.add(this);
    this.ctx.scheduled.push({ at: this.at, buffer: this.buffer!, source: this });
  }
  stop(): void {
    if (this.state === 'ended' || this.state === 'stopped') return;
    this.state = 'stopped';
    this.ctx.live.delete(this);
  }
  finish(): void {
    if (this.state === 'ended' || this.state === 'stopped') return;
    this.state = 'ended';
    this.ctx.live.delete(this);
    this.onended?.();
  }
}

/** Build the smallest DRIVER1-shaped image the port can boot and play two distinct looping songs on. */
export function makeImage(): Uint8Array {
  const d = new Uint8Array(0x4000);
  const w = (at: number, v: number): void => { d[at] = v & 0xFF; d[at + 1] = (v >> 8) & 0xFF; };
  const b = (at: number, v: number): void => { d[at] = v & 0xFF; };

  // CHANNEL_OPS: per OPL channel, low byte = modulator operator offset, high = carrier.
  const ops = [0x0300, 0x0401, 0x0502, 0x0B08, 0x0C09, 0x0D0A, 0x1310, 0x1411, 0x1512];
  ops.forEach((v, i) => w(CHANNEL_OPS + i * 2, v));

  // SILENCE_LIST at 0x104A: the driver's reset pairs, terminated by 0000.
  let p = SILENCE_LIST;
  const pair = (reg: number, value: number): void => { w(p, reg | (value << 8)); p += 2; };
  for (let reg = 0x60; reg <= 0x75; reg++) pair(reg, 0xFF);   // AR/DR: fastest attack/decay
  for (let reg = 0x80; reg <= 0x95; reg++) pair(reg, 0xFF);   // SL/RR: fastest release
  for (let ch = 0; ch < 9; ch++) pair(0xB0 + ch, 0x00);       // all keys off
  pair(0xBD, 0x00); pair(0x08, 0x00); pair(0x01, 0x20);
  w(p, 0x0000);

  // Frequency tables. The FNUM table is 0x300 words at 0x0A38 and runs exactly to CHANNEL_OPS at
  // 0x1038; the block table at 0x09D3 must only be written for the notes this image uses, because its
  // upper bytes overlap the start of the FNUM table. Both C pitch classes used below index FNUM entry 0
  // (note mod 12 == 0); the block byte carries the octave.
  for (let i = 0; i < 0x300; i++) w(FNUM_TABLE + i * 2, 345);  // fnum 345 at block 3 = C3
  b(BLOCK_TABLE + 48, 0x0C);     // MIDI 48 / event 0x30 with the record offset: block 3 shifted to B0 bits
  b(BLOCK_TABLE + 72, 0x14);     // MIDI 72 / event 0x48: block 5 -> C5 an octave and a fifth... two octaves up
  b(BLOCK_TABLE + 60, 0x10);    // the sound-1 effect note: block 4

  // The driver's 129-byte attenuation table at 0x10CC maps its loudness index to a 6-bit OPL TL. A
  // constant moderate TL keeps the synthetic organs tonal instead of pinning every operator to full blast
  // (which would turn FM into noise and break zero-crossing pitch checks).
  for (let i = 0; i < 129; i++) b(0x10CC + i, 12);

  w(PIT_DIVISOR, 0x4287);
  b(TEMPO_A, 0x64); b(TEMPO_B, 0x64);                           // tempo bytes 100*100: brisk sequencer

  w(SONG_BANK_PTR, SONG_BANK);
  w(BANK_PTR, SOUND_BANK);
  w(INSTRUMENT_PTR, INST_AREA);

  // Song bank layout (see SoundDriver.startSong): byte count at +0, a word table-relative offset at
  // +1..+2, and the header-offset table at bank + that offset. Packed: tableRel = 3, table at +3.
  b(SONG_BANK, 2); w(SONG_BANK + 1, 3);
  w(SONG_BANK + 3, SONG1_HEADER - SONG_BANK);
  w(SONG_BANK + 5, SONG2_HEADER - SONG_BANK);

  // Header 1: tempo 0x6464, one track at SEQ_A.
  w(SONG1_HEADER, 0x6464); b(SONG1_HEADER + 2, 1);
  w(SONG1_HEADER + 3, SEQ_A - SONG_BANK);
  // Header 2: same tempo, one track at SEQ_B.
  w(SONG2_HEADER, 0x6464); b(SONG2_HEADER + 2, 1);
  w(SONG2_HEADER + 3, SEQ_B - SONG_BANK);

  // Sequence A: initial delta 20, channel 0 (installs the operator pair), instrument 0, delta 0, note
  // C3 (0x30; the record's +0x18 note offset makes it MIDI 48) vel 127, delta 64, loop to the start.
  // The channel event must precede the instrument event: loadInstrument addresses operators through the
  // slot's ops word that useChannel installs.
  const seqA = [0x14, 0x80, 0x00, 0x92, 0x00, 0x05, 0x30, 0x7F, 0x40, 0x98];
  seqA.forEach((v, i) => b(SEQ_A + i, v));
  // Sequence B: instrument 1 and C5 (0x48), otherwise the same loop.
  const seqB = [0x14, 0x80, 0x00, 0x92, 0x01, 0x05, 0x48, 0x7F, 0x40, 0x98];
  seqB.forEach((v, i) => b(SEQ_B + i, v));

  // Sound bank layout (SoundDriver.sequenceStart): byte count at +0, then one relative sequence offset
  // word per sound starting at +1 (sound n reads bank + word(bank + 1 + (n-1)*2)).
  b(SOUND_BANK, 1);
  w(SOUND_BANK + 1, SEQ_SFX - SOUND_BANK);
  const sfx = [0x00, 0x92, 0x00, 0x05, 0x3C, 0x7F, 0x10, 0x90, 0x3C, 0x05, 0x91];
  sfx.forEach((v, i) => b(SEQ_SFX + i, v));

  // Two organ-ish 16-byte instrument records: fast attack, frozen decay at peak, fast release,
  // multiplier 1, sine wave, FM (connection 0), note offset 0x18.
  const instr = (at: number): void => {
    b(at + 0, 0xF0);   // modulator AR=15, DR=0
    b(at + 1, 0xF0);   // carrier AR=15, DR=0
    b(at + 2, 0x0F);   // modulator SL=0, RR=15
    b(at + 3, 0x0F);   // carrier SL=0, RR=15
    b(at + 4, 0x01);   // modulator MULT=1
    b(at + 5, 0x01);   // carrier MULT=1
    b(at + 6, 0x00);   // modulator waveform sine
    b(at + 7, 0x00);   // carrier waveform sine
    b(at + 8, 0x18);   // note offset
    b(at + 9, 0x01);   // 0xC0: additive synthesis (bit 0), no feedback -> clean two-sine tone
    b(at + 10, 0x00);  // modulator level bytes (the attenuation table maps the index to TL 12)
    b(at + 11, 0x00);  // carrier level
    b(at + 12, 0x00);  // key-scale bits
    b(at + 13, 0x00); b(at + 14, 0x00); b(at + 15, 0x00);
  };
  instr(INST0);
  instr(INST1);
  return d;
}

export interface Harness { out: SoundOutput; ctx: FakeContext }

export function boot(): Harness {
  const ctx = new FakeContext();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).AudioContext = function (this: unknown) { return ctx; };
  const out = new SoundOutput(makeImage());
  out.start();
  return { out, ctx };
}

export function peakOf(buf: FakeBuffer): number {
  let peak = 0;
  for (const v of buf.data) peak = Math.max(peak, Math.abs(v));
  return peak;
}

/** Dominant frequency of rendered (resampled at `rate`) PCM by rising zero crossings. */
export function fundamentalAtRate(data: Float32Array, rate: number): number {
  let crossings = 0, first = -1, last = -1;
  for (let i = 1; i < data.length; i++) {
    if (data[i - 1]! <= 0 && data[i]! > 0) { crossings++; if (first < 0) first = i; last = i; }
  }
  if (crossings < 2) return 0;
  return (crossings - 1) * rate / (last - first);
}

export function concatBuffers(list: { buffer: FakeBuffer }[]): Float32Array {
  const total = list.reduce((n, s) => n + s.buffer.length, 0);
  const all = new Float32Array(total);
  let off = 0;
  for (const s of list) { all.set(s.buffer.data, off); off += s.buffer.length; }
  return all;
}
