/* The world the car is driving through, as opposed to the car.
 *
 * Everything else in src/audio is attached to the vehicle and stops when the
 * vehicle stops. This layer is the place: a coast road at golden hour, ocean
 * below on one side, open air, gulls. It runs whether or not anything is
 * moving, and it is the only part of the mix that carries a sense of where the
 * car is rather than what it is doing.
 *
 * Three ideas do most of the work here.
 *
 * Surf is not one sound. Standing above a shoreline you hear three separate
 * things with different distances and different time constants: a low boom
 * that arrives when a wave closes out, a mid wash that never stops, and a
 * bright hiss of foam draining off shingle that lags the boom by a second or
 * two. Synthesised as one filtered noise band it reads as a fan. Split into
 * three bands on decorrelated swell envelopes it reads as water.
 *
 * The swell is driven by oscillators, not by the frame loop. Sub-hertz sines
 * at incommensurate rates sum to something that never quite repeats, and
 * because they are audio-rate nodes writing an AudioParam they stay smooth at
 * any frame rate — a swell stepped once per frame is a staircase, and on a
 * signal this quiet and this slow the staircase is exactly what the ear finds.
 *
 * Distance is modelled as a filter, not just as a fader. Air absorbs treble
 * over hundreds of metres, so surf heard from a road forty metres up is dull
 * as well as quiet, and opening the low-pass as the road drops toward the
 * water is most of what sells the descent.
 */
import { clamp, lerp, approach, smoothstep } from '../core/util.js';
import { rng, rand } from '../core/rng.js';
import { noiseSource } from './noise.js';

const TAU = 0.30;          // ambience is slow; nothing here should snap
const GULL_MIN = 7;        // seconds between calls, at best
const GULL_MAX = 23;
const GULL_VOICES = 4;    // permanent pooled cry voices (see constructor)
/* Spatial smoothing. The incoming axis is already continuous from the stage;
   this follower is the single place a hard/stepped caller input is softened
   and it is read by both the surf panners and the cliff reverb crossfade in
   index.js. Rate 8 (tau ≈ 0.125 s) tracks a hairpin sweep at racing speed
   while a full −1→+1 step still takes well under a second to cross. */
const SIDE_RATE = 8;
/* AudioParam smoothing on the panners after the JS follower: only enough to
   remove the per-frame staircase, not a second slow spatial stage. */
const PAN_TAU = 0.09;
/* Exposure (openness) asymmetry: quick to duck into a lee, slow to open out. */
const OPEN_IN_RATE = 2.8;
const OPEN_OUT_RATE = 0.9;
/* Bed floors at openness 0: the surf never loses the coast entirely (a line
   source hundreds of metres long), the onshore breeze is nearly blocked. */
const SURF_LEE_FLOOR = 0.52;
const WIND_LEE_FLOOR = 0.14;
/* The sea-air pair keeps its wide ±base straddle for correlation/width and
   gains a small shared-axis bias so its image follows the water side. */
const AIR_PAN_BASE = 0.72;
const AIR_SIDE_BIAS = 0.16;

