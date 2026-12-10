#!/usr/bin/env python3
"""ref_prepare.py - turn an example (reference) video into measured facts, once, before any plan.
Needs ffmpeg + ffprobe + pillow + numpy; yt-dlp only if you pass a link.

  python ref_prepare.py "https://..." --out qc/ref
  python ref_prepare.py my-example.mp4 --out qc/ref

Creates in --out:  ref.mp4 (best copy), sheet-*.jpg (2 fps contact sheets, 1024 px wide or less),
                   scene cuts, audio hits + tempo, loudness, and ref-analysis.json + ref-analysis.md.
Only download videos you may use for study. Nothing is uploaded anywhere."""
import argparse, json, os, re, shutil, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def run(cmd, **kw):
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, **kw).stdout


def download(url, out_dir):
    for tool in (["yt-dlp"], [sys.executable, "-m", "yt_dlp"]):
        if shutil.which(tool[0]) or tool[0] == sys.executable:
            r = subprocess.run(tool + ["-f", "bv*[height<=1080]+ba/b[height<=1080]/b", "--merge-output-format", "mp4",
                                       "--no-playlist", "-o", os.path.join(out_dir, "ref.%(ext)s"), url])
            if r.returncode == 0 and os.path.exists(os.path.join(out_dir, "ref.mp4")):
                return os.path.join(out_dir, "ref.mp4")
    sys.exit("Download failed. Check the link, update yt-dlp (python -m pip install -U yt-dlp), or download the video yourself and pass the file.")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("--out", default="qc/ref")
    ap.add_argument("--fps", type=float, default=2.0)
    ap.add_argument("--cut-threshold", type=float, default=0.3)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)

    if re.match(r"^https?://", a.source):
        path = download(a.source, a.out)
    else:
        if not os.path.exists(a.source):
            sys.exit("File not found: " + a.source)
        path = os.path.join(a.out, "ref" + os.path.splitext(a.source)[1])
        if os.path.abspath(path) != os.path.abspath(a.source):
            shutil.copy2(a.source, path)

    pr = json.loads(run(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", "-show_format", path]))
    v = next(s for s in pr["streams"] if s["codec_type"] == "video")
    has_audio = any(s["codec_type"] == "audio" for s in pr["streams"])
    num, den = (v.get("avg_frame_rate") or v["r_frame_rate"]).split("/")
    fps = float(num) / float(den) if float(den) else 30.0
    dur = float(pr["format"]["duration"])
    info = {"file": path, "width": v["width"], "height": v["height"], "fps": round(fps, 3), "seconds": round(dur, 2),
            "frames": int(round(dur * fps)), "has_audio": has_audio}

    out = run(["ffmpeg", "-i", path, "-vf", f"select='gt(scene,{a.cut_threshold})',showinfo", "-an", "-f", "null", "-"])
    cuts = [round(float(t), 3) for t in re.findall(r"pts_time:([\d.]+)", out)]
    info["scene_cuts_s"] = cuts
    info["scene_cuts_frames"] = [int(round(t * fps)) for t in cuts]

    sheet = os.path.join(a.out, "sheet.jpg")
    subprocess.run([sys.executable, os.path.join(HERE, "sheet.py"), "sheet", path, "--fps", str(a.fps), "--out", sheet], check=True)

    if has_audio:
        try:
            import audio_onsets
            au = audio_onsets.analyse(path, fps=fps, top=40)
            info["audio"] = {"tempo_bpm_guess": au["tempo_bpm_guess"], "beat_seconds": au["beat_seconds"],
                             "strongest_hits": au["strongest_hits"]}
        except Exception as e:  # keep going without audio analysis
            info["audio_error"] = str(e)
        o = run(["ffmpeg", "-i", path, "-af", "ebur128=peak=true", "-vn", "-f", "null", "-"])
        mi = re.findall(r"I:\s+(-?[\d.]+) LUFS", o); tp = re.findall(r"Peak:\s+(-?[\d.]+) dBFS", o)
        if mi: info["loudness_lufs"] = float(mi[-1])
        if tp: info["true_peak_dbtp"] = float(tp[-1])

    with open(os.path.join(a.out, "ref-analysis.json"), "w", encoding="utf-8") as f:
        json.dump(info, f, indent=1)
    md = [f"# Reference analysis: {os.path.basename(path)}", "",
          f"- {info['width']}x{info['height']}, {info['fps']} fps, {info['seconds']} s ({info['frames']} frames)",
          f"- Scene cuts ({len(cuts)}): " + (", ".join(f"{t}s (f{int(round(t*fps))})" for t in cuts) or "none, it is one continuous shot"),
          f"- Contact sheets: {a.out}/sheet*.jpg (2 per second, timestamps on tiles)"]
    if "audio" in info:
        au = info["audio"]
        md += [f"- Tempo guess: {au['tempo_bpm_guess']} BPM; loudness {info.get('loudness_lufs')} LUFS, true peak {info.get('true_peak_dbtp')} dBTP",
               "- Strongest audio hits (s -> frame): " + ", ".join(f"{h['t']}s->f{h['frame']}" for h in au["strongest_hits"][:20])]
    md += ["", "Next: write the beat table into qc/beat-timing.json from these numbers and a look at the sheets. Measure ONCE."]
    open(os.path.join(a.out, "ref-analysis.md"), "w", encoding="utf-8").write("\n".join(md) + "\n")
    print("\n".join(md))


main()
