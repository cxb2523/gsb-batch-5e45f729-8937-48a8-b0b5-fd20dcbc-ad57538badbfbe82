# -*- coding: utf-8 -*-
"""
End-to-end smoke test driving the REAL MainWindow (no mocks of the app
itself) against generated media, through the same methods the keyboard
shortcuts call.

It verifies the headline requirements in one running application:

* rapid play_async() calls keep a single main-player worker thread and the
  projection always matches the selected entry;
* an interrupted fade-out leaves a deterministic volume on the next play;
* the countdown row cannot outlive / contradict the projection;
* destroying and recreating the projector window raises no errors and the
  rebuilt window restores a coherent display;
* rapid background-music switches keep a single BG worker thread.

Fixtures (wav/png + a .fest config) are generated into a temp directory.
"""

import json
import os
import sys
import tempfile
import threading
import time
import wave
import struct
import zlib

sys.path.insert(0, os.path.abspath(os.path.join(os.path.split(__file__)[0], "..", "src")))

import wx
import vlc

import main as main_module
from constants import Config, Strings
from projector import MODE_IMAGES, MODE_VIDEO, MODE_COUNTDOWN


def make_wav(path, seconds=2):
    wf = wave.open(path, 'wb')
    wf.setnchannels(1)
    wf.setsampwidth(2)
    wf.setframerate(44100)
    wf.writeframes(b'\x00\x00' * 44100 * seconds)
    wf.close()


def make_png(path, size=32):
    # Minimal valid solid-colour PNG built without third-party deps.
    def chunk(tag, data):
        c = tag + data
        return struct.pack('>I', len(data)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)
    raw = b''
    for _ in range(size):
        raw += b'\x00' + b'\x20\x40\x80' * size
    png = (b'\x89PNG\r\n\x1a\n'
           + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 2, 0, 0, 0))
           + chunk(b'IDAT', zlib.compress(raw))
           + chunk(b'IEND', b''))
    with open(path, 'wb') as f:
        f.write(png)


APP = None


def pump(ms):
    wx.CallLater(ms, APP.ExitMainLoop)
    APP.MainLoop()


def worker_thread_named(name):
    return [t for t in threading.enumerate() if t.name == name]