export class Ambience {
  constructor(ctx, dest, buffers, seed = 8123) {
    this.ctx = ctx;
    this.buf = buffers.white;
    this.rand = rand(rng(seed));
    this.nodes = [];
    this.sources = [];
    const node = (n) => { this.nodes.push(n); return n; };

    this.surf = node(ctx.createGain());
    this.surf.gain.value = 0.0001;
    this.surf.connect(dest);

    /* Swell. Five sines below a quarter of a hertz, deliberately not in any
       simple ratio: the sum has a period measured in minutes, which is longer
       than anyone will hold still and listen. */
    /* Every OscillatorNode starts at phase zero, so a bank of them all peaks
       together on the first breath. That is audible for the first half minute
       and then never again — the rates below are mutually irrational enough
       that they scatter and stay scattered — but the first half minute is when
       anyone is listening, so the depths are staggered rather than equal and
       no band is driven by fewer than two of them. */
    const lfo = (hz) => {
      const o = ctx.createOscillator();
      o.frequency.value = hz;
      o.start(0);
      this.sources.push(o);
      const g = node(ctx.createGain());
      o.connect(g);
      return { osc: o, g };
    };

    const swellA = lfo(0.071);
    const swellB = lfo(0.113);
    const swellC = lfo(0.043);
    const swellD = lfo(0.167);
    const swellE = lfo(0.029);

    const bq = (type, freq, q = 0.7) => {
      const f = node(ctx.createBiquadFilter());
      f.type = type; f.frequency.value = freq; f.Q.value = q;
      return f;
    };

    /* One band per distance, and each band is a stereo pair.
     *
     * The pair is the point. Panning one mono source is a level difference
     * between two otherwise identical channels, and identical channels are
     * what a listener hears as "inside my head" no matter where the pan pot
     * is — the correlation between the ears is what carries width, not the
     * balance. Real surf is a line source hundreds of metres long and the two
     * ears never receive the same waveform from it, so each band here runs two
     * independent slices of noise at slightly different playback rates, placed
     * at different points around the band's nominal direction.
     *
     * `am` is the swell-modulated stage — its intrinsic value is the floor and
     * the LFOs sum on top of it, so the band breathes between roughly a third
     * and full without ever gating shut. `lvl` is what update() writes, so
     * proximity scales the whole breathing band rather than fighting the
     * modulation for the same parameter.
     */
    const band = (src, spec, floor, rates, offsets) => {
      /* Both stages are downstream of the panners and therefore stereo, which
         is what keeps the two AudioParams that have to agree down to zero: one
         gain scales the pair. */
      const am = node(ctx.createGain());
      am.gain.value = floor;
      const lvl = node(ctx.createGain());
      lvl.gain.value = 0.0001;
      am.connect(lvl);
      lvl.connect(this.surf);

      const pans = [], filters = [];
      for (let side = 0; side < 2; side++) {
        const p = node(ctx.createStereoPanner());
        p.connect(am);
        pans.push(p);
        const chain = spec.map(([type, freq, q]) => bq(type, freq, q));
        for (let i = 0; i < chain.length - 1; i++) chain[i].connect(chain[i + 1]);
        const trim = node(ctx.createGain());
        trim.gain.value = 0.6;
        chain[chain.length - 1].connect(trim);
        trim.connect(p);
        this.sources.push(noiseSource(ctx, src, chain[0],
          { rate: rates[side], offset: offsets[side] }));
        filters.push(chain);
      }
      /** Write the same frequency to both sides of the pair. */
      const tune = (i, hz, t, tau) => {
        filters[0][i].frequency.setTargetAtTime(hz, t, tau);
        filters[1][i].frequency.setTargetAtTime(hz, t, tau);
      };
      return { am, lvl, pans, tune };
    };

    /* Boom — the close-out. Almost all below 200 Hz, on the slowest swells.
       Kept near the centre: low frequencies localise poorly and hard-panning
       them only makes the mix lopsided. Still two sources, because two
       decorrelated low bands is what makes the water feel like it surrounds
       the road rather than sitting at a point on it. */
    this.boom = band(buffers.pink, [['highpass', 42, 0.7], ['lowpass', 190, 0.9]],
      0.30, [0.83, 0.97], [0.07, 1.53]);

    /* Wash — the body of the sound and the part that never stops. */
    this.wash = band(buffers.pink, [['highpass', 160, 0.7], ['lowpass', 900, 0.8]],
      0.52, [1.0, 1.13], [0.61, 1.71]);

    /* Foam — the bright drain-off. Widest of the three, because that is where
       the ear takes its directional information from. */
    this.foam = band(buffers.white, [['highpass', 900, 0.7], ['lowpass', 5200, 0.7]],
      0.34, [1.19, 1.31], [1.31, 0.29]);

    /* Which swell drives which band, and how deep. The foam is peakier than
       the wash because foam is what a breaking wave leaves behind, and the
       boom is the slowest because sets are slow. Depths sum to less than the
       floor plus one so nothing inverts. */
    const drive = (target, pairs) => {
      for (const [sw, amt] of pairs) {
        const g = node(this.ctx.createGain());
        g.gain.value = amt;
        sw.g.connect(g);
        g.connect(target.am.gain);
      }
    };
    drive(this.boom, [[swellC, 0.34], [swellE, 0.26], [swellA, 0.10]]);
    drive(this.wash, [[swellA, 0.22], [swellB, 0.14], [swellC, 0.12]]);
    drive(this.foam, [[swellB, 0.30], [swellD, 0.22], [swellC, 0.14]]);

    /* Sea air ----------------------------------------------------------
     *
     * Not the same thing as the wind roar in surface.js, which is the car
     * pushing a hole through the atmosphere and scales with v². This is the
     * onshore breeze, present at a standstill, and it is what stops a parked
     * car sounding like it is in a vacuum. Two decorrelated sources panned
     * apart rather than one in the middle: a mono hiss reads as a fault in the
     * speakers, the same hiss decorrelated across the pair reads as air. */
    this.seaWind = node(ctx.createGain());
    this.seaWind.gain.value = 0.0001;
    this.seaWind.connect(dest);

    const gustA = lfo(0.089);
    const gustB = lfo(0.211);
    const gustC = lfo(0.037);

    const airSide = (pan, rate, offset, pairs) => {
      const hi = bq('highpass', 220, 0.7);
      const lo = bq('lowpass', 1100, 0.6);
      const am = node(ctx.createGain());
      am.gain.value = 0.55;
      const p = node(ctx.createStereoPanner());
      p.pan.value = pan;
      this.sources.push(noiseSource(ctx, buffers.pink, hi, { rate, offset }));
      hi.connect(lo); lo.connect(am); am.connect(p); p.connect(this.seaWind);
      for (const [sw, amt] of pairs) {
        const g = node(ctx.createGain());
        g.gain.value = amt;
        sw.g.connect(g);
        g.connect(am.gain);
      }
      return { hi, lo, am, pan: p };
    };
    this.airL = airSide(-0.72, 0.91, 0.23, [[gustA, 0.26], [gustC, 0.18]]);
    this.airR = airSide(0.72, 1.07, 1.47, [[gustB, 0.24], [gustC, 0.16]]);

    /* Gulls -------------------------------------------------------------
     *
     * The one layer here that is a discrete event, and the one that is most
     * easily overdone: a call every few seconds stops being life and starts
     * being a ringtone. Sparse, quiet, never twice from the same place, and
     * silenced entirely at speed where the wind would drown it anyway. */
    this.gull = node(ctx.createGain());
    this.gull.gain.value = 0.9;
    this.gull.connect(dest);
    this.gullTimer = this.rand.f(3, 9);

    /* Gull voices, built once and reused for the life of the graph.
     *
     * A cry used to allocate an oscillator, two filters, an envelope gain and
     * a panner on every call and tear them down on `ended`. That is only a
     * handful of nodes every ten to twenty seconds, but the brief for this
     * pass is explicit that a full stage must never grow the node count with
     * driving time — and an instrument counting factory calls over a long
     * run sees even event allocation as growth. So four permanent voices are
     * wired here; `cry()` only writes AudioParams and schedules contours.
     * Calls are at least several seconds apart and a full contour is under
     * two seconds, so four voices can never collide in practice; if they do,
     * the oldest is stolen, which is exactly what a second overlapping gull
     * should do. Every oscillator runs from construction and is silenced by
     * its envelope gain between calls. */
    this.gulls = [];
    for (let i = 0; i < GULL_VOICES; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      const band = bq('bandpass', 1500, 3.4);
      const hp = bq('highpass', 700, 0.7);
      /* Born at zero. A GainNode is born at its `.value` (default 1) and the
         running oscillator below would pass a sample or two at full level
         before the scheduled envelope takes over — the same click the
         per-call path avoided by zeroing first. */
      const g = node(ctx.createGain());
      /* Exactly silent while idle. The oscillators run for the life of the
         graph, so a non-zero floor here would turn four persistent saws into
         a faint continuous whine that a long-run analysis reads as a layer;
         each cry re-arms from 0.0001 with an attacked envelope. */
      g.gain.value = 0;
      const p = node(ctx.createStereoPanner());
      p.pan.value = 0;
      osc.connect(band);
      band.connect(hp);
      hp.connect(g);
      g.connect(p);
      p.connect(this.gull);
      osc.start(0);
      this.sources.push(osc);
      this.gulls.push({ osc, band, hp, g, p, freeAt: 0 });
    }

    this.swell = 0;
    this.near = 0;
    this.side = 0;
    /* Smoothed exposure 0..1 (lee .. headland). Starts open: the graph is
       built on the first gesture, often while the car is still at the top of
       the stage, and the first real sample converges it within a second. */
    this.open = 1;
  }

