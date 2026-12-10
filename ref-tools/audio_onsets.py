#!/usr/bin/env python3
"""audio_onsets.py - find hits (onsets), a tempo guess and a beat grid in any audio or video file.
Needs only ffmpeg + numpy (no librosa).

  python audio_onsets.py song.mp3 [--fps 30] [--top 40] [--json out.json]

Prints: tempo guess, the strongest hits with time (s) and frame number, and the beat grid start.
Use it to line key visual hits up with the music, or to read the hit times of an example video."""
import argparse, json, subprocess, sys
import numpy as np

SR = 22050


def decode(path, start=None, dur=None):
    cmd = ["ffmpeg", "-v", "error"]
    if start is not None:
        cmd += ["-ss", str(start)]
    if dur is not None:
        cmd += ["-t", str(dur)]
    cmd += ["-i", path, "-vn", "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"]
    raw = subprocess.run(cmd, stdout=subprocess.PIPE, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32)


def onset_envelope(y, n_fft=1024, hop=256):
    if len(y) < n_fft * 2:
        return np.zeros(1), hop
    win = np.hanning(n_fft).astype(np.float32)
    n = 1 + (len(y) - n_fft) // hop
    idx = np.arange(n_fft)[None, :] + hop * np.arange(n)[:, None]
    spec = np.abs(np.fft.rfft(y[idx] * win, axis=1))
    logspec = np.log1p(30.0 * spec)
    flux = np.maximum(0, np.diff(logspec, axis=0)).sum(axis=1)
    flux = np.concatenate([[0], flux])
    k = 5
    flux = np.convolve(flux, np.ones(k) / k, mode="same")
    return flux, hop


def pick_peaks(env, hop, min_gap_s=0.08):
    frame_s = hop / SR
    # adaptive threshold: local median + k * local spread
    w = int(0.5 / frame_s)
    pad = np.pad(env, (w, w), mode="edge")
    med = np.array([np.median(pad[i:i + 2 * w + 1]) for i in range(len(env))]) if len(env) < 6000 else \
        np.convolve(env, np.ones(2 * w + 1) / (2 * w + 1), mode="same")
    thr = med + 0.35 * (env.max() - med.min()) * 0.25
    gap = max(1, int(min_gap_s / frame_s))
    peaks = []
    for i in range(1, len(env) - 1):
        if env[i] > thr[i] and env[i] >= env[i - 1] and env[i] > env[i + 1]:
            if peaks and i - peaks[-1] < gap:
                if env[i] > env[peaks[-1]]:
                    peaks[-1] = i
            else:
                peaks.append(i)
    return peaks


def tempo(env, hop):
    frame_s = hop / SR
    e = env - env.mean()
    if len(e) < 200:
        return None
    ac = np.correlate(e, e, mode="full")[len(e) - 1:]
    lo, hi = int(60 / 200 / frame_s), int(60 / 60 / frame_s)
    seg = ac[lo:hi]
    if len(seg) == 0:
        return None
    lag = lo + int(np.argmax(seg))
    bpm = 60.0 / (lag * frame_s)
    while bpm < 80:
        bpm *= 2
    while bpm > 170:
        bpm /= 2
    return round(float(bpm), 1)


def analyse(path, fps=30.0, top=40, start=None, dur=None):
    y = decode(path, start, dur)
    if len(y) == 0:
        raise SystemExit("no audio found in " + path)
    env, hop = onset_envelope(y)
    frame_s = hop / SR
    peaks = pick_peaks(env, hop)
    t0 = start or 0.0
    hits = [{"t": round(t0 + p * frame_s, 3), "frame": int(round((t0 + p * frame_s) * fps)), "strength": float(env[p])} for p in peaks]
    strong = sorted(hits, key=lambda h: -h["strength"])[:top]
    strong.sort(key=lambda h: h["t"])
    mx = max((h["strength"] for h in strong), default=1.0) or 1.0
    for h in strong:
        h["strength"] = round(h["strength"] / mx, 2)
    bpm = tempo(env, hop)
    return {"file": path, "seconds": round(len(y) / SR, 2), "tempo_bpm_guess": bpm,
            "beat_seconds": round(60.0 / bpm, 3) if bpm else None, "fps": fps,
            "all_hits": len(hits), "strongest_hits": strong}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("file")
    ap.add_argument("--fps", type=float, default=30.0)
    ap.add_argument("--top", type=int, default=40)
    ap.add_argument("--start", type=float)
    ap.add_argument("--dur", type=float)
    ap.add_argument("--json")
    a = ap.parse_args()
    r = analyse(a.file, a.fps, a.top, a.start, a.dur)
    print(f"{r['file']}: {r['seconds']} s, tempo guess {r['tempo_bpm_guess']} BPM, {r['all_hits']} hits found")
    print("strongest hits (time s | frame @%g fps | strength 0-1):" % a.fps)
    for h in r["strongest_hits"]:
        print(f"  {h['t']:8.3f} | {h['frame']:6d} | {h['strength']}")
    if a.json:
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump(r, f, indent=1)
        print("saved", a.json)
