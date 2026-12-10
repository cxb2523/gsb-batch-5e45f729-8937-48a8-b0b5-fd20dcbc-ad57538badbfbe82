#!/usr/bin/env python3
"""sheet.py - contact sheets and reference|build comparison sheets, always 1024 px wide or less.
Needs ffmpeg + pillow.

  # contact sheet of a whole video, 2 frames per second, 6 columns
  python sheet.py sheet video.mp4 --fps 2 --out qc/sheet.jpg
  # a 10 fps strip of one beat (seconds 4 to 5)
  python sheet.py sheet video.mp4 --start 4 --dur 1 --fps 10 --cols 5 --out qc/strip-beat3.jpg
  # reference | build pairs at the same times (seconds), 2 pairs per row
  python sheet.py pair ref.mp4 build.mp4 --times 1.0,2.5,4.0,6.2 --out qc/pairs.jpg

Big videos make several sheets (sheet-1.jpg, sheet-2.jpg ...), 24 tiles at most per sheet."""
import argparse, os, subprocess, sys, tempfile, glob
from PIL import Image, ImageDraw

MAXW = 1024


def label(im, text):
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 8 * len(text) + 8, 16], fill=(0, 0, 0))
    d.text((4, 2), text, fill=(255, 255, 0))
    return im


def grab(video, t, w, tmp, name):
    out = os.path.join(tmp, name)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", video, "-frames:v", "1",
                    "-vf", f"scale={w}:-2", out], check=True)
    return Image.open(out).convert("RGB")


def probe_duration(video):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", video],
                       stdout=subprocess.PIPE, text=True)
    return float(r.stdout.strip())


def compose(tiles, cols, out):
    w, h = tiles[0].size
    rows = (len(tiles) + cols - 1) // cols
    sheet = Image.new("RGB", (w * cols, h * rows), (20, 20, 20))
    for i, t in enumerate(tiles):
        sheet.paste(t, ((i % cols) * w, (i // cols) * h))
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    sheet.save(out, quality=88)
    print("wrote", out, sheet.size)


def cmd_sheet(a):
    dur = probe_duration(a.video)
    start = a.start or 0.0
    length = a.dur if a.dur else dur - start
    n = max(1, int(length * a.fps))
    times = [start + i / a.fps for i in range(n)]
    cols = a.cols
    w = MAXW // cols
    per = 24
    base, ext = os.path.splitext(a.out)
    with tempfile.TemporaryDirectory() as tmp:
        chunks = [times[i:i + per] for i in range(0, len(times), per)]
        for ci, chunk in enumerate(chunks):
            tiles = [label(grab(a.video, t, w, tmp, f"f{ci}_{k}.png"), f"{t:.2f}s") for k, t in enumerate(chunk)]
            compose(tiles, cols, a.out if len(chunks) == 1 else f"{base}-{ci + 1}{ext}")


def cmd_pair(a):
    times = [float(x) for x in a.times.split(",")]
    w = MAXW // 4  # 2 pairs per row = 4 tiles per row
    tiles = []
    with tempfile.TemporaryDirectory() as tmp:
        for k, t in enumerate(times):
            tiles.append(label(grab(a.ref, t, w, tmp, f"r{k}.png"), f"REF {t:.2f}s"))
            b = grab(a.build, t, w, tmp, f"b{k}.png")
            if b.size != tiles[-1].size:
                b = b.resize(tiles[-1].size)
            tiles.append(label(b, f"BUILD {t:.2f}s"))
        compose(tiles, 4, a.out)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("sheet"); s.add_argument("video"); s.add_argument("--fps", type=float, default=2)
    s.add_argument("--start", type=float); s.add_argument("--dur", type=float)
    s.add_argument("--cols", type=int, default=6); s.add_argument("--out", default="qc/sheet.jpg")
    p = sub.add_parser("pair"); p.add_argument("ref"); p.add_argument("build")
    p.add_argument("--times", required=True); p.add_argument("--out", default="qc/pairs.jpg")
    a = ap.parse_args()
    cmd_sheet(a) if a.cmd == "sheet" else cmd_pair(a)
