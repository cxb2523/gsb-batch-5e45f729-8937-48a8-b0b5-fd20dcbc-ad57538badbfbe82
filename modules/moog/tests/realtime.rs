//! Acceptance-focused tests for live cutoff/resonance updates, per-channel
//! independence, block integrity, reset cleanliness and long-run stability
//! of the Moog filter's native core (acceptance A1..A6).

use clawdio_moog::MoogModule;
use std::time::Instant;

const BLOCK: usize = 128;
const SR: f32 = 48000.0;

fn sine_block(start_sample: usize, freq_hz: f32, sample_rate: f32, amp: f32) -> Vec<f32> {
    (0..BLOCK)
        .map(|i| {
            let t = (start_sample + i) as f32 / sample_rate;
            amp * (std::f32::consts::TAU * freq_hz * t).sin()
        })
        .collect()
}

/// Deterministic LCG so long-run tests need no extra dev-dependencies.
struct Lcg(u64);
impl Lcg {
    fn next_f32(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1103515245).wrapping_add(12345);
        ((self.0 >> 33) as f32 / (1u32 << 31) as f32) * 2.0 - 1.0
    }
}

fn rms(samples: &[f32]) -> f32 {
    let sum: f32 = samples.iter().map(|s| s * s).sum();
    (sum / samples.len() as f32).sqrt()
}

#[test]
fn live_cutoff_changes_filter_output_in_later_blocks() {
    // 6 kHz at 48 kHz with 128-sample blocks is exactly 16 cycles/block,
    // so replaying the same block stays phase-continuous.
    let input = sine_block(0, 6000.0, SR, 0.8);

    // Start wide open on a running instance.
    let mut moog = MoogModule::new(1.0, 0.0);
    for _ in 0..8 {
        moog.process_channel_vec(0, input.clone());
    }
    let open = moog.process_channel_vec(0, input.clone());
    let open_rms = rms(&open);
    assert!(open_rms > 0.3, "open cutoff rms={open_rms}");

    // Drag cutoff fully closed while playback continues. The setter only
    // changes the target; subsequent blocks must use the new value.
    moog.set_cutoff(0.02);
    for _ in 0..12 {
        moog.process_channel_vec(0, input.clone());
    }
    let closed = moog.process_channel_vec(0, input.clone());
    let closed_rms = rms(&closed);
    assert!(closed_rms < 0.005, "closed cutoff rms={closed_rms}");
    for s in &closed {
        assert!(s.is_finite());
    }

    // Reopen: the effect must recover rather than stay muted/stuck.
    moog.set_cutoff(1.0);
    for _ in 0..12 {
        moog.process_channel_vec(0, input.clone());
    }
    let reopened = moog.process_channel_vec(0, input);
    let reopened_rms = rms(&reopened);
    assert!(reopened_rms > 0.3, "reopened cutoff rms={reopened_rms}");
    for s in &reopened {
        assert!(s.is_finite());
    }
}

#[test]
fn live_resonance_changes_the_response() {
    let input = sine_block(0, 1200.0, SR, 0.8);
    let mut moog = MoogModule::new(0.5, 0.0);

    // Running at zero resonance first.
    for _ in 0..12 {
        moog.process_channel_vec(0, input.clone());
    }
    let out_low = moog.process_channel_vec(0, input.clone());
    let low_rms = rms(&out_low);

    // Rapid resonance drag to the high (feedback-saturated) end; the latest
    // value is what the following blocks use.
    for r in [0.5_f64, 1.0, 2.0, 4.0, 9.0] {
        moog.set_resonance(r);
    }
    for _ in 0..12 {
        moog.process_channel_vec(0, input.clone());
    }
    let out_high = moog.process_channel_vec(0, input);
    let high_rms = rms(&out_high);

    let mean_abs_diff: f32 = out_low
        .iter()
        .zip(out_high.iter())
        .map(|(a, b)| (a - b).abs())
        .sum::<f32>()
        / BLOCK as f32;
    assert!(
        mean_abs_diff > 0.02,
        "resonance change produced no difference (mean|d|={mean_abs_diff}, low_rms={low_rms}, high_rms={high_rms})"
    );
    for s in out_low.iter().chain(out_high.iter()) {
        assert!(s.is_finite());
        assert!(s.abs() <= 1.0001);
    }
}

