// A home video playing back on an old recorder: soft colour bleeding sideways past sharper
// brightness, washed colours over lifted blacks, faint scanlines and the head-switching
// flicker along the bottom, under the recorder's own lettering (PLAY, the tape counter, the
// tape speed) and the camcorder's date stamp. A drop winds the tape on or back for a moment,
// bars of noise streaking through the picture; a beat knocks the tracking.
import { abs, clamp, cos, float, floor, fract, mat3, max, mix, mx_noise_float, rand, smoothstep, step, uniform, vec2, vec3, vec4 } from 'three/tsl';
import { createCorners } from '../lib/filter-osd.js';
import { groundOf, handOn } from '../lib/filter-ground.js';
import { onsetOf, toDisplay, toLinear } from '../lib/filter-kit.js';
import { createTape } from '../lib/vhs-tape.js';

// Colour to the brightness and two colour-difference signals of analogue video, and back.
// Given plain numbers, `mat3` reads them a row at a time, as matrices are written.
const TO_YIQ = mat3(0.299, 0.587, 0.114, 0.596, -0.274, -0.322, 0.211, -0.523, 0.312);
const TO_RGB = mat3(1, 0.956, 0.621, 1, -0.272, -0.647, 1, -1.106, 1.703);

// One tape line every LINE CSS pixels. Colour is carried at a fraction of the brightness's
// sharpness: it is averaged over CHROMA_TAPS taps spread across CHROMA_SPAN CSS pixels, and
// arrives CHROMA_LAG pixels late, so it trails to the right of what it colours.
const LINE = 2;
const CHROMA_TAPS = 8;
const CHROMA_SPAN = 16;
const CHROMA_LAG = 3;
// How much colour survives the tape, and how far blacks are lifted (display values).
const CHROMA_GAIN = 1.7;
const LIFT = 0.055;
// The share of the screen's height at the bottom where the heads switch.
const HEAD = 0.02;
// How many bars of noise run through the picture during a seek; the seek's length lives in
// lib/vhs-tape.js (SEEK_SECONDS), where the per-frame state is worked out.
const BARS = 3;

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const two = (n) => String(n).padStart(2, '0');
// The tape counter, as hours, minutes and seconds: `0:12:34`.
const counterOf = (seconds) => {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};
// The camcorder's stamp: `2:05 PM` over `NOV.27 2026`.
const clockOf = (d) => `${d.getHours() % 12 || 12}:${two(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
const dateOf = (d) => `${MONTHS[d.getMonth()]}.${two(d.getDate())} ${d.getFullYear()}`;

export default {
  name: 'vhs',
  build: (context) => {
    const { colour, uv, resolution, pixelRatio, time } = context;
    const osd = createCorners(context, { columns: 12, rows: 2 });
    // A knock to the tracking (1 just after a beat), and the height of the tape it tears.
    const nudge = uniform(0);
    const bandAt = uniform(0.6);
    // A seek: how strong (0 none, 1 in full), which way (1 on, -1 back), and how far into it.
    const seek = uniform(0);
    const way = uniform(1);
    const seekClock = uniform(0);

    const css = pixelRatio.div(resolution.x);
    // The noise and the tape's faults change once a video frame, 30 times a second.
    const frameNo = floor(time.mul(30));

    // The camcorder wrote its stamp into the picture, so it plays back from the tape too.
    const stampInk = vec3(1, 0.74, 0.3);
    const recorded = (read) => (p) => {
      const stamp = osd.at(p);
      const lettered = step(0.5, p.y).mul(stamp.a);
      return mix(toDisplay(read(p)), mix(vec3(0.02), stampInk, stamp.r), lettered);
    };

    // The tape playing a picture read by `read(point)` (display values), at screen point
    // `at`; with `lettering`, the recorder's own lettering on top.
    const play = (read, at, lettering) => {
      const lineH = pixelRatio.mul(LINE);
      const line = floor(at.y.mul(resolution.y).div(lineH));
      // The time base wanders a little, line to line.
      const wobble = mx_noise_float(vec2(line.mul(0.045), time.mul(1.3))).mul(0.45);
      // A beat tears a few lines around the band sideways for a moment.
      const band = float(1).sub(smoothstep(0.004, 0.025, abs(at.y.sub(bandAt)))).mul(nudge);
      const tear = band.mul(rand(vec2(line, frameNo)).sub(0.3)).mul(14);
      // Where the heads switch, the bottom few lines are bent sideways, and the point
      // where they start jitters from frame to frame.
      const headTop = float(1 - HEAD).sub(rand(vec2(frameNo, 3.7)).mul(0.005));
      const foot = step(headTop, at.y);
      const bend = foot.mul(clamp(at.y.sub(headTop).div(HEAD), 0, 1).mul(16).add(6).add(rand(vec2(line, frameNo.add(11))).mul(5)));
      // Seeking, bars of noise travel through the picture, slanted a little, their edges
      // ragged; the lines in them are torn far sideways.
      const travel = seekClock.mul(way).mul(1.6);
      const phase = fract(at.y.mul(BARS).add(at.x.sub(0.5).mul(0.12)).sub(travel));
      const ragged = rand(vec2(line, frameNo.add(5))).mul(0.05);
      const bar = float(1).sub(smoothstep(0.05, 0.1, abs(phase.sub(0.5)).add(ragged))).mul(seek);
      const rip = bar.mul(rand(vec2(line, frameNo.add(17))).sub(0.5)).mul(70).add(seek.mul(mx_noise_float(vec2(line.mul(0.02), seekClock.mul(9))).mul(5)));
      const s = vec2(at.x.add(wobble.add(tear).sub(bend).add(rip).mul(css)), at.y);

      // Brightness: softened a little, then sharpened round its edges as a recorder's
      // picture control does, which leaves a faint ring beside every line.
      const lumaAt = (dx) => TO_YIQ.mul(read(s.add(vec2(css.mul(dx), 0)))).x;
      const soft = lumaAt(0).mul(0.5).add(lumaAt(-1).add(lumaAt(1)).mul(0.25));
      const wide = lumaAt(-3).add(lumaAt(3)).mul(0.5);
      let y = soft.add(soft.sub(wide).mul(0.35));
      // Colour: averaged wide and late.
      let iq = vec2(0);
      for (let k = 0; k < CHROMA_TAPS; k++) {
        const dx = -CHROMA_LAG + ((k + 0.5) / CHROMA_TAPS - 0.5) * CHROMA_SPAN;
        iq = iq.add(TO_YIQ.mul(read(s.add(vec2(css.mul(dx), 0)))).yz);
      }
      iq = iq.mul(CHROMA_GAIN / CHROMA_TAPS);

      // Tape noise: a fine grain in the brightness and slow blotches of colour along the
      // lines, both most visible in the dark.
      const grain = rand(vec2(floor(at.x.mul(resolution.x).div(pixelRatio.mul(1.5))), line.add(frameNo.mul(613)))).sub(0.5).mul(0.035);
      const blotch = vec2(mx_noise_float(vec3(at.x.mul(resolution.x).div(pixelRatio.mul(22)), line.mul(0.35), frameNo.mul(0.71))), mx_noise_float(vec3(at.x.mul(resolution.x).div(pixelRatio.mul(22)), line.mul(0.35), frameNo.mul(0.71).add(40)))).mul(0.03);
      y = y.add(grain);
      iq = iq.add(blotch);

      // The head-switching lines and the seek's bars are snow: streaks of white along each
      // line, with no colour left in them.
      const streak = rand(vec2(floor(at.x.mul(resolution.x).div(pixelRatio.mul(4))), line.add(frameNo.mul(97))));
      const snow = step(0.55, streak).mul(0.75).add(streak.mul(0.2));
      const noisy = max(bar.mul(0.8), foot.mul(0.16)).add(band.mul(0.18));
      y = mix(y, snow, noisy);
      iq = iq.mul(float(1).sub(max(bar, foot.mul(0.6))));

      // Washed out, with the blacks lifted, as a tape plays back.
      y = y.mul(1 - LIFT).add(LIFT);
      let c = clamp(TO_RGB.mul(vec3(y, iq)), 0, 1);
      if (lettering) {
        const ink = osd.at(at);
        c = mix(c, ink.rgb, ink.a.mul(step(at.y, 0.5)));
      }
      // Faint scanlines: each tape line darkest at its edges.
      const across = fract(at.y.mul(resolution.y).div(lineH));
      c = c.mul(float(0.955).add(cos(across.mul(Math.PI * 2)).mul(0.045)));
      return toLinear(c);
    };

    const ground = groundOf(context);
    const output = handOn(vec4(play(recorded((p) => colour.sample(p).rgb), uv, true), 1), (at) => play(recorded(ground), at, false));

    // One tape for this build. Putting the look on again builds it afresh, so the counter,
    // seeks, tears and noise all start from nothing, as with a new cassette.
    const tapeMachine = createTape();
    let shown = '';
    const beaten = onsetOf('beat');
    const dropped = onsetOf('drop');

    function frame({ seconds, dt, shared }) {
      const signals = shared.signals;
      const still = (shared.still?.value ?? 0) > 0.5;
      if (beaten(signals) && !still) tapeMachine.beat(0.12 + Math.random() * 0.72);
      // A drop is taken even while frozen: the seek runs in lettering only.
      if (dropped(signals)) tapeMachine.drop();
      tapeMachine.step({ dt, seconds, still });

      // Push the tape's state into the shader.
      nudge.value = tapeMachine.tear;
      bandAt.value = tapeMachine.bandAt;
      seek.value = tapeMachine.seek;
      way.value = tapeMachine.way;
      seekClock.value = tapeMachine.seekClock;

      const now = new Date();
      const mode = tapeMachine.seeking ? (tapeMachine.way > 0 ? 'FF ▶▶' : 'REW ◀◀') : 'PLAY ▶';
      const lines = [mode, counterOf(tapeMachine.tape), clockOf(now), dateOf(now)];
      const key = lines.join('|');
      if (key === shown) return;
      shown = key;
      osd.clear();
      osd.write('tl', 0, lines[0]);
      osd.write('tr', 0, lines[1]);
      osd.write('tr', 1, 'SP');
      osd.write('br', 0, lines[2]);
      osd.write('br', 1, lines[3]);
      osd.update();
    }

    return { output, frame, dispose: osd.dispose };
  },
};
