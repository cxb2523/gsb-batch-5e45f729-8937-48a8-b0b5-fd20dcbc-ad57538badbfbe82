#!/usr/bin/env python3
"""Measured sound pass for a silent code-built motion render (Remotion projects).
Adapted from Barty-Bart/motion-graphics skills/sound-effects/scripts/sound_pass.py (MIT, (c) 2026 Bart);
approach credited there to Vox (@Voxyz_ai). Changes: cues from a simple cues.json (f = frame number), music optional (CC0 room-tone bed
otherwise), optional BPM grid without music, our delivery target (-14 +-0.3 LUFS integrated, true peak <= -1.5 dBTP,
measured on the exported MP4), silence check, Windows-safe temp paths, never overwrites an output.

Usage:
  python scripts/sound_pass.py --video out/film-v3-silent.mp4 --cues qc/cues.json --out out/sound-v3 --final out/film-v3.mp4
      [--music music/track.mp3 --music-source "track, artist, link" --music-license "..."] [--music-db -12]
      [--bpm 120 --first-beat 0.0] [--bed auto|none|path.ogg] [--bed-db 0] [--vary] [--use-case "Instagram Reels"]
      [--target -14] [--tp -1.5] [--manifest <skill>/sfx/manifest.json] [--seed 7]
Needs ffmpeg/ffprobe on PATH and: pip install librosa soundfile numpy scipy matplotlib
"""
import argparse, json, os, re, subprocess, random, shutil
import numpy as np, librosa, soundfile as sf
from scipy.signal import butter, sosfiltfilt, find_peaks
import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
SR = 48000; HERE = os.path.dirname(os.path.abspath(__file__))
ap = argparse.ArgumentParser()
ap.add_argument('--video', required=True); ap.add_argument('--cues', required=True); ap.add_argument('--out', required=True)
ap.add_argument('--final', required=True, help='output mp4 with sound; refuses to overwrite')
ap.add_argument('--manifest', default=os.path.join(HERE, '..', 'sfx', 'manifest.json'))
ap.add_argument('--music'); ap.add_argument('--music-source'); ap.add_argument('--music-license'); ap.add_argument('--music-db', type=float, default=-12.0)
ap.add_argument('--bpm', type=float); ap.add_argument('--first-beat', type=float, default=0.0)
ap.add_argument('--bed', default='auto'); ap.add_argument('--bed-db', type=float, default=0.0)
ap.add_argument('--vary', action='store_true', help='repeat cues of a category rotate through same-category takes')
ap.add_argument('--use-case'); ap.add_argument('--target', type=float, default=-14.0); ap.add_argument('--tp', type=float, default=-1.5)
ap.add_argument('--seed', type=int, default=7)
A = ap.parse_args(); random.seed(A.seed)
if os.path.exists(A.final): raise SystemExit(f'{A.final} exists: pick a new version name (never overwrite a delivered file)')
os.makedirs(os.path.join(A.out, 'checks'), exist_ok=True); tmp = os.path.join(A.out, 'tmp'); os.makedirs(tmp, exist_ok=True)
run = lambda c: subprocess.run(c, capture_output=True, text=True)
probe = lambda e: run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', e, '-of', 'csv=p=0', A.video]).stdout.strip()
dur = float(run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', A.video]).stdout)
n, d = probe('stream=r_frame_rate').split('/'); fps = float(n) / float(d)
cues = json.load(open(A.cues, encoding='utf-8')); man = json.load(open(A.manifest, encoding='utf-8')); base = os.path.dirname(os.path.abspath(A.manifest))
for c in cues:
    c.setdefault('desc', c.get('type', 'cue'))
    if 't' not in c and 'f' in c: c['t'] = round(c['f'] / fps, 4)
    if 'dur' not in c and 'dur_f' in c: c['dur'] = round(c['dur_f'] / fps, 3)
log = [f'video {A.video}: {dur:.3f} s @ {fps:.3f} fps, {len(cues)} cues']
HARD = ('scene_cut', 'reveal', 'movement')
# 1. beat grid: from music (librosa + sub-120 Hz kick check), else from --bpm, else none
grid = None; mstart = 0.0; resid = {}
if A.music:
    y, _ = librosa.load(A.music, sr=SR, mono=True)
    tempo, bf = librosa.beat.beat_track(y=y, sr=SR); beats = librosa.frames_to_time(bf, sr=SR); period = float(np.median(np.diff(beats)))
    low = sosfiltfilt(butter(4, 120, 'low', fs=SR, output='sos'), y); env = np.abs(low); hop = 240
    envd = env[:len(env) // hop * hop].reshape(-1, hop).max(1); te = np.arange(len(envd)) * hop / SR
    pk, _ = find_peaks(envd, height=envd.max() * 0.5, distance=max(1, int(period * 0.6 * SR / hop))); kicks = te[pk]
    o = np.array([kicks[np.argmin(np.abs(kicks - b))] - b for b in beats]) if kicks.size else np.array([])
    med = float(np.median(o)) if o.size else 0.0; grid = beats + med if abs(med) > 0.03 else beats
    log.append(f'librosa {float(np.atleast_1d(tempo)[0]):.1f} BPM, period {period:.3f} s; kicks vs grid median {med * 1000:+.0f} ms -> ' + ('grid SHIFTED' if abs(med) > 0.03 else 'grid OK'))
    fig, ax = plt.subplots(2, 1, figsize=(12, 5), sharex=True); w = 16 * period; mk = te < w
    for a_, g, lab in [(ax[0], beats, 'librosa grid'), (ax[1], grid, 'checked grid')]:
        a_.plot(te[mk], envd[mk], lw=.8); [a_.axvline(b, color='r', lw=1) for b in g if b < w]; a_.set_title(f'{lab}: <120 Hz vs beat lines (first 4 bars)')
    plt.tight_layout(); plt.savefig(os.path.join(A.out, 'beatgrid.png'), dpi=90); plt.close()
    hard = [c['t'] for c in cues if c['type'] in ('scene_cut', 'reveal')]; best = (None, 0.0)
    for s in np.arange(0, max(0.005, min(period * 8, len(y) / SR - dur)), 0.005):
        e = sum(min(abs((grid - s) - t)) for t in hard) if hard else 0
        if best[0] is None or e < best[0]: best = (e, float(s))
    mstart = best[1]; vgrid = grid - mstart; resid = {t: float(min(abs(vgrid - t))) for t in hard}
    log.append(f'music starts {mstart:.3f} s into the track')
elif A.bpm:
    vgrid = A.first_beat + np.arange(0, dur + 1, 60 / A.bpm); resid = {c['t']: float(min(abs(vgrid - c['t']))) for c in cues if c['type'] in ('scene_cut', 'reveal')}
    log.append(f'grid from --bpm {A.bpm} (first beat {A.first_beat:.3f} s), {60 / A.bpm * fps:.2f} frames per beat')
if resid: log.append('cut-to-beat error: ' + ', '.join(f'{t:.2f}s={r * 1000:.0f} ms ({r * fps:.1f} f)' for t, r in resid.items()) + '. Over 2 frames: move the cut in the comp (or the music start), re-render, re-run.')
# 2. one sound per cue: default kit, --vary rotates same-category takes
cmap = man['category_map']; kit = {e['category']: e for e in man['default_kit']}; lib = {}
for e in man['bundled']: lib.setdefault(e['category'], []).append(e)
used = {}
def pick(cat):
    k = kit.get(cat); pool = [e for e in lib.get(cat, []) if not str(e.get('length', '')).startswith('long')] or lib.get(cat, [])
    i = used.get(cat, 0); used[cat] = i + 1
    if A.vary and i > 0 and pool: return pool[(i - 1 + A.seed) % len(pool)]
    return k or (pool[0] if pool else None)
def load(p):
    a, _ = librosa.load(p, sr=SR, mono=False); a = np.atleast_2d(a)
    return (np.vstack([a, a]) if a.shape[0] == 1 else a).T
mix = np.zeros((int(dur * SR) + SR, 2), dtype=np.float32); placed = []
for c in cues:
    c.setdefault('desc', c.get('type', 'cue'))
    cat = cmap.get(c['type']); e = pick(cat) if cat else None
    if not e: log.append(f"no sound for cue {c['t']:.2f}s type {c['type']}"); continue
    path = os.path.join(base, e['file']); a = load(path); gain = 0.0; pre = 0.0
    if c['type'] in ('movement', 'scene_cut'): pre = 2 / fps; gain = -4
    if c['type'] in ('appear', 'click', 'success'): gain = -6
    if c['type'] == 'hover_or_small_ui': gain = -10
    if c['type'] == 'typing':
        need = int(c.get('dur', 1) * SR); a = np.tile(a, (need // len(a) + 1, 1))[:need]; f = int(.05 * SR); a[-f:] *= np.linspace(1, 0, f)[:, None]; gain = -8
    if c['type'] == 'build_up':
        need = int(c.get('dur', .8) * SR); a = a[-need:] if len(a) > need else a; gain = -6; start = c['t'] + c.get('dur', .8) - len(a) / SR
    else: start = c['t'] - pre
    i = max(0, int(start * SR)); a = a * 10 ** (gain / 20); k = min(len(a), len(mix) - i); mix[i:i + k] += a[:k]
    placed.append({**c, 'category': cat, 'sfx': e['file'], 'source_url': e.get('source_url'), 'license': e.get('license', '?'), 'credit': e.get('credit') or e.get('attribution', ''), 'start': round(start, 3), 'gain_db': gain})
# 3. bed: music, or a CC0 room tone so there is no digital silence
if A.music:
    yt, _ = librosa.load(A.music, sr=SR, mono=False); yt = np.atleast_2d(yt); yt = (np.vstack([yt, yt]) if yt.shape[0] == 1 else yt).T
    seg = yt[int(mstart * SR):int(mstart * SR) + len(mix)] * 10 ** (A.music_db / 20); f = int(.6 * SR); seg[-f:] *= np.linspace(1, 0, f)[:, None]; mix[:len(seg)] += seg
    bed_line = f'music {A.music} at {A.music_db} dB'
elif A.bed != 'none':
    bp = os.path.join(base, kit['ambience']['file']) if A.bed == 'auto' else A.bed; b = load(bp); need = len(mix)
    b = np.tile(b, (need // len(b) + 1, 1))[:need] * 10 ** (A.bed_db / 20); f = int(.5 * SR); b[:f] *= np.linspace(0, 1, f)[:, None]; b[-f:] *= np.linspace(1, 0, f)[:, None]; mix += b
    bed_line = f'room-tone bed {os.path.basename(bp)} at {A.bed_db:+.0f} dB (CC0); no music given'
else: bed_line = 'no music, no bed (expect a digital-silence FAIL)'
log.append(bed_line)
mix = mix[:int(dur * SR)]; raw = os.path.join(tmp, 'mix_raw.wav'); sf.write(raw, mix, SR)
# 4. loudness: export, measure the MP4 (stereo), adjust gain/limiter, repeat
def export(g, lim):
    af = f'volume={g:.2f}dB' + (f',alimiter=limit={lim:.4f}:level=false' if lim else '')
    r = run(['ffmpeg', '-y', '-v', 'error', '-i', A.video, '-i', raw, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-af', af, '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-shortest', A.final])
    if r.returncode: raise SystemExit('ffmpeg export failed: ' + r.stderr[-400:])
def measure(p, mono=False):
    o = run(['ffmpeg', '-nostats', '-i', p] + (['-ac', '1'] if mono else []) + ['-af', 'ebur128=peak=true', '-f', 'null', '-']).stderr
    return float(re.findall(r'I:\s+([-\d.]+) LUFS', o)[-1]), float(re.findall(r'Peak:\s+([-\d.]+) dBFS', o)[-1])
g, lim = 0.0, None
for it in range(12):
    export(g, lim); I, P = measure(A.final); log.append(f'pass {it + 1}: gain {g:+.1f} dB, limiter {lim or "off"} -> {I:.1f} LUFS, true peak {P:.1f} dBTP')
    if abs(I - A.target) <= 0.3 and P <= A.tp: break
    if P > A.tp: lim = round((lim or 10 ** ((A.tp - 0.5) / 20)) * 10 ** (-(P - A.tp + 0.2) / 20), 4); lim = max(lim, 0.0625)
    if abs(I - A.target) > 0.3: g += A.target - I
ok = abs(I - A.target) <= 0.3 and P <= A.tp; Im, Pm = measure(A.final, mono=True)
log.append(f'FINAL {A.final}: {I:.1f} LUFS, true peak {P:.1f} dBTP ({"PASS" if ok else "FAIL"} vs {A.target} +-0.3 LUFS, <= {A.tp} dBTP); mono {Im:.1f} LUFS, {Pm:.1f} dBTP')
if g > 10 and not A.music: log.append(f'NOTE: needed {g:+.1f} dB of gain; an SFX-only mix this loud is mostly limiter. Add music or VO for the delivery mix.')
sil = re.findall(r'silence_start: ([\d.]+)', run(['ffmpeg', '-nostats', '-i', A.final, '-af', 'silencedetect=n=-70dB:d=0.05', '-f', 'null', '-']).stderr)
log.append('digital silence (< -70 dB, >= 50 ms): ' + (', '.join(f'{float(s):.2f}s' for s in sil) + ' FAIL unless an intended final fade' if sil else 'none, PASS'))
# 5. proof: frames before/after each cue + waveform window
wav = os.path.join(tmp, 'after.wav'); run(['ffmpeg', '-y', '-v', 'error', '-i', A.final, '-ac', '1', '-ar', str(SR), wav]); au, _ = librosa.load(wav, sr=SR, mono=True)
for k, c in enumerate(placed):
    ims = []
    for tag, dt in (('a', -0.1), ('b', 0.15)):
        p = os.path.join(tmp, f'cue{k}{tag}.png'); run(['ffmpeg', '-y', '-v', 'error', '-ss', f"{max(0, c['t'] + dt):.3f}", '-i', A.final, '-frames:v', '1', '-vf', 'scale=320:-1', p]); ims.append(p)
    fig, ax = plt.subplots(1, 3, figsize=(12, 2.6), gridspec_kw={'width_ratios': [1, 1, 2]})
    for j, p in enumerate(ims):
        if os.path.exists(p): ax[j].imshow(plt.imread(p))
        ax[j].axis('off'); ax[j].set_title('before cue' if j == 0 else 'after cue')
    s0, s1 = max(0, c['t'] - 0.5), min(dur, c['t'] + 0.8); seg = au[int(s0 * SR):int(s1 * SR)]
    ax[2].plot(np.linspace(s0, s1, len(seg)), seg, lw=.4); ax[2].axvline(c['t'], color='r'); ax[2].set_title(f"cue {k} @ {c['t']:.2f}s {c['type']} <- {os.path.basename(c['sfx'])}", fontsize=8)
    plt.tight_layout(); plt.savefig(os.path.join(A.out, 'checks', f'cue-{k:02d}.png'), dpi=80); plt.close()
shutil.rmtree(tmp, ignore_errors=True)
# 6. licences, credits, report
unknown = sorted({c['sfx'] for c in placed if 'CC0' not in str(c['license'])})
credits = sorted({f"{c['sfx']}: {c['credit'] or c['license']} {c['source_url'] or ''}".strip() for c in placed})
music_line = (f"{A.music_source or os.path.basename(A.music)}, {A.music_license}" if A.music_license else f"{A.music_source or os.path.basename(A.music)}: LICENCE NOT CONFIRMED, do not publish until confirmed") if A.music else 'none (room-tone bed, CC0)' if A.bed != 'none' else 'none'
open(os.path.join(A.out, 'CREDITS.txt'), 'w', encoding='utf-8').write('Sound effects (CC0 1.0, credit optional)\n' + '\n'.join(credits) + '\n\nMusic\n' + music_line + '\n')
risk = sorted(placed, key=lambda c: -(resid.get(c['t'], 0) * 10 + {'typing': .5, 'build_up': .4, 'reveal': .3, 'scene_cut': .2, 'movement': .2}.get(c['type'], 0)))[:5]
rep = ['# SOUND.md (sound_pass.py; measured, not judged by ear)', '', f'Final: {A.final}', f'Music: {music_line}', f"Use case: {A.use_case or 'NOT GIVEN (ask where it will be published)'}", '',
       '## Licences', ('- All placed sounds are CC0 1.0 (bundled; source pages re-verified 2026-12-02). Sources can change terms; re-check before publishing.' if not unknown else '- NOT CC0, check before publishing: ' + ', '.join(unknown)),
       '', '## Log'] + ['- ' + l for l in log] + ['', '## Cues'] + [f"- {c['t']:.2f}s (f{c.get('f', round(c['t'] * fps))}) {c['type']} -> {c['sfx']} (start {c['start']}s, {c['gain_db']} dB)" for c in placed] + \
      ['', '## Check these 5 with headphones (you)'] + [f"- {c['t']:.2f}s {c['type']}: {c['desc']}" for c in sorted(risk, key=lambda c: c['t'])] + ['', 'Not claiming it sounds good: listen to these.']
open(os.path.join(A.out, 'SOUND.md'), 'w', encoding='utf-8').write('\n'.join(rep)); print('\n'.join(rep))
raise SystemExit(0 if ok and not sil else 1)
