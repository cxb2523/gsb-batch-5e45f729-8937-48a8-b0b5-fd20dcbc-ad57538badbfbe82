# Sound pass (optional, for the finished silent render)

Gives a silent code-built video real, measured sound: one recorded sound per cue (whooshes, pops, clicks, risers, impacts), an optional music track, mixed to **-14 LUFS, true peak at most -1.5 dBTP**, measured on the exported MP4.

Adapted from Barty-Bart/motion-graphics `sound-effects` (MIT, see `LICENSE-Barty-Bart-MIT.txt`; approach credited there to Vox @Voxyz_ai). Sound files are CC0 1.0 (`sfx/manifest.json`, sources in `sfx/LICENSES-upstream.md`).

## Rules
- Real recorded sounds only. Never synthesize effects or music in code.
- Claude cannot hear. Everything is measured; the person gets 5 timestamps to check with headphones. Never say "it sounds good".
- Music only from the person (or a track they approve). Pass `--music-source` and `--music-license`; without them the report says LICENCE NOT CONFIRMED.
- Never overwrite a delivered file: `--final` must be a new name (`out/film-v2.mp4`).

## Setup (once)
`python -m pip install librosa soundfile numpy scipy matplotlib` (the setup check offers this as the `audio` item). ffmpeg/ffprobe must be on PATH.

## Steps (run from the project folder)
1. Write `qc/cues.json`, one entry per sound, frames not seconds:
   `[{"f": 0, "type": "bed"}, {"f": 90, "type": "movement", "desc": "camera whip"}, {"f": 212, "type": "appear", "desc": "pin pops"}, {"f": 300, "type": "build_up", "dur_f": 24, "desc": "riser into slam"}, {"f": 324, "type": "reveal", "desc": "wordmark"}]`
2. `python <skill>/sound/scripts/sound_pass.py --video out/film-v1-silent.mp4 --cues qc/cues.json --out out/sound-v1 --final out/film-v1.mp4 [--music music/track.mp3 --music-source "..." --music-license "..."] [--bpm 120 --first-beat 0.0] [--use-case "Instagram Reels"]`
3. Read `out/sound-v1/SOUND.md`. Fix failures (cut-to-beat error over 2 frames, loudness or true peak out of range, digital silence), then re-run with a new version name. Look at `checks/cue-NN.png` for the 5 risky cues.
4. Report: music source and licence (or "not confirmed"), final LUFS and true peak, silence result, the 5 timestamps to check by ear.

## Cue types and placement
| type | kit sound | placement and level |
|---|---|---|
| movement, scene_cut | whoosh | starts 2 f early, -4 dB |
| appear, success | pop | on the frame, -6 dB |
| click | click | on the frame, -6 dB |
| typing | typing, looped to `dur_f` | -8 dB |
| build_up | riser | ENDS on `f + dur_f`, -6 dB |
| reveal | impact | on the frame, the loudest |
| error_or_tech | glitch | on the frame |
| hover_or_small_ui | tick | very quiet, -10 dB |
| bed | room tone | under everything when there is no music |

`--vary` rotates same-category takes so repeats don't sound robotic. Visual hits should land on the beat or 1-2 frames before it.
