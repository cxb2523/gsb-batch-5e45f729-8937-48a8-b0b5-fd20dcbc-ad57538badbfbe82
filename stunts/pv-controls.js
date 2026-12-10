// The track-selection screen's interactive 3D overview: ONE canonical orbit state
// (azimuth / elevation / distance) and the rules that drive it.
//
// The page (main.js) feeds real pointer and wheel events into the singleton
// `StuntsPreview.orbit`; the renderer (hires-view.js, renderPreview) reads it every
// frame and points the camera. There is no per-frame sampling of the latest pointer
// position and no time-based auto rotation: a gesture changes the state by exactly the
// pointer delta while a button is held, and the state is frozen the instant the gesture
// ends. Everything is clamped and the azimuth is normalised to [0, 2π), so hundreds of
// rapid operations can never accumulate error or leave the legal range.
//
// The module is a plain IIFE so it loads both as a page script (window.StuntsPreview)
// and under Node (require('./pv-controls.js')) for the regression test.
'use strict';
(function (root) {
  const TAU = Math.PI * 2;
  const DEG = 180 / Math.PI;

  // Initial framing: the camera azimuth the overview first opens with (the old hard-coded
  // 0.7 rad), the default elevation (?pv's el0) and the neutral zoom multiplier.
  const INIT_AZ = 0.7;
  const INIT_EL = 0.19;
  const INIT_ZOOM = 1;
  // Legal ranges. Elevation and zoom are the same bounds the previous interaction used.
  const EL_MIN = 0.08, EL_MAX = 0.53;
  const ZOOM_MIN = 0.1, ZOOM_MAX = 1.25;
  // Radians of orbit per normalized pointer unit (the pointer is normalized to the
  // 320x200 game picture's box, so a full drag across the picture turns 1.5*PI).
  const AZ_GAIN = Math.PI * 1.5;
  const EL_GAIN = 0.6;
  // Wheel: one notch (deltaY = 100 px, or one deltaMode line of 33 px) multiplies the
  // distance by exp(100 * 0.0012), exactly as the old wheel handler did.
  const WHEEL_K = 0.0012;

  const finite = v => typeof v === 'number' && Number.isFinite(v);
  const clamp = (v, a, b) => {
    if (!finite(v)) return a;
    return v < a ? a : v > b ? b : v;
  };
  // Keep the canonical azimuth in [0, 2π): trig is periodic and the exposed angle is
  // always a legal 0..360 degrees, with no unbounded accumulation.
  const normAz = a => {
    if (!finite(a)) return INIT_AZ;
    a %= TAU;
    if (a < 0) a += TAU;
    return a;
  };

  // Pointer coordinates are normalized to the #screen 4:3 picture box that the game's
  // 320x200 frame is stretched into (x: 0..1 across, y: 0..1 down).
  function pointOf(e, rect) {
    return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
  }
  // The vertical band in which the overview itself shows (the title is above, the
  // menu's buttons below); only a press inside it can start an orbit drag.
  function inBand(y, top = 0.1, bottom = 0.82) { return y > top && y < bottom; }

  class PreviewOrbit {
    constructor() {
      this.az = INIT_AZ;          // canonical camera azimuth, radians, [0, 2π)
      this.el = INIT_EL;          // elevation, radians, [EL_MIN, EL_MAX]
      this.zoom = INIT_ZOOM;     // distance multiplier, [ZOOM_MIN, ZOOM_MAX]
      this.drag = null;           // { id, x, y } while a pointer owns the gesture
      this.trackKey = null;      // the track currently shown (gameconfig + 13)
      this.worldVersion = null;  // the worker's whole-track world counter (W[0])
      this.modalOpen = false;    // a page dialog (<dialog[open]>) covers the overview
      this.stats = { begin: 0, move: 0, wheel: 0, reset: 0, cancel: 0 };
    }

    // Restore the framing of the first visit. Called when the overview session starts
    // (entering the track menu / returning to it), when the track changes and when a
    // covering dialog closes. Any held gesture is dropped with it.
    reset(initialEl) {
      this.az = INIT_AZ;
      this.el = finite(initialEl) ? clamp(initialEl, EL_MIN, EL_MAX) : INIT_EL;
      this.zoom = INIT_ZOOM;
      this.cancelDrag();
      this.stats.reset++;
      return this;
    }

    // Start a new overview session (the renderer's preview marker went from absent to
    // present). The track identity is forgotten so the first frame's key is recorded
    // rather than treated as a track switch.
    startSession(initialEl) {
      this.trackKey = null;
      this.worldVersion = null;
      this.modalOpen = false;
      return this.reset(initialEl);
    }

    get dragging() { return !!this.drag; }
    get dragId() { return this.drag ? this.drag.id : null; }
    ownsPointer(id) { return !!this.drag && this.drag.id === id; }
    get azDeg() { return this.az * DEG; }   // [0, 360)
    get elDeg() { return this.el * DEG; }
    // The camera parameters renderPreview consumes.
    view() { return { az: this.az, el: this.el, zoom: this.zoom }; }

    // Begin a drag at a normalized pointer position. The hit region is decided by the
    // caller (the page's pixel test); the controller only owns the gesture afterwards.
    begin(x, y, id) {
      this.drag = { id: id == null ? 1 : id, x: finite(x) ? x : 0, y: finite(y) ? y : 0 };
      this.stats.begin++;
      return true;
    }

    // Apply a pointer position as a delta from the last sampled position. Deltas are
    // integrated straight into the canonical state: no render-frame re-sampling, no
    // smoothing lag, so the view follows the pointer exactly.
    move(x, y) {
      const d = this.drag;
      if (!d || !finite(x) || !finite(y)) return false;
      const dx = x - d.x, dy = y - d.y;
      d.x = x; d.y = y;
      this.applyDelta(dx, dy);
      this.stats.move++;
      return true;
    }

    // Integrate an explicit delta (used by tests and by any caller that works in
    // incremental coordinates).
    applyDelta(dx, dy) {
      if (finite(dx) && dx !== 0) this.az = normAz(this.az - dx * AZ_GAIN);
      if (finite(dy) && dy !== 0) this.el = clamp(this.el + dy * EL_GAIN, EL_MIN, EL_MAX);
    }

    // End the gesture for a pointer (no-op for another pointer's release).
    end(id) {
      if (!this.drag) return false;
      if (id != null && this.drag.id !== id) return false;
      this.cancelDrag();
      return true;
    }

    // Drop the held gesture without changing the angle/distance already reached
    // (used on pointer cancel, blur, visibility hidden or leaving the picture).
    cancelDrag() {
      if (this.drag) this.stats.cancel++;
      this.drag = null;
    }

    // Wheel zoom: changes ONLY the distance multiplier. The azimuth and elevation are
    // untouched and an in-progress drag is not affected (its anchor is the pointer's
    // last position, independent of zoom).
    wheel(deltaY) {
      if (!finite(deltaY) || deltaY === 0) return;
      this.zoom = clamp(this.zoom * Math.exp(deltaY * WHEEL_K), ZOOM_MIN, ZOOM_MAX);
      this.stats.wheel++;
    }

    // Lifecycle: the track code shown by the game (gameconfig + 13). A change means the
    // player switched track inside the menu: the framing returns to its initial values.
    setTrackKey(key) {
      if (key == null || key === this.trackKey) return false;
      const first = this.trackKey === null;
      this.trackKey = key;
      if (!first) this.reset();
      return !first;
    }

    // Lifecycle: the worker's whole-track world counter (W[0]); it advances only when the
    // track map hash changes (a different track's world was published). A second signal
    // for track switches that does not depend on the gameconfig name.
    setWorldVersion(v) {
      if (!finite(v) || v === this.worldVersion) return false;
      const first = this.worldVersion === null;
      this.worldVersion = v;
      if (!first) this.reset();
      return !first;
    }

    // Lifecycle: a modal page dialog over the overview. Opening cleans any held gesture;
    // closing restores the initial framing so no offset/zoom survives the visit.
    setModal(open) {
      open = !!open;
      if (open === this.modalOpen) return false;
      this.modalOpen = open;
      if (open) this.cancelDrag();
      else this.reset();
      return true;
    }
  }

  const api = {
    PreviewOrbit,
    orbit: root.StuntsPreview && root.StuntsPreview.orbit ? root.StuntsPreview.orbit : new PreviewOrbit(),
    INIT_AZ, INIT_EL, INIT_ZOOM, EL_MIN, EL_MAX, ZOOM_MIN, ZOOM_MAX,
    AZ_GAIN, EL_GAIN, WHEEL_K, TAU, DEG,
    clamp, normAz, finite, pointOf, inBand,
  };
  root.StuntsPreview = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
