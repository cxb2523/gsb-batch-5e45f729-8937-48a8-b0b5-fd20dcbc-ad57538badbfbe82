use wasm_bindgen::prelude::*;

// Parameter envelopes. The UI/protocol speaks normalized cutoff in [0, 1] and
// resonance as a multiplier; the derived feedback is additionally clamped to
// the stable ladder envelope (same clamp as the original algorithm).
const MIN_CUTOFF: f32 = 0.0;
const MAX_CUTOFF: f32 = 1.0;
const DEFAULT_CUTOFF: f32 = 0.065;
const MIN_RESONANCE: f32 = 0.0;
const MAX_RESONANCE: f32 = 10.0;
const DEFAULT_RESONANCE: f32 = 3.5;

/// Per-sample one-pole smoothing coefficient for live parameter moves.
/// 0.05 gives a time constant of ~20 samples (< 0.5 ms at 48 kHz): changes are
/// audibly immediate (converged well within one 128-sample block) while the
/// coefficient jumps that cause zipper noise / clicks are smoothed away.
/// Static parameters are bit-for-bit at their target because each channel's
/// smoothers are initialized at the target.
const PARAM_SMOOTH: f32 = 0.05;

/// Generous guard for the internal ladder memories. Normal resonant signals
/// stay far below this; exceeding it (or seeing non-finite values) means the
/// recursion would run away and the channel state is recovered instead of
/// poisoning every following block.
const STATE_LIMIT: f32 = 1.0e3;

/// Independent 4-pole Moog-ladder state for one audio channel, including the
/// smoothed control coefficients so parameter drags are click-free.
#[derive(Clone)]
struct MoogChannel {
    /// Smoothed cutoff coefficient `f` (target derived from cutoff).
    f: f32,
    /// Smoothed feedback coefficient `fb` (target derived from resonance).
    fb: f32,

    // Inputs and outputs of the four poles (same topology as the original).
    in1: f32,
    in2: f32,
    in3: f32,
    in4: f32,
    out1: f32,
    out2: f32,
    out3: f32,
    out4: f32,
}

impl MoogChannel {
    /// Create a channel whose smoothers already sit at the given targets, so
    /// processing a static parameter set is numerically identical to the
    /// unsmoothed original implementation.
    fn new(cutoff: f32, resonance: f32) -> Self {
        let f = cutoff_target_f(cutoff);
        let fb = resonance_target_fb(resonance, f);
        Self {
            f,
            fb,
            in1: 0.0,
            in2: 0.0,
            in3: 0.0,
            in4: 0.0,
            out1: 0.0,
            out2: 0.0,
            out3: 0.0,
            out4: 0.0,
        }
    }

    /// Clear only the filter memory, keeping the current control targets.
    fn clear_memory(&mut self) {
        self.in1 = 0.0;
        self.in2 = 0.0;
        self.in3 = 0.0;
        self.in4 = 0.0;
        self.out1 = 0.0;
        self.out2 = 0.0;
        self.out3 = 0.0;
        self.out4 = 0.0;
    }

    /// Reset the whole channel (memory + smoothers) to the given parameters.
    fn reset(&mut self, cutoff: f32, resonance: f32) {
        *self = MoogChannel::new(cutoff, resonance);
    }

    fn sanitize_state(value: &mut f32) {
        if !value.is_finite() || value.abs() > STATE_LIMIT {
            *value = 0.0;
        }
    }

    /// Process one planar channel in place. `cutoff`/`resonance` are the latest
    /// parameter snapshot for this block.
    fn process(&mut self, samples: &mut [f32], cutoff: f32, resonance: f32) {
        let target_f = cutoff_target_f(cutoff);
        let target_fb = resonance_target_fb(resonance, target_f);

        for sample in samples.iter_mut() {
            // Smooth the control coefficients toward the latest targets.
            self.f += (target_f - self.f) * PARAM_SMOOTH;
            self.f = self.f.clamp(0.0, 0.99);
            self.fb += (target_fb - self.fb) * PARAM_SMOOTH;
            self.fb = self.fb.clamp(0.0, 0.95);

            let f = self.f;
            let input_factor = 0.35013 * (f * f) * (f * f);

            let mut base = if sample.is_finite() { *sample } else { 0.0 };
            base -= self.out4 * self.fb;
            if !base.is_finite() {
                // Recover from a poisoned feedback path instead of letting
                // NaN/Inf propagate through every later block.
                self.clear_memory();
                *sample = 0.0;
                continue;
            }
            base *= input_factor;
            if !base.is_finite() {
                self.clear_memory();
                *sample = 0.0;
                continue;
            }

            // Pole 1
            self.out1 = base + 0.3 * self.in1 + (1.0 - f) * self.out1;
            self.in1 = base;

            // Pole 2
            self.out2 = self.out1 + 0.3 * self.in2 + (1.0 - f) * self.out2;
            self.in2 = self.out1;

            // Pole 3
            self.out3 = self.out2 + 0.3 * self.in3 + (1.0 - f) * self.out3;
            self.in3 = self.out2;

            // Pole 4
            self.out4 = self.out3 + 0.3 * self.in4 + (1.0 - f) * self.out4;
            self.in4 = self.out3;

            // Safety net for the internal memory: guaranteed finite, bounded
            // state even under extreme parameter/input sequences.
            Self::sanitize_state(&mut self.out1);
            Self::sanitize_state(&mut self.out2);
            Self::sanitize_state(&mut self.out3);
            Self::sanitize_state(&mut self.out4);
            Self::sanitize_state(&mut self.in1);
            Self::sanitize_state(&mut self.in2);
            Self::sanitize_state(&mut self.in3);
            Self::sanitize_state(&mut self.in4);

            let output = self.out4;
            *sample = if output.is_finite() {
                output.clamp(-1.0, 1.0)
            } else {
                0.0
            };
        }
    }
}