def main():
    global APP

    workdir = tempfile.mkdtemp(prefix='festengine_e2e_')
    files_dir = os.path.join(workdir, 'files')
    bg_dir = os.path.join(workdir, 'bg')
    os.makedirs(files_dir)
    os.makedirs(bg_dir)

    make_wav(os.path.join(files_dir, '001 First.wav'))
    make_png(os.path.join(files_dir, '001 First.png'))
    make_wav(os.path.join(files_dir, '002 Second.wav'))
    make_png(os.path.join(files_dir, '002 Second.png'))
    make_wav(os.path.join(files_dir, '003 Third.wav'))
    make_wav(os.path.join(bg_dir, 'bg one.wav'))
    make_wav(os.path.join(bg_dir, 'bg two.wav'))

    fest_path = os.path.join(workdir, 'session.fest')
    config = {
        Config.PROJECTOR_SCREEN: 0,
        Config.VLC_ARGUMENTS: "",
        Config.FILENAME_RE: r"^(?P<num>\d{3})[\W_]+(?P<name>.*)$",
        Config.BG_TRACKS_DIR: bg_dir,
        Config.BG_ZAD_PATH: "",
        Config.FILES_DIRS: [files_dir],
        Config.BG_FADE_STOP_DELAYS: 0.005,
        Config.BG_FADE_PAUSE_DELAYS: 0.005,
        Config.C2_DATABASE_PATH: "",
        Config.TEXT_WIN_FIELDS: [],
        Config.COUNTDOWN_OPENING_TEXT: "opening",
        Config.COUNTDOWN_INTERMISSION_TEXT: "break",
        Config.COUNTDOWN_TIME_FMT: "see you %s",
    }
    with open(fest_path, 'w', encoding='utf-8') as f:
        json.dump(config, f)
    with open(os.path.join(workdir, 'last_fest.txt'), 'w', encoding='utf-8') as f:
        f.write(fest_path)

    os.chdir(workdir)

    APP = wx.App(False)
    frame = main_module.MainWindow(None, "E2E")
    pump(400)  # Let the deferred init() load data and the BG playlist.

    failures = []

    def check(cond, msg):
        if not cond:
            failures.append(msg)
            print("FAIL:", msg)

    # ------------------------------------------------ data loaded ------------------------------------------------
    check(frame.grid.GetNumberRows() >= 4, "grid should contain 3 tracks + a countdown row")
    check(frame.bg_player.playlist is not None and len(frame.bg_player.playlist) == 2,
          "background playlist loaded")

    # ----------------------------------------- projector create / destroy -----------------------------------------
    frame.ensure_proj_win()
    pump(200)
    check(frame.proj_win is not None and frame.proj_win.alive, "projector window created")
    check(frame.proj_win.display_mode == MODE_IMAGES, "fresh projector starts on images")

    # ------------------------------------------------ rapid plays -------------------------------------------------
    # Rows: 0 = countdown, 1..3 = tracks 001/002/003 (all audio here).
    def select_and_play(row):
        frame.grid.SetGridCursor(row, 0)
        frame.grid.SelectRow(row)
        frame.play_async()

    for row in (1, 2, 3, 1, 2):
        select_and_play(row)
        pump(120)

    check(len(worker_thread_named('main-player-worker')) == 1,
          "exactly one main worker thread after rapid plays")
    check(frame.player_worker.generation >= 5, "each play bumped the generation")
    check(frame.is_playing, "the last requested track is playing")

    # Give the last play time to settle, then verify its volume is the
    # configured baseline (not a value inherited from an interrupted fade).
    pump(400)
    target_vol = frame.vol_control.GetValue()
    check(frame.player.audio_get_volume() == target_vol,
          "new play lands on the configured volume (got %s, want %s)"
          % (frame.player.audio_get_volume(), target_vol))

    # ------------------------------------------- fade-out interruption -------------------------------------------
    frame.stop_async(fade_out=True)
    pump(60)  # Let the fade-out make some progress, then interrupt with a play.
    select_and_play(3)
    pump(500)
    check(frame.is_playing, "playback resumed after interrupting the fade-out")
    check(frame.player.audio_get_volume() == target_vol,
          "interrupted fade-out does not strand a half volume (got %s, want %s)"
          % (frame.player.audio_get_volume(), target_vol))
    check(len(worker_thread_named('main-player-worker')) == 1,
          "interrupting a fade spawns no extra thread")

    # --------------------------------------------- image / video mode ---------------------------------------------
    frame.grid.SetGridCursor(1, 0)
    frame.show_zad()  # Row 001 has a PNG -> images mode
    pump(300)
    check(frame.proj_win.display_mode == MODE_IMAGES, "show_zad of an image shows the images panel")
    check(frame.proj_win.images_panel.IsShown() and not frame.proj_win.video_panel.IsShown(),
          "images panel exclusively shown")

    # ----------------------------------------------- countdown row ------------------------------------------------
    frame.grid.SetGridCursor(0, 0)  # The countdown row inserted at the top.
    check(frame.row_type(0) == 'countdown', "row 0 is the countdown row")
    frame.play_async()  # Launches the countdown (default note "30m").
    pump(300)
    check(frame.proj_win.display_mode == MODE_COUNTDOWN, "countdown row shows the countdown panel")
    check(frame.proj_win.countdown_panel.running, "countdown is running")
    cd_gen = frame.proj_win.countdown_panel.generation

    # A video/image switch must cancel the countdown, not leave it ticking.
    frame.grid.SetGridCursor(2, 0)
    frame.play_async()
    pump(300)
    check(not frame.proj_win.countdown_panel.running, "switching away cancels the countdown")
    check(frame.proj_win.countdown_panel.generation > cd_gen, "cancellation invalidated countdown ticks")
    check(frame.proj_win.display_mode == MODE_IMAGES,
          "audio track leaves projection on images (no video file for this row)")

    # --------------------------------------- destroy / recreate projector ----------------------------------------
    frame.destroy_proj_win()
    pump(300)
    check(frame.proj_win is None, "projector window destroyed")
    # A countdown left no timer behind; pump to ensure no late callback raises.
    pump(400)

    frame.ensure_proj_win()
    pump(300)
    check(frame.proj_win is not None and frame.proj_win.alive, "projector window rebuilt")
    check(frame.proj_win.display_mode in (MODE_IMAGES, MODE_VIDEO),
          "rebuilt window restores a coherent display mode")

    # A countdown on the rebuilt window works normally.
    frame.grid.SetGridCursor(0, 0)
    frame.play_async()
    pump(250)
    check(frame.proj_win.countdown_panel.running, "countdown works on rebuilt window")
    frame.proj_win.switch_to_images()
    check(not frame.proj_win.countdown_panel.running, "countdown cancelled via panel switch")

    # ------------------------------------------- background music player ------------------------------------------
    for _ in range(15):
        frame.background_play(e=None, from_grid=False)
        pump(40)
    check(frame.bg_player.worker.join_idle(10.0), "BG worker drained")
    pump(400)
    check(len(worker_thread_named('BG-music-worker')) == 1,
          "exactly one BG worker thread after rapid switches")
    check(frame.bg_player.player.get_state() == vlc.State.Playing, "BG track playing")
    check(frame.bg_player.player.audio_get_volume() == frame.bg_player.volume,
          "BG fade-in completes at the configured volume")

    # --------------------------------------------------- teardown --------------------------------------------------
    frame.on_close()
    pump(200)
    check(len(worker_thread_named('main-player-worker')) == 0, "main worker stopped on close")
    check(len(worker_thread_named('BG-music-worker')) == 0, "BG worker stopped on close")

    print("\nE2E result: %s" % ("ALL OK" if not failures else "%d FAILURE(S)" % len(failures)))
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main())
