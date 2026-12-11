use wasm_bindgen::prelude::*;

// Live parameter envelopes. All values arriving from the UI/protocol are
// sanitized here so a rapid burst of slider messages (or malformed values)
// can never push the DSP into an unbounded or non-finite state.
const MIN_BITS: u32 = 0;
const MAX_BITS: u32 = 32;
const DEFAULT_BITS: u32 = 4;
const DEFAULT_NORMFREQ: f32 = 0.1;
const MAX_NORMFREQ: f32 = 1.0;

/// Persistent sample-and-hold / quantization state of ONE audio channel.
///
/// Every planar channel owns its own slot, so processing stereo (or more
/// channels) interleaved through a single module never shares phase or held
/// samples between channels.
#[derive(Clone, Copy)]
struct ChannelState {
    /// Fractional phase accumulator driving the sample-and-hold clock.
    phaser: f32,
    /// Last quantized (held) output sample.
    last: f32,
}

impl Default for ChannelState {
    fn default() -> Self {
        Self {
            phaser: 0.0,
            last: 0.0,
        }
    }
}

impl ChannelState {
    /// Drop all memory so the channel resumes from a clean slate.
    fn clear(&mut self) {
        *self = ChannelState::default();
    }

    /// Process one planar channel in place. `bits`/`normfreq` are the latest
    /// parameter snapshot for this block; parameter messages are applied
    /// between audio quanta, so a block is never processed with a half-updated
    /// parameter set.
    fn process(&mut self, samples: &mut [f32], bits: u32, normfreq: f32) {
        let bits = bits.clamp(MIN_BITS, MAX_BITS);
        let step = 0.5_f32.powf(bits as f32);
        // `normfreq` is the phase increment per sample and is meaningful in
        // [0, 1]. Clamping keeps the hold clock bounded no matter how many
        // updates arrive in a short window.
        let increment = normfreq.clamp(0.0, MAX_NORMFREQ);

        for sample in samples.iter_mut() {
            // A non-finite input block must never poison the persistent hold
            // state; treat it as silence for this sample.
            let input = if sample.is_finite() { *sample } else { 0.0 };

            self.phaser += increment;
            if self.phaser >= 1.0 {
                // increment <= 1 and the accumulator is wrapped every tick,
                // so `fract` keeps it bounded (equivalent to the original
                // `phaser -= 1.0` for all valid inputs).
                self.phaser = self.phaser.fract();

                let quantized = step * (input / step + 0.5).floor();
                self.last = if quantized.is_finite() {
                    quantized
                } else {
                    0.0
                };
            }

            let output = if self.last.is_finite() {
                self.last
            } else {
                0.0
            };
            *sample = output;
        }
    }
}

#[wasm_bindgen]
pub struct BitcrusherModule {
    /// Current bit depth (live-updatable between blocks).
    bits: u32,
    /// Current normalized sample-and-hold frequency (live-updatable).
    normfreq: f32,
    /// One independent state slot per planar input channel. It grows only
    /// when a new positional channel id is seen (bounded by the graph's
    /// channel count) and never with playback duration.
    channels: Vec<ChannelState>,
    /// State backing the legacy single-channel `process`/`process_vec` API
    /// (kept for the existing Rust tests and direct WASM consumers).
    legacy: ChannelState,
}

// Native host core (Rust tests / non-WASM callers). This block is not
// exported to JavaScript; the `#[wasm_bindgen]` block below wraps these
// slice routines with typed-array entry points.
impl BitcrusherModule {
    /// Process one planar channel through its own persistent state slot.
    ///
    /// The routine is O(samples) and reuses the supplied `Vec` as output; the
    /// only long-lived storage is the fixed-per-channel state, so per-block
    /// cost cannot grow with playback time.
    pub fn process_channel_vec(
        &mut self,
        channel: u32,
        mut samples: Vec<f32>,
    ) -> Vec<f32> {
        let index = channel as usize;
        if index >= self.channels.len() {
            self.channels
                .resize_with(index + 1, ChannelState::default);
        }

        // Snapshot the parameters once per block so the whole block is
        // rendered with one consistent value even if a setter were invoked
        // re-entrantly (in the worklet, messages are handled between blocks).
        let bits = self.bits;
        let normfreq = self.normfreq;
        self.channels[index].process(&mut samples, bits, normfreq);
        samples
    }

