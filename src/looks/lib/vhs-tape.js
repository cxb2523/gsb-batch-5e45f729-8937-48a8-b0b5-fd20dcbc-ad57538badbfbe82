// The state of one tape in the VHS filter: the tracking knock a beat leaves, the seek a
// drop starts, and the tape counter the recorder letters over the picture. It is plain
// numbers with no renderer in it, so the rules can be tried on their own; and every filter
// build makes one of its own, so putting the look on again is a fresh tape that inherits
// nothing from the last. It holds no timers or textures, so letting it go leaves nothing
// running.

// A beat's tear is fully gone this many seconds after the beat.
export const TEAR_SECONDS = 0.2;
// A seek runs for this fixed time, winding the counter at SEEK_SPEED times play speed.
export const SEEK_SECONDS = 1.15;
export const SEEK_SPEED = 30;
// Its noise bars fade in over this many seconds, and start fading out this many before the
// seek ends.
const BARS_IN = 0.08;
const BARS_OUT = 0.3;

const clamp01 = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x);
// Smoothstep from 0 to 1, flat at both ends.
const unit = (x) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
const ease = (from, to, x) => unit((x - from) / (to - from));

export function createTape(options = {}) {
  const tearSeconds = options.tearSeconds ?? TEAR_SECONDS;
  const seekSeconds = options.seekSeconds ?? SEEK_SECONDS;
  const seekSpeed = options.seekSpeed ?? SEEK_SPEED;

  return {
    // What the shader reads each frame.
    tear: 0, // tracking-knock strength, 0 to 1; exactly 0 whenever no knock is settling
    bandAt: 0.6, // height of the torn band, chosen with each beat
    seek: 0, // noise-bar strength, 0 to 1; held at 0 while the picture is frozen
    seekClock: 0, // seconds into the seek under way; 0 when none is
    way: 1, // 1 winds the tape on, -1 winds it back
    speed: 1, // counter speed for the frame just stepped
    seeking: false, // whether a seek is under way
    tape: null, // counter in seconds, seeded from the page clock on the first step

    // Internal timing.
    tearAge: Infinity,
    seekFor: -1,
    forward: false,

    // A beat knocks the tracking: a fresh envelope at `band`, whatever the last beat had
    // left. Envelopes replace rather than add, so beats close together can never pile up
    // into a tear that stays lit.
    beat(band) {
      this.tearAge = 0;
      this.bandAt = band;
      this.tear = 1;
    },

    // A drop starts a brand-new seek from the beginning and winds the other way from the
    // last, even while a seek is already running: the clock goes back to zero without a
    // jump in the counter, which carries on from where it was.
    drop() {
      this.seekFor = 0;
      this.seekClock = 0;
      this.seek = 0;
      this.forward = !this.forward;
      this.way = this.forward ? 1 : -1;
      this.seeking = true;
    },

    // Advances the tape by one frame. `still` says the picture is frozen: a seek then only
    // moves the counter and the lettering, with no noise bars.
    step({ dt, seconds, still = false }) {
      if (this.tape === null) this.tape = seconds;

      // One envelope per beat, always reaching exactly zero at TEAR_SECONDS.
      this.tearAge += dt;
      this.tear = 1 - unit(this.tearAge / tearSeconds);

      if (this.seekFor < 0) {
        this.speed = 1;
        this.tape = Math.max(0, this.tape + dt);
        return;
      }

      // The seek ends on its fixed time even when this frame would overshoot it. Only the
      // part still inside the seek winds at seek speed, so the counter changes smoothly
      // into play speed instead of jumping.
      const before = this.seekFor;
      this.seekFor = Math.min(seekSeconds, before + dt);
      const seekDt = this.seekFor - before;
      const winding = this.forward ? seekSpeed : -seekSpeed;
      this.tape = Math.max(0, this.tape + seekDt * winding + (dt - seekDt));
      this.seekClock = this.seekFor;
      this.speed = winding;
      this.seeking = true;

      if (this.seekFor >= seekSeconds) {
        this.seekFor = -1;
        this.seekClock = 0;
        this.seek = 0;
        this.speed = 1;
        this.seeking = false;
      } else {
        // Frozen picture: the bars stay off, though the seek and its lettering continue.
        this.seek = still
          ? 0
          : ease(0, BARS_IN, this.seekFor) * (1 - ease(seekSeconds - BARS_OUT, seekSeconds, this.seekFor));
      }
    },
  };
}