#[test]
fn channels_are_independent_and_match_dedicated_instances() {
    let mut shared = MoogModule::new(0.35, 2.0);
    let blocks = 24;

    let left_signal = |b: usize| sine_block(b * BLOCK, 330.0, SR, 0.8);
    let right_signal = |b: usize| {
        let mut rng = Lcg(9000 + b as u64);
        (0..BLOCK).map(|_| rng.next_f32() * 0.5).collect::<Vec<f32>>()
    };

    let mut shared_left = Vec::new();
    let mut shared_right = Vec::new();
    for b in 0..blocks {
        shared_left.extend_from_slice(&shared.process_channel_vec(0, left_signal(b)));
        shared_right.extend_from_slice(&shared.process_channel_vec(1, right_signal(b)));
    }

    let mut ref_left = MoogModule::new(0.35, 2.0);
    let mut ref_right = MoogModule::new(0.35, 2.0);
    let mut ref_left_all = Vec::new();
    let mut ref_right_all = Vec::new();
    for b in 0..blocks {
        ref_left_all.extend_from_slice(&ref_left.process_channel_vec(0, left_signal(b)));
        ref_right_all.extend_from_slice(&ref_right.process_channel_vec(0, right_signal(b)));
    }

    assert_eq!(shared_left.len(), ref_left_all.len());
    for (i, (a, b)) in shared_left.iter().zip(ref_left_all.iter()).enumerate() {
        assert_eq!(a.to_bits(), b.to_bits(), "left mismatch at {i}");
    }
    for (i, (a, b)) in shared_right.iter().zip(ref_right_all.iter()).enumerate() {
        assert_eq!(a.to_bits(), b.to_bits(), "right mismatch at {i}");
    }

    let differing = shared_left
        .iter()
        .zip(shared_right.iter())
        .filter(|(a, b)| a.to_bits() != b.to_bits())
        .count();
    assert!(differing > shared_left.len() / 2);
    assert_eq!(shared.channel_count(), 2);
}

#[test]
fn rapid_updates_and_bad_values_keep_blocks_finite_and_complete() {
    let mut moog = MoogModule::new(0.1, 1.0);
    let mut rng = Lcg(42);

    let mut consumed = 0usize;
    let mut produced = 0usize;
    for b in 0..300 {
        if b % 3 == 0 {
            // 20 rapid drag updates within one scheduling window.
            for k in 0..20 {
                moog.set_cutoff((k as f64 * 0.047 + b as f64 * 0.003) % 1.0);
                moog.set_resonance((k as f64 * 0.29 + b as f64 * 0.01) % 8.0);
            }
            // Malformed values must be sanitized, never poisoning state.
            moog.set_cutoff(f64::NAN);
            moog.set_cutoff(f64::INFINITY);
            moog.set_resonance(f64::NEG_INFINITY);
            moog.set_resonance(1.0e9);
            // Final sane value is what the following block uses.
            moog.set_cutoff(0.4);
            moog.set_resonance(2.0);
        }

        let input: Vec<f32> = (0..BLOCK)
            .map(|i| {
                let t = (b * BLOCK + i) as f32 / SR;
                0.7 * (std::f32::consts::TAU * 440.0 * t).sin() + 0.2 * rng.next_f32()
            })
            .collect();
        consumed += input.len();
        let output = moog.process_channel_vec(0, input);
        produced += output.len();
        assert_eq!(output.len(), BLOCK);
        for s in &output {
            assert!(s.is_finite(), "non-finite at block {b}");
            assert!(s.abs() <= 1.0001, "output out of range at block {b}: {s}");
        }
    }
    assert_eq!(consumed, produced);
}

