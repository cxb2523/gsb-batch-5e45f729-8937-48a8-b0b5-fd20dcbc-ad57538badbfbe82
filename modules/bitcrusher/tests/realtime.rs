//! Acceptance-focused tests for live parameter updates, per-channel
//! independence, block integrity, reset cleanliness and long-run bounded
//! behavior of the Bitcrusher module's native core (acceptance A1..A6).

use clawdio_bitcrusher::BitcrusherModule;
use std::time::Instant;

const BLOCK: usize = 128;

fn sine_block(start_sample: usize, len: usize, cycles_per_block: f32, amp: f32) -> Vec<f32> {
    (0..len)
        .map(|i| {
            let t = (start_sample + i) as f32;
            amp * (t * cycles_per_block / len as f32 * std::f32::consts::TAU).sin()
        })
        .collect()
}

/// Left-channel signal used by the stereo independence test.
fn left_block(b: usize) -> Vec<f32> {
    sine_block(b * BLOCK, BLOCK, 5.0, 0.9)
}

/// Right-channel signal used by the stereo independence test.
fn right_block(b: usize) -> Vec<f32> {
    (0..BLOCK)
        .map(|i| {
            let t = (b * BLOCK + i) as f32;
            0.6 * (t * 0.031 + 1.7).sin()
        })
        .collect()
}

#[test]
fn live_bits_change_affects_later_blocks_immediately() {
    let mut bc = BitcrusherModule::new(16);
    // Hold/requantize every sample so the block reflects `bits` directly.
    bc.set_normfreq(1.0);

    bc.set_bits(16.0);
    // Non-integer cycle count keeps the waveform from repeating inside the
    // block, so the fine setting yields many distinct levels.
    let fine = bc.process_channel_vec(0, sine_block(0, BLOCK, 7.3, 0.9));

    // Rapid sequence of updates: only the latest value may win.
    for bits in [2.0, 12.0, 3.0, 8.0] {
        bc.set_bits(bits);
    }
    bc.set_bits(2.0);
    let coarse = bc.process_channel_vec(0, sine_block(0, BLOCK, 7.3, 0.9));

    // With bits=2 the quantization step is 0.5^2 = 0.25; every output sample
    // must land on that grid (re-quantization happens every sample at
    // normfreq=1).
    let step = 0.5_f32.powf(2.0);
    for (i, s) in coarse.iter().enumerate() {
        let on_grid = (s / step).round() * step;
        assert!(
            (s - on_grid).abs() < 1e-5,
            "coarse sample {i} = {s} not on grid {step}"
        );
        assert!(s.is_finite());
    }

    // Fine setting must produce noticeably more distinct levels.
    let mut fine_levels = std::collections::HashSet::new();
    let mut coarse_levels = std::collections::HashSet::new();
    for s in &fine {
        fine_levels.insert(s.to_bits());
    }
    for s in &coarse {
        coarse_levels.insert(s.to_bits());
    }
    assert!(
        fine_levels.len() > coarse_levels.len() * 2,
        "fine={} levels coarse={} levels",
        fine_levels.len(),
        coarse_levels.len()
    );
}

#[test]
fn channels_are_independent_and_match_dedicated_instances() {
    let mut shared = BitcrusherModule::new(6);
    shared.set_normfreq(0.13);

    // Two different channels with different signals, processed interleaved
    // block-by-block through the SAME module (the stereo worklet path).
    let blocks = 16;
    let mut shared_left = Vec::new();
    let mut shared_right = Vec::new();
    for b in 0..blocks {
        let out_l = shared.process_channel_vec(0, left_block(b));
        let out_r = shared.process_channel_vec(1, right_block(b));
        shared_left.extend_from_slice(&out_l);
        shared_right.extend_from_slice(&out_r);
    }

    // Reference: two isolated modules, one per channel, fed the exact same
    // block sequence.
    let mut ref_left = BitcrusherModule::new(6);
    ref_left.set_normfreq(0.13);
    let mut ref_right = BitcrusherModule::new(6);
    ref_right.set_normfreq(0.13);
    let mut ref_left_all = Vec::new();
    let mut ref_right_all = Vec::new();
    for b in 0..blocks {
        ref_left_all.extend_from_slice(&ref_left.process_channel_vec(0, left_block(b)));
        ref_right_all.extend_from_slice(&ref_right.process_channel_vec(0, right_block(b)));
    }

    assert_eq!(shared_left.len(), ref_left_all.len());
    for (i, (a, b)) in shared_left.iter().zip(ref_left_all.iter()).enumerate() {
        assert_eq!(a.to_bits(), b.to_bits(), "left mismatch at {i}");
    }
    for (i, (a, b)) in shared_right.iter().zip(ref_right_all.iter()).enumerate() {
        assert_eq!(a.to_bits(), b.to_bits(), "right mismatch at {i}");
    }

    // The two channels must carry different content (no cross-overwrite).
    let differing = shared_left
        .iter()
        .zip(shared_right.iter())
        .filter(|(a, b)| a.to_bits() != b.to_bits())
        .count();
    assert!(differing > shared_left.len() / 2, "channels appear identical");

    // State slots are bounded by channel count, not by block count.
    assert_eq!(shared.channel_count(), 2);
}