  /**
   * @param {number} dt
   * @param {object} s  shoreDistance / shoreDrop / oceanSide / speed / openness
   * @param {number} t  when, on the engine's clock
   */
  update(dt, s, t) {
    const set = (p, v, tau = TAU) => p.setTargetAtTime(v, t, tau);
    const r = this.rand;
    dt = clamp(dt || 0, 1 / 480, 0.1);
    const speed = Math.max(0, s.speed || 0);

    /* Distance to the water as the sound travels for the LEVEL model: along
       the ground and down the cliff, with the drop counting for less than
       the horizontal run because the road looks straight at the water rather
       than past it — the cliff does not shadow what is directly below. */
    const flat = Math.max(0, s.shoreDistance || 0);
    const drop = Math.max(0, s.shoreDrop || 0);
    const dist = Math.hypot(flat, drop * 0.62);

    /* Inverse-square would fade the surf to nothing within a hundred metres
       and a coastline is a line source, not a point — it falls off closer to
       inverse-distance, which is why you can hear it from the top of a cliff.
       The exponent splits the difference and the +1 keeps it finite at zero. */
    const near = clamp(1 / (1 + Math.pow(dist / 46, 1.35)), 0, 1);
    this.near = approach(this.near, near, 1.6, dt);
    const n = this.near;

    /* Irregularity the oscillator bank cannot supply. Slow, shallow, and
       bounded — the swells carry the shape, this only stops the sum from
       being exactly periodic. */
    this.swell = approach(this.swell, r.f(-1, 1), 0.55, dt);

    /* Height and path length drive TIMBRE, not just level. The level model
       above is a line-source proximity curve with a softened drop term; the
       air-absorption model below is the true slant range from the road to the
       water. Air eats treble over the whole path — a road four hundred metres
       up the cliff has roughly that much extra air between the surf and the
       ear even when its horizontal distance is small — so the descent from
       the mountain top to the waterline opens the filters continuously with
       the road's height. `bright` is 1 at the water's edge and 0 on the high
       bluff; every cutoff below is a function of it. */
    const slant = Math.hypot(flat, drop);
    const altitude = clamp(drop / 420, 0, 1);
    const airPath = clamp(slant / 235, 0, 1);
    const bright = clamp(1 - Math.pow(airPath, 0.85), 0, 1);

    this.boom.tune(1, 150 + bright * 110, t, 0.5);
    this.wash.tune(0, 190 - bright * 70, t, 0.5);
    this.wash.tune(1, 420 + bright * 1500, t, 0.5);
    this.foam.tune(0, 1500 - bright * 700, t, 0.5);
    this.foam.tune(1, 2200 + bright * 4200, t, 0.5);

    /* Exposure: 1 on an open headland, 0 inside a cutting or tunnel. The
       stage supplies it from the terrain's own shape (see opennessAt); when
       no value arrives — a stripped state struct, or a stage with no coast —
       derive a stand-in from proximity. It is smoothed here with an
       asymmetric response: entering a lee at speed is an event the ear
       expects to be quick (fast concede), while leaving it the wind fills
       back more slowly. This single state drives the surf bed, the sea air
       and the gull gate, so those layers can never disagree about where the
       road is. */
    const openWant = s.openness == null
      ? lerp(0.42, 1, n)
      : clamp(s.openness, 0, 1);
    this.open = approach(this.open, openWant,
      openWant < this.open ? OPEN_IN_RATE : OPEN_OUT_RATE, dt);
    const open = clamp(this.open, 0, 1);
    /* The surf is a shoreline hundreds of metres long and stays audible even
       in a cutting; the lee takes it down by about five and a half dB at the
       deepest rather than gating it. The onshore breeze is blocked far more
       completely by rock. Each factor is applied exactly once. */
    const surfLee = lerp(SURF_LEE_FLOOR, 1, open);
    const windBed = lerp(WIND_LEE_FLOOR, 1, Math.pow(open, 0.9));

    /* Wind noise past the shell rises with v² and buries everything quiet
       long before it buries the engine. Pulling the whole ambient bed down as
       the car gets fast is the mix staying legible: at 200 km/h there is no
       headroom left for a distant ocean and holding it up only adds mud in
       the same band as the tyres. This multiplies the surf master once; the
       car's own wind in surface.js is the v² layer and is untouched. */
    const fast = smoothstep(18, 62, speed);
    const speedDuck = lerp(1, 0.45, fast);
    const bed = speedDuck * surfLee;

    const swell = 1 + this.swell * 0.14;
    /* The surf master is the one place the bed-wide factors meet; the band
       levels below carry only distance and swell. Its short tau removes the
       per-frame stair without adding a second slow smoother on top of the
       exposure state. */
    set(this.surf.gain, 0.0001 + bed, t, 0.16);
    set(this.boom.lvl.gain, 0.0001 + 0.34 * Math.pow(n, 0.75) * swell);
    set(this.wash.lvl.gain, 0.0001 + 0.26 * n * swell);
    /* Foam is the first thing distance takes away, so it is squared: audible
       from the roadside, gone from the top of the cliff. */
    set(this.foam.lvl.gain, 0.0001 + 0.17 * n * n * swell);

    /* The ONE spatial axis for everything in this layer — and Audio.index
       reads the same `this.side` for the cliff reflection crossfade, so surf
       and rock move together instead of on two different time constants.
       The incoming axis is already continuous from the stage (a signed
       alignment that passes through zero at a crossover; a hard ±1 from a
       scripted caller is smoothed here too). A fast frame-rate-independent
       follower keeps the image coupled to the road at racing speed while the
       short AudioParam tau below takes the 60 Hz stair out of the panners. */
    const sideWant = clamp(s.oceanSide || 0, -1, 1);
    this.side = approach(this.side, sideWant, SIDE_RATE, dt);
    const place = (b, centre, spread) => {
      set(b.pans[0].pan, clamp(this.side * centre - spread, -1, 1), PAN_TAU);
      set(b.pans[1].pan, clamp(this.side * centre + spread, -1, 1), PAN_TAU);
    };
    /* Higher frequencies localise best, so the bright band is placed
       hardest and the boom stays near the middle. The two sources inside a
       band straddle the nominal direction, keeping the water a body of sound
       off to one side rather than a hard-panned loop. Equal-power panners
       mean the pair's summed power is constant through the crossing, so a
       switch can never produce a level hole. */
    place(this.boom, 0.18, 0.52);
    place(this.wash, 0.50, 0.46);
    place(this.foam, 0.72, 0.34);

    /* Sea air. The decorrelated stereo pair is the width texture that stops
       a parked car sounding like a vacuum; its two panners keep their wide
       straddle (which is what keeps inter-channel correlation low) but are
       biased a little toward the sea side with the shared axis, so the breeze
       does not stay nailed to the old side through a switch. Its level is
       governed by exposure and speed; the low-pass darkens with height and
       opens slightly with the car's own airflow (the level rise itself is
       surface.js's job). */
    const air = 0.052 * windBed * lerp(1, 0.5, fast);
    set(this.seaWind.gain, 0.0001 + air);
    const airTop = lerp(900, 620, altitude) + speed * 9;
    for (const pair of [this.airL, this.airR]) {
      const bias = this.side * AIR_SIDE_BIAS;
      const base = pair === this.airL ? -AIR_PAN_BASE : AIR_PAN_BASE;
      set(pair.pan.pan, clamp(base + bias, -1, 1), PAN_TAU);
      set(pair.lo.frequency, airTop, 0.4);
      set(pair.hi.frequency, 200 + bright * 60, 0.4);
    }

    /* Gulls. Gated on being near the water, on the road being open enough
       for a call to carry (a cutting is not where gulls are), on not going
       fast enough to drown them, and on the clock — the interval is redrawn
       every time so calls never fall into a rhythm. */
    this.gullTimer -= dt;
    const canCall = n > 0.22 && open > 0.45 && speed < 46 && !s.airborne;
    if (this.gullTimer <= 0) {
      this.gullTimer = r.f(GULL_MIN, GULL_MAX) * lerp(1.8, 1.0, n);
      if (canCall) {
        this.cry(t, clamp(this.side * r.f(0.2, 0.9) + r.f(-0.25, 0.25), -1, 1),
          0.16 * n * open * (1 - smoothstep(20, 46, speed)));
      }
    }
  }

