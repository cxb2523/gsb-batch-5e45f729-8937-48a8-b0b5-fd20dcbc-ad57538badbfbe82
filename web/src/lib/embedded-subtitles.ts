import type { SubtitleTrackSpec } from './types.ts';

const managedTracks = new WeakSet<TextTrack>();
const retiredTracks = new WeakSet<TextTrack>();

export function managedSubtitle(video: HTMLVideoElement, label: string, language = '') {
  const track = video.addTextTrack('subtitles', label, language);
  managedTracks.add(track);
  track.mode = 'hidden';
  return {
    track,
    remove() {
      retiredTracks.add(track);
      track.mode = 'hidden';
      for (const cue of Array.from(track.cues ?? [])) track.removeCue(cue);
      track.mode = 'disabled';
      video.textTracks.dispatchEvent(new Event('change'));
    },
  };
}

export function visibleSubtitleTrack(track: TextTrack, hls: unknown): boolean {
  return (
    !retiredTracks.has(track) && (!hls || managedTracks.has(track)) && ['subtitles', 'captions'].includes(track.kind)
  );
}

function cueTime(value: string): number {
  // FFmpeg's WebVTT muxer emits MM:SS.mmm for sub-hour content, while other
  // sources use the full HH:MM:SS.mmm form; SRT may use a comma fraction.
  const parts = value.trim().replace(',', '.').split(':');
  if (parts.length < 2 || parts.length > 3) return Number.NaN;
  const numbers = parts.map(part => Number(part));
  if (!numbers.every(Number.isFinite)) return Number.NaN;
  return numbers.reduce((total, part) => total * 60 + part, 0);
}

/** Parse one SRT/WebVTT block into a cue; returns null when the block has no timing line. */
export function parseSubtitleBlock(block: string): { from: number; to: number; text: string } | null {
  const lines = block.replace(/^\uFEFF/, '').split(/\r?\n/);
  const timing = lines.findIndex(line => line.includes(' --> '));
  if (timing < 0) return null;
  const [start, finish] = lines[timing].split(' --> ');
  const from = cueTime(start ?? '');
  const to = cueTime((finish ?? '').split(/\s+/)[0] ?? '');
  if (!(from >= 0 && to > from && Number.isFinite(to))) return null;
  const text = lines
    .slice(timing + 1)
    .join('\n')
    .trim();
  if (!text) return null;
  return { from, to, text };
}

export type SubtitleWriter = (bytes?: Uint8Array) => void;

/**
 * Build the per-language subtitle channel. The TextTrack is created once per
 * playback session and reused across every seek restart; the dedupe set lives on
 * the track closure so cues re-emitted by a new seek stream (same absolute
 * timeline) are never added twice, while the currently displayed cue is never
 * cleared during a re-fetch.
 */
export function embeddedSubtitles(
  video: HTMLVideoElement,
  subtitles: SubtitleTrackSpec[],
  signal: AbortSignal,
): Array<() => SubtitleWriter> {
  const preferred = subtitles.findIndex(track => track.lang === 'zh-Hans');
  return subtitles.map(({ lang, label }, index) => {
    const entry = managedSubtitle(video, label, lang);
    const track = entry.track;
    track.mode = index === (preferred === -1 ? 0 : preferred) ? 'showing' : 'hidden';
    signal.addEventListener('abort', () => entry.remove(), { once: true });
    const seen = new Set<string>();
    return () => {
      const decoder = new TextDecoder();
      let pending = '';
      const addCue = (cue: { from: number; to: number; text: string }) => {
        const key = `${cue.from.toFixed(3)}/${cue.to.toFixed(3)}/${cue.text}`;
        if (seen.has(key)) return;
        seen.add(key);
        track.addCue(new VTTCue(cue.from, cue.to, cue.text));
      };
      const ingest = (chunk: string, flush: boolean) => {
        pending += chunk.replace(/\r\n?/g, '\n');
        let separator: number;
        while ((separator = pending.indexOf('\n\n')) !== -1) {
          const block = pending.slice(0, separator);
          pending = pending.slice(separator + 2);
          const cue = parseSubtitleBlock(block);
          if (cue) addCue(cue);
        }
        if (flush && pending.trim()) {
          const cue = parseSubtitleBlock(pending);
          pending = '';
          if (cue) addCue(cue);
        }
      };
      return (bytes?: Uint8Array) => {
        if (bytes === undefined) {
          ingest(decoder.decode(), true);
          return;
        }
        ingest(decoder.decode(bytes, { stream: true }), false);
      };
    };
  });
}

// Each record begins with its channel and payload length as two big-endian uint32 values.
export async function* splitMedia(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  subtitles: SubtitleWriter[],
): AsyncGenerator<Uint8Array> {
  const header = new Uint8Array(8);
  let filled = 0;
  let remaining = 0;
  let channel = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    for (let offset = 0; offset < value.length;) {
      if (!remaining) {
        const size = Math.min(8 - filled, value.length - offset);
        header.set(value.subarray(offset, offset + size), filled);
        filled += size;
        offset += size;
        if (filled < 8) continue;
        const data = new DataView(header.buffer);
        channel = data.getUint32(0);
        remaining = data.getUint32(4);
        filled = 0;
        if (!remaining || channel > subtitles.length) throw new Error('原画字幕数据格式无效。');
      }
      const size = Math.min(remaining, value.length - offset);
      if (!size) continue;
      const bytes = value.subarray(offset, offset + size);
      offset += size;
      remaining -= size;
      if (channel === 0) yield bytes;
      else subtitles[channel - 1](bytes);
    }
  }
  if (filled || remaining) throw new Error('原画字幕数据传输中断。');
  for (const finish of subtitles) finish();
}