/// Map the normalized UI cutoff to the ladder coefficient, matching the
/// original formula `(cutoff * 1.16).clamp(0, 0.99)` after range sanitizing.
fn cutoff_target_f(cutoff: f32) -> f32 {
    let cutoff = if cutoff.is_finite() {
        cutoff.clamp(MIN_CUTOFF, MAX_CUTOFF)
    } else {
        DEFAULT_CUTOFF
    };
    (cutoff * 1.16).clamp(0.0, 0.99)
}

/// Map the resonance multiplier to the clamped feedback coefficient, matching
/// the original formula
/// `(resonance * (1.0 - 0.15 * f * f)).clamp(0, 0.95)`.
fn resonance_target_fb(resonance: f32, f: f32) -> f32 {
    let resonance = if resonance.is_finite() {
        resonance.clamp(MIN_RESONANCE, MAX_RESONANCE)
    } else {
        DEFAULT_RESONANCE
    };
    (resonance * (1.0 - 0.15 * f * f)).clamp(0.0, 0.95)
}

#[wasm_bindgen]
pub struct MoogModule {
    /// Latest cutoff target (normalized 0..1), live-updatable.
    cutoff: f32,
    /// Latest resonance target (multiplier), live-updatable.
    resonance: f32,
    /// One independent ladder state slot per planar channel.
    channels: Vec<MoogChannel>,
    /// State backing the legacy single-channel API.
    legacy: MoogChannel,
}

// Native host core (Rust tests / non-WASM callers).
impl MoogModule {
    /// Process one planar channel through its own persistent filter state.
    pub fn process_channel_vec(
        &mut self,
        channel: u32,
        mut samples: Vec<f32>,
    ) -> Vec<f32> {
        let index = channel as usize;
        if index >= self.channels.len() {
            let cutoff = self.cutoff;
            let resonance = self.resonance;
            self.channels
                .resize_with(index + 1, || MoogChannel::new(cutoff, resonance));
        }

        // Snapshot parameters once per block.
        let cutoff = self.cutoff;
        let resonance = self.resonance;
        self.channels[index].process(&mut samples, cutoff, resonance);
        samples
    }

    /// Number of allocated per-channel state slots.
    pub fn channel_count(&self) -> usize {
        self.channels.len()
    }
}

#[wasm_bindgen]
impl MoogModule {
    pub fn new(cutoff: f32, resonance: f32) -> MoogModule {
        let cutoff = if cutoff.is_finite() {
            cutoff.clamp(MIN_CUTOFF, MAX_CUTOFF)
        } else {
            DEFAULT_CUTOFF
        };
        let resonance = if resonance.is_finite() {
            resonance.clamp(MIN_RESONANCE, MAX_RESONANCE)
        } else {
            DEFAULT_RESONANCE
        };
        MoogModule {
            cutoff,
            resonance,
            channels: Vec::new(),
            legacy: MoogChannel::new(cutoff, resonance),
        }
    }

    /// Live cutoff update (normalized 0..1). Takes effect on the next block;
    /// the per-channel smoother makes the transition click-free. Non-finite
    /// values are ignored and out-of-range values are clamped. Exported as
    /// `set_cutoff` (and `setCutoff`).
    pub fn set_cutoff(&mut self, cutoff: f64) {
        if cutoff.is_finite() {
            self.cutoff = (cutoff as f32).clamp(MIN_CUTOFF, MAX_CUTOFF);
        }
    }

    #[wasm_bindgen(js_name = setCutoff)]
    pub fn set_cutoff_js(&mut self, cutoff: f64) {
        self.set_cutoff(cutoff);
    }

    /// Live resonance update (multiplier; derived feedback is clamped to the
    /// stable envelope). Exported as `set_resonance` (and `setResonance`).
    pub fn set_resonance(&mut self, resonance: f64) {
        if resonance.is_finite() {
            self.resonance = (resonance as f32).clamp(MIN_RESONANCE, MAX_RESONANCE);
        }
    }

    #[wasm_bindgen(js_name = setResonance)]
    pub fn set_resonance_js(&mut self, resonance: f64) {
        self.set_resonance(resonance);
    }

    /// Clear all filter memory and per-channel slots. Used by explicit reset;
    /// node recreation constructs a brand-new module with zeroed state.
    pub fn reset(&mut self) {
        self.channels.clear();
        self.legacy.reset(self.cutoff, self.resonance);
    }

    /// Process one planar channel through its own persistent filter state.
    pub fn process_channel(
        &mut self,
        channel: u32,
        samples: &js_sys::Float32Array,
    ) -> js_sys::Float32Array {
        let data = self.process_channel_vec(channel, samples.to_vec());
        js_sys::Float32Array::from(&data[..])
    }

    /// Legacy typed-array entry point used by the original worklet.
    pub fn process(&mut self, samples: &js_sys::Float32Array) -> js_sys::Float32Array {
        let samples_vec: Vec<f32> = samples.to_vec();
        let output = self.process_vec(samples_vec);
        js_sys::Float32Array::from(&output[..])
    }

    /// Legacy single-channel slice entry point.
    pub fn process_vec(&mut self, mut samples: Vec<f32>) -> Vec<f32> {
        self.legacy
            .process(&mut samples, self.cutoff, self.resonance);
        samples
    }
}