    /// Number of allocated per-channel state slots (observability helper for
    /// bounded-state / long-run checks).
    pub fn channel_count(&self) -> usize {
        self.channels.len()
    }
}

#[wasm_bindgen]
impl BitcrusherModule {
    pub fn new(bits: usize) -> BitcrusherModule {
        BitcrusherModule {
            bits: (bits as u32).clamp(MIN_BITS, MAX_BITS),
            normfreq: DEFAULT_NORMFREQ,
            channels: Vec::new(),
            legacy: ChannelState::default(),
        }
    }

    /// Live bit-depth update. Takes effect on the next processed block; the
    /// block currently being rendered is never interrupted. Non-finite values
    /// fall back to the default and out-of-range values are clamped. Exported
    /// to JS as `set_bits` (and `setBits`).
    pub fn set_bits(&mut self, bits: f64) {
        self.bits = if bits.is_finite() {
            let rounded = bits.round() as i64;
            rounded.clamp(MIN_BITS as i64, MAX_BITS as i64) as u32
        } else {
            DEFAULT_BITS
        };
    }

    #[wasm_bindgen(js_name = setBits)]
    pub fn set_bits_js(&mut self, bits: f64) {
        self.set_bits(bits);
    }

    /// Live normalized hold-frequency update in [0, 1]. Exported to JS as
    /// `set_normfreq` (and `setNormfreq`).
    pub fn set_normfreq(&mut self, normfreq: f64) {
        self.normfreq = if normfreq.is_finite() {
            (normfreq as f32).clamp(0.0, MAX_NORMFREQ)
        } else {
            DEFAULT_NORMFREQ
        };
    }

    #[wasm_bindgen(js_name = setNormfreq)]
    pub fn set_normfreq_js(&mut self, normfreq: f64) {
        self.set_normfreq(normfreq);
    }

    /// Drop every persistent processing state. Used by an explicit reset and by
    /// lifecycle tests; node recreation constructs a brand-new module anyway.
    /// After this call `channel_count()` is 0 and the next processed block
    /// lazily creates one clean slot.
    pub fn reset(&mut self) {
        for channel in self.channels.iter_mut() {
            channel.clear();
        }
        self.channels.clear();
        self.legacy.clear();
    }

    /// Process one planar channel through its own persistent state slot.
    /// `channel` is the stable positional channel id (0 = first channel of the
    /// first input bus, 1 = second channel, ...).
    pub fn process_channel(
        &mut self,
        channel: u32,
        samples: &js_sys::Float32Array,
    ) -> js_sys::Float32Array {
        let data = self.process_channel_vec(channel, samples.to_vec());
        js_sys::Float32Array::from(&data[..])
    }

    /// Legacy typed-array entry point used by the original worklet.
    pub fn process(
        &mut self,
        samples: &js_sys::Float32Array,
        normfreq: f32,
    ) -> js_sys::Float32Array {
        let samples_vec: Vec<f32> = samples.to_vec();
        let output = self.process_vec(samples_vec, normfreq);
        js_sys::Float32Array::from(&output[..])
    }

    /// Legacy single-channel slice entry point. `normfreq` is applied to the
    /// legacy state and mirrored into the live parameter so direct callers and
    /// the per-channel path share the same latest value.
    pub fn process_vec(&mut self, samples: Vec<f32>, normfreq: f32) -> Vec<f32> {
        if normfreq.is_finite() {
            self.normfreq = normfreq.clamp(0.0, MAX_NORMFREQ);
        }
        let mut output = samples;
        self.legacy
            .process(&mut output, self.bits, self.normfreq);
        output
    }
}

// Don't forget to add this for panic handling
// #[wasm_bindgen(start)]
// pub fn main() {
//     console_error_panic_hook::set_once();
// }