#[test]
fn rapid_updates_preserve_block_lengths_and_finite_output() {
    let mut bc = BitcrusherModule::new(4);
    bc.set_normfreq(0.2);

    let mut consumed = 0usize;
    let mut produced = 0usize;
    for b in 0..240 {
        // 20 rapid adjustments within a 100 ms-style window; only the last
        // value must be used by the following block.
        if b % 4 == 0 {
            for k in 0..20 {
                bc.set_bits((k as f64 * 3.7 + b as f64).rem_euclid(18.0) + 1.0);
                bc.set_normfreq(((k as f32 * 0.07 + b as f32 * 0.01) % 1.0) as f64);
            }
            // Non-finite / out-of-range values must be rejected safely.
            bc.set_bits(f64::NAN);
            bc.set_normfreq(f64::INFINITY);
            bc.set_bits(999.0);
            bc.set_normfreq(5.0);
        }

        let input = sine_block(b * BLOCK, BLOCK, 7.0, 1.0);
        consumed += input.len();
        let output = bc.process_channel_vec(0, input);
        produced += output.len();
        assert_eq!(output.len(), BLOCK);
        for s in &output {
            assert!(s.is_finite(), "non-finite output at block {b}");
        }
    }
    assert_eq!(consumed, produced, "blocks were truncated or duplicated");
}

#[test]
fn reset_restores_clean_state() {
    let mut bc = BitcrusherModule::new(4);
    bc.set_normfreq(0.5);
    // Build up nontrivial sample/hold state.
    for _ in 0..32 {
        let block = vec![0.9_f32; BLOCK];
        let out = bc.process_channel_vec(0, block);
        assert!(out.iter().any(|s| *s != 0.0));
    }

    bc.reset();

    // Reset immediately drops all per-channel state slots.
    assert_eq!(bc.channel_count(), 0);

    // After reset, silence must come back as exact silence within one block
    // (acceptance A4: zero within two blocks). Processing the silence block
    // lazily recreates a single, clean channel slot.
    let silence = vec![0.0_f32; BLOCK];
    let out = bc.process_channel_vec(0, silence);
    assert!(
        out.iter().all(|s| *s == 0.0),
        "residual bitcrusher state after reset: {:?}",
        out.iter().find(|s| **s != 0.0)
    );
    assert_eq!(bc.channel_count(), 1);
}

#[test]
fn long_running_repeated_adjustments_stay_stable_and_fast() {
    let mut bc = BitcrusherModule::new(4);
    bc.set_normfreq(0.1);

    let blocks = 6000; // ~16 s of audio at 48 kHz / 128 samples per block
    let mut early_total = std::time::Duration::ZERO;
    let mut late_total = std::time::Duration::ZERO;
    let mut max_abs = 0.0_f32;

    for b in 0..blocks {
        if b % 46 == 0 {
            let bits = [2.0, 4.0, 8.0, 16.0, 1.0][(b / 46) % 5];
            let freq = [0.05, 0.1, 0.3, 0.7, 1.0][(b / 46) % 5];
            bc.set_bits(bits);
            bc.set_normfreq(freq as f64);
        }
        let input = sine_block(b * BLOCK, BLOCK, 12.0, 1.0);
        let t0 = Instant::now();
        let out = bc.process_channel_vec(0, input);
        let elapsed = t0.elapsed();
        if b < 500 {
            early_total += elapsed;
        } else if b >= blocks - 500 {
            late_total += elapsed;
        }
        for s in &out {
            assert!(s.is_finite());
            max_abs = max_abs.max(s.abs());
            assert!(s.abs() <= 1.0 + 1e-6);
        }
    }

    let early_avg_ns = early_total.as_nanos() / 500;
    let late_avg_ns = late_total.as_nanos() / 500;
    eprintln!(
        "bitcrusher timing: early_avg={early_avg_ns}ns late_avg={late_avg_ns}ns max_abs={max_abs}"
    );
    // The per-block cost is O(block) with constant allocations; allow a very
    // generous machine-noise margin, but no secular growth.
    assert!(
        late_avg_ns <= early_avg_ns * 5 + 2_000_000,
        "per-block cost grew: early {early_avg_ns}ns late {late_avg_ns}ns"
    );
    assert_eq!(bc.channel_count(), 1);
}
