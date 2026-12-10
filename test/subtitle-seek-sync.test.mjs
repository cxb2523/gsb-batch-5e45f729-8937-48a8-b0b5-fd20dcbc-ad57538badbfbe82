import assert from 'node:assert/strict';
import { test } from 'node:test';
import { embeddedSubtitles, parseSubtitleBlock, splitMedia } from '../web/src/lib/embedded-subtitles.ts';

class FakeVTTCue {
  constructor(startTime, endTime, text) {
    this.startTime = startTime;
    this.endTime = endTime;
    this.text = text;
  }
}

function makeVideo() {
  const textTracks = new EventTarget();
  const tracks = [];
  const video = new EventTarget();
  video.textTracks = textTracks;
  video.addTextTrack = (kind, label, language) => {
    const track = new EventTarget();
    track.kind = kind;
    track.label = label;
    track.language = language;
    track.mode = 'hidden';
    track.cues = [];
    track.addCue = cue => track.cues.push(cue);
    track.removeCue = cue => {
      const index = track.cues.indexOf(cue);
      if (index >= 0) track.cues.splice(index, 1);
    };
    tracks.push(track);
    textTracks.dispatchEvent(new Event('addtrack'));
    return track;
  };
  return { video, tracks, textTracks };
}

function frame(channel, payload) {
  const header = new Uint8Array(8);
  const view = new DataView(header.buffer);
  view.setUint32(0, channel);
  view.setUint32(4, payload.length);
  return Buffer.concat([Buffer.from(header), Buffer.from(payload)]);
}

test('parseSubtitleBlock reads WebVTT timing with millisecond offsets and cue settings', () => {
  const cue = parseSubtitleBlock('00:01:02.250 --> 00:01:05.500 align:start position:10%\nHello world');
  assert.deepEqual(cue, { from: 62.25, to: 65.5, text: 'Hello world' });
  const srt = parseSubtitleBlock('00:00:01,500 --> 00:00:04,000\n第一行\n第二行');
  assert.deepEqual(srt, { from: 1.5, to: 4, text: '第一行\n第二行' });
  // The bundled FFmpeg WebVTT muxer emits MM:SS.mmm for sub-hour titles.
  const short = parseSubtitleBlock('00:05.005 --> 00:07.005\nCue at five');
  assert.deepEqual(short, { from: 5.005, to: 7.005, text: 'Cue at five' });
  assert.equal(parseSubtitleBlock('WEBVTT\n\nNOTE a comment'), null);
});

test('seek restarts reuse one subtitle track and dedupe re-emitted cues without clearing', () => {
  const originalVTTCue = globalThis.VTTCue;
  globalThis.VTTCue = FakeVTTCue;
  try {
    const { video, tracks } = makeVideo();
    const controller = new AbortController();
    const factories = embeddedSubtitles(video, [{ lang: 'zh-Hans', label: '简体中文' }], controller.signal);

    assert.equal(tracks.length, 1, 'one TextTrack per subtitle language for the whole session');
    assert.equal(tracks[0].mode, 'showing', 'preferred Chinese track is visible');

    // First stream (start=0) contributes cues at 5s and 15s.
    const writerA = factories[0]();
    writerA(
      new TextEncoder().encode(
        [
          'WEBVTT',
          '',
          '00:00:05.005 --> 00:00:07.005',
          'Cue at five',
          '',
          '00:00:15.005 --> 00:00:17.505',
          'Cue at fifteen',
          '',
          '',
        ].join('\n'),
      ),
    );
    writerA();
    assert.equal(tracks[0].cues.length, 2);
    assert.deepEqual(
      tracks[0].cues.map(cue => cue.startTime),
      [5.005, 15.005],
    );

    // Seek to ~30s: a fresh parser/writer (new fetch) shares the track and the
    // session dedupe set. The 15s cue may be re-emitted at the boundary.
    const writerB = factories[0]();
    writerB(
      new TextEncoder().encode(
        [
          'WEBVTT',
          '',
          '00:00:15.005 --> 00:00:17.505',
          'Cue at fifteen',
          '',
          '00:00:25.005 --> 00:00:27.005',
          'Cue at twenty five',
          '',
          '00:00:35.005 --> 00:00:37.005',
          'Cue at thirty five',
          '',
          '',
        ].join('\n'),
      ),
    );
    writerB();

    assert.equal(tracks.length, 1, 'seek restarts must not add TextTracks');
    assert.equal(tracks[0].cues.length, 4, 'overlapping cue is not duplicated; new cues are appended');
    assert.deepEqual(
      tracks[0].cues.map(cue => cue.startTime),
      [5.005, 15.005, 25.005, 35.005],
    );
    assert.equal(tracks[0].cues[3].text, 'Cue at thirty five');

    // Teardown removes the track's cues and disables it (page leave / stop).
    controller.abort();
    assert.equal(tracks[0].mode, 'disabled');
    assert.equal(tracks[0].cues.length, 0);
  } finally {
    if (originalVTTCue === undefined) delete globalThis.VTTCue;
    else globalThis.VTTCue = originalVTTCue;
  }
});

test('splitMedia demultiplexes framed channels across arbitrary chunk boundaries', async () => {
  const originalVTTCue = globalThis.VTTCue;
  globalThis.VTTCue = FakeVTTCue;
  try {
    const mediaA = new Uint8Array([0, 1, 2, 3, 4]);
    const mediaB = new Uint8Array([9, 8, 7]);
    const vtt = new TextEncoder().encode('00:00:01.000 --> 00:00:02.000\nHi there\n\n');
    const wire = Buffer.concat([frame(0, mediaA), frame(1, vtt), frame(0, mediaB)]);

    const chunks = [];
    for (let offset = 0; offset < wire.length; offset += 7) chunks.push(wire.subarray(offset, offset + 7));
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

    const { video, tracks } = makeVideo();
    const factories = embeddedSubtitles(video, [{ lang: 'en', label: 'English' }], new AbortController().signal);
    const writers = factories.map(createWriter => createWriter());

    const mediaParts = [];
    for await (const part of splitMedia(stream.getReader(), writers)) mediaParts.push(Buffer.from(part));

    assert.deepEqual(Buffer.concat(mediaParts), Buffer.concat([Buffer.from(mediaA), Buffer.from(mediaB)]));
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].cues.length, 1);
    assert.equal(tracks[0].cues[0].startTime, 1);
    assert.equal(tracks[0].cues[0].endTime, 2);
    assert.equal(tracks[0].cues[0].text, 'Hi there');
  } finally {
    if (originalVTTCue === undefined) delete globalThis.VTTCue;
    else globalThis.VTTCue = originalVTTCue;
  }
});