#[test]
fn reset_clears_filter_memory() {
    let mut moog = MoogModule::new(0.7, 8.0);
    let mut rng = Lcg(7);
    // Drive the resonant ladder with hot material to build real state.
    for _ in 0..64 {
        let block: Vec<f32> = (0..BLOCK)
            .map(|_| (rng.next_f32() * 1.2).clamp(-1.0, 1.0))
            .collect();
        let out = moog.process_channel_vec(0, block);
        assert!(out.iter().any(|s| *s != 0.0));
    }

    moog.reset();
    assert_eq!(moog.channel_count(), 0);

    // A fresh/rebuilt instance fed silence must settle to exact silence
    // within the first block (A4 expects <= 2 blocks).
    let silence = vec![0.0_f32; BLOCK];
    let out = moog.process_channel_vec(0, silence.clone());
    assert!(
        out.iter().all(|s| *s == 0.0),
        "residual moog state after reset: {:?}",
        out.iter().find(|s| **s != 0.0)
    );

    // Legacy single-channel entry point is cleared as well.
    let legacy_out = moog.process_vec(silence);
    assert!(legacy_out.iter().all(|s| *s == 0.0));
    // The silence block lazily recreated one clean channel slot.
    assert_eq!(moog.channel_count(), 1);
}

#[test]
fn long_running_sweep_is_stable_and_block_cost_does_not_grow() {
    let mut moog = MoogModule::new(0.065, 3.5);
    let mut rng = Lcg(20261211);

    // 6000 blocks * 128 samples at 48 kHz ~= 16 s of continuous audio with
    // a parameter change roughly every second.
    let blocks = 6000;
    let mut early_total = std::time::Duration::ZERO;
    let mut late_total = std::time::Duration::ZERO;
    let mut max_abs = 0.0_f32;

    for b in 0..blocks {
        if b % 46 == 0 {
            let cutoff = [0.02, 0.08, 0.25, 0.5, 0.8, 1.0][(b / 46) % 6];
            let resonance = [0.0, 0.5, 1.0, 3.5, 9.0][(b / 46) % 5];
            moog.set_cutoff(cutoff as f64);
            moog.set_resonance(resonance as f64);
        }

        let input: Vec<f32> = (0..BLOCK)
            .map(|i| {
                let t = (b * BLOCK + i) as f32 / SR;
                let tone = 0.75 * (std::f32::consts::TAU * 220.0 * t).sin()
                    + 0.25 * (std::f32::consts::TAU * 1760.0 * t).sin();
                let noise = rng.next_f32() * 0.08;
                (tone + noise).clamp(-1.2, 1.2)
            })
            .collect();

        let t0 = Instant::now();
        let out = moog.process_channel_vec(0, input);
        let elapsed = t0.elapsed();
        if b < 500 {
            early_total += elapsed;
        } else if b >= blocks - 500 {
            late_total += elapsed;
        }

        for s in &out {
            assert!(s.is_finite(), "NaN/Inf at block {b}");
            max_abs = max_abs.max(s.abs());
            assert!(s.abs() <= 1.0001, "runaway sample at block {b}: {s}");
        }
    }

    let early_avg_ns = early_total.as_nanos() / 500;
    let late_avg_ns = late_total.as_nanos() / 500;
    eprintln!(
        "moog timing: early_avg={early_avg_ns}ns late_avg={late_avg_ns}ns max_abs={max_abs}"
    );
    // Generous machine-noise margin; the implementation allocates a fixed
    // number of block-sized vectors and keeps a fixed number of states, so
    // no secular per-block cost growth is possible.
    assert!(
        late_avg_ns <= early_avg_ns * 5 + 2_000_000,
        "per-block cost grew: early {early_avg_ns}ns late {late_avg_ns}ns"
    );
    assert_eq!(moog.channel_count(), 1);
}