  /**
   * One gull call, two or three syllables, on a permanent pooled voice.
   *
   * A herring gull's cry is a harsh nasal thing with a hard attack and a
   * falling glide, and the harshness is the point: a sine glide reads as a
   * theremin. So it is a sawtooth — plenty of harmonics — pushed through a
   * narrow band-pass that tracks the glide, which is a formant, and a formant
   * on a buzzy source is what makes a synthesised animal sound like an animal
   * rather than like a synthesiser.
   *
   * No nodes are created here. One of the GULL_VOICES voices built in the
   * constructor is claimed (the oldest free one, or the oldest overall if
   * every voice is somehow still contouring), its running oscillator gets a
   * fresh frequency/formant contour and its envelope is re-armed. Scheduled
   * ramps from a previous call are cancelled first so two contours can never
   * fight over the same AudioParam and produce a step.
   *
   * @param {number} t
   * @param {number} pan -1..1
   * @param {number} level 0..1
   */
  cry(t, pan, level) {
    if (level < 0.005) return;
    const r = this.rand;

    let voice = this.gulls.find(v => v.freeAt <= t);
    if (!voice) {
      voice = this.gulls.reduce((a, b) => (b.freeAt < a.freeAt ? b : a));
    }
    const { osc, band, g, p } = voice;

    /* Interrupt any contour still scheduled on this voice before writing the
       new one. Without the cancel, a call landing while the previous tail is
       ramping leaves two schedules fighting over one parameter, and the
       vector of that fight is an audible step. */
    g.gain.cancelScheduledValues(t);
    osc.frequency.cancelScheduledValues(t);
    band.frequency.cancelScheduledValues(t);
    g.gain.setValueAtTime(0.0001, t);
    p.pan.setTargetAtTime(clamp(pan, -1, 1), t, 0.05);

    const syllables = r.i(2, 3);
    const f0 = r.f(760, 1180);
    let at = t;
    for (let i = 0; i < syllables; i++) {
      /* Each syllable starts a little lower and a little shorter than the
         last — a gull runs out of breath down the call, and a set of
         identical syllables reads as a loop. */
      const fall = Math.pow(0.87, i);
      const dur = r.f(0.11, 0.19) * Math.pow(0.9, i);
      const top = f0 * fall * r.f(0.96, 1.05);
      const bot = top * r.f(0.55, 0.7);
      osc.frequency.setValueAtTime(top * 0.82, at);
      osc.frequency.exponentialRampToValueAtTime(top, at + dur * 0.18);
      osc.frequency.exponentialRampToValueAtTime(bot, at + dur);
      band.frequency.setValueAtTime(top * 1.9, at);
      band.frequency.exponentialRampToValueAtTime(bot * 2.4, at + dur);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.linearRampToValueAtTime(level * lerpAmp(i, syllables), at + 0.014);
      /* Release all the way to the idle zero: the pooled oscillator keeps
         running and must be inaudible between calls. */
      g.gain.setTargetAtTime(0, at + dur * 0.55, dur * 0.22);
      at += dur + r.f(0.05, 0.13);
    }

    /* The oscillator never stops; the envelope floor silences the voice
       between calls and this marks when its contour is fully scheduled.
       There is nothing to disconnect, so nothing can accumulate. */
    voice.freeAt = at + 0.25;
  }

  dispose() {
    for (const s of this.sources) { try { s.stop(); } catch (_) {} }
    for (const n of this.nodes) n.disconnect();
    for (const s of this.sources) s.disconnect();
  }
}

/* Loudest on the second syllable. Calls that decay monotonically sound like a
   fade-out rather than like an animal. */
function lerpAmp(i, n) {
  if (n < 2) return 1;
  return i === 1 ? 1 : i === 0 ? 0.82 : 0.6;
}
