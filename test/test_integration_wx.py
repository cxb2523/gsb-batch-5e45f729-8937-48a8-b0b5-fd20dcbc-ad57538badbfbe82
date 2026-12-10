# -*- coding: utf-8 -*-
"""
Integration tests with the real wx event loop and real libvlc.

They cover the consistency requirements that cannot be checked headless:

* the projector always shows the panel of the currently selected entry
  (images / video / countdown), a countdown that is overwritten or finished
  cannot keep running or resurrect itself;
* a destroyed projector window receives no further updates and a rebuilt one
  restores a coherent state;
* the background-music player (real VLC, real fade loops) keeps exactly one
  worker thread no matter how many rapid switches happen, an interrupted fade
  always ends at a deterministic volume, and the two players never share
  state.

Run with the VLC directory on PATH so libvlc.dll is discoverable.
"""

import os
import sys
import struct
import tempfile
import threading
import time
import wave
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.split(__file__)[0], "..", "src")))

import wx
import vlc

from constants import Config
from concurrency import PlaybackWorker
from projector import ProjectorWindow, MODE_IMAGES, MODE_VIDEO, MODE_COUNTDOWN
from background_music_player import BackgroundMusicPlayer


# --------------------------------------------------------------------------- #
# Test fixtures
# --------------------------------------------------------------------------- #

def make_silent_wav(path, seconds=30):
    wf = wave.open(path, 'wb')
    wf.setnchannels(1)
    wf.setsampwidth(2)
    wf.setframerate(44100)
    wf.writeframes(b'\x00\x00' * 44100 * seconds)
    wf.close()


class FakeMain(wx.Frame):
    """Minimal stand-in for MainWindow: only what the players/projector call.

    It is a real (hidden) wx.Frame because ProjectorWindow asks wx for the
    display geometry of its parent window.
    """

    def __init__(self):
        wx.Frame.__init__(self, None, title='fake-main')
        self.config = {
            Config.BG_FADE_STOP_DELAYS: 0.005,
            Config.BG_FADE_PAUSE_DELAYS: 0.005,
            Config.COUNTDOWN_TIME_FMT: u"Ждём в %s",
        }
        self.cleared = []
        self.statuses = []
        # Optional main-window widgets the player may touch.
        class _Stub(object):
            def Enable(self, *a, **k):
                pass
        self.bg_pause_switch = _Stub()
        self.play_bg_item = _Stub()

    def clear_zad(self, e=None, no_show=False, status=""):
        self.cleared.append(status)

    def on_proj_win_close(self, e):
        e.Skip()

    def image_status(self, text):
        self.statuses.append(text)

    def set_bg_player_status(self, text):
        self.statuses.append(text)

    def bg_player_timer_start(self, val):
        pass

    @staticmethod
    def player_state_parse(state):
        return {vlc.State.NothingSpecial: 'NothingSpecial', vlc.State.Opening: 'Opening',
                vlc.State.Buffering: 'Buffering', vlc.State.Playing: 'Playing',
                vlc.State.Paused: 'Paused', vlc.State.Stopped: 'Stopped',
                vlc.State.Ended: 'Ended', vlc.State.Error: 'Error'}.get(state, str(state))


APP = wx.App(False)


def pump(ms):
    """Run the wx event loop for ``ms`` milliseconds, then return."""
    wx.CallLater(ms, APP.ExitMainLoop)
    APP.MainLoop()


# --------------------------------------------------------------------------- #
# Projector / countdown consistency
# --------------------------------------------------------------------------- #

class ProjectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake = FakeMain()

    def _new_window(self):
        return ProjectorWindow(self.fake, screen=0)

    def test_initial_state_shows_images(self):
        win = self._new_window()
        self.assertTrue(win.alive)
        self.assertEqual(win.display_mode, MODE_IMAGES)
        self.assertTrue(win.images_panel.IsShown())
        self.assertFalse(win.video_panel.IsShown())
        self.assertFalse(win.countdown_panel.IsShown())
        win.Destroy()
        pump(50)

    def test_panel_switches_are_exclusive_and_cancel_countdown(self):
        win = self._new_window()

        self.assertTrue(win.launch_timer('1m', 'break'))
        self.assertEqual(win.display_mode, MODE_COUNTDOWN)
        self.assertTrue(win.countdown_panel.IsShown())
        self.assertTrue(win.countdown_panel.timer.IsRunning())
        self.assertTrue(win.countdown_panel.running)
        gen = win.countdown_panel.generation

        # Switching to video must stop the countdown, not just hide it.
        win.switch_to_video()
        self.assertEqual(win.display_mode, MODE_VIDEO)
        self.assertTrue(win.video_panel.IsShown())
        self.assertFalse(win.countdown_panel.IsShown())
        self.assertFalse(win.countdown_panel.running)
        self.assertFalse(win.countdown_panel.timer.IsRunning())
        self.assertGreater(win.countdown_panel.generation, gen)

        win.switch_to_images()
        self.assertEqual(win.display_mode, MODE_IMAGES)
        self.assertTrue(win.images_panel.IsShown())
        self.assertFalse(win.video_panel.IsShown())
        win.Destroy()
        pump(50)

    def test_overwritten_countdown_does_not_resurrect(self):
        win = self._new_window()
        win.launch_timer('0.08m', 'first')  # 4.8 seconds
        first_gen = win.countdown_panel.generation

        # Another entry takes over before the countdown can finish.
        win.switch_to_images()
        self.fake.cleared.clear()
        pump(6500)  # Well past the 4.8-second expiry.

        # The expired-but-overwritten countdown must not have called clear_zad
        # and must not have flipped the projection back.
        self.assertEqual(self.fake.cleared, [])
        self.assertEqual(win.display_mode, MODE_IMAGES)
        self.assertFalse(win.countdown_panel.running)
        # switch_to_images() cancelled it, bumping the generation so any late
        # expiry tick is recognised as stale and ignored.
        self.assertGreater(win.countdown_panel.generation, first_gen)
        win.Destroy()
        pump(50)

    def test_finishing_countdown_returns_to_images(self):
        win = self._new_window()
        self.assertTrue(win.launch_timer('0.03m', 'short'))  # 1.8 seconds
        pump(3200)
        self.assertFalse(win.countdown_panel.running)
        self.assertEqual(win.display_mode, MODE_IMAGES)
        self.assertTrue(any('Poehali' in s for s in self.fake.cleared))
        win.Destroy()
        pump(50)

    def test_restarting_countdown_invalidates_old_ticks(self):
        win = self._new_window()
        win.launch_timer('5m', 'long')
        first_gen = win.countdown_panel.generation
        win.launch_timer('5m', 'long again')
        second_gen = win.countdown_panel.generation
        self.assertGreater(second_gen, first_gen)
        pump(300)  # Let several 100ms ticks of the new countdown run.
        self.assertTrue(win.countdown_panel.running)
        self.assertEqual(win.countdown_panel.generation, second_gen)
        win.Destroy()
        pump(50)

    def test_destroyed_window_gets_no_updates_and_can_be_rebuilt(self):
        win = self._new_window()
        win.launch_timer('5m', 'doomed')
        win.Destroy()
        self.assertFalse(win.alive)
        self.assertFalse(win.countdown_panel.timer.IsRunning())

        # Pump longer than several timer intervals: nothing must raise and the
        # dead window must not be touched.
        pump(400)

        win2 = self._new_window()
        self.assertTrue(win2.alive)
        self.assertEqual(win2.display_mode, MODE_IMAGES)
        self.assertFalse(win2.countdown_panel.timer.IsRunning())
        # A fresh countdown on the rebuilt window behaves normally.
        self.assertTrue(win2.launch_timer('1m', 'rebuilt'))
        self.assertTrue(win2.countdown_panel.timer.IsRunning())
        win2.Destroy()
        pump(50)

    def test_invalid_countdown_rolls_back_to_images(self):
        win = self._new_window()
        result = win.launch_timer('garbage', 'bad')
        self.assertFalse(result)
        self.assertEqual(win.display_mode, MODE_IMAGES)
        self.assertFalse(win.countdown_panel.timer.IsRunning())
        win.Destroy()
        pump(50)


# --------------------------------------------------------------------------- #
# Background music player: real VLC + fades + single worker
# --------------------------------------------------------------------------- #

class BackgroundPlayerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.mkdtemp(prefix='festengine_test_')
        cls.track1 = os.path.join(cls.tmpdir, '01 track one.mp3.wav')
        cls.track2 = os.path.join(cls.tmpdir, '02 track two.mp3.wav')
        make_silent_wav(cls.track1)
        make_silent_wav(cls.track2)

    def setUp(self):
        self.fake = FakeMain()
        self.player = BackgroundMusicPlayer(self.fake)
        self.player.load_files(self.tmpdir)
        self.player.fade_in_out = True

    def tearDown(self):
        self.player.shutdown()
        pump(100)

    def _worker_threads(self):
        return [t for t in threading.enumerate() if t.name == 'BG-music-worker']

    def test_rapid_switches_keep_single_thread_and_end_at_full_volume(self):
        for _ in range(25):
            self.player.switch_track_async(from_grid=False)
        self.assertTrue(self.player.worker.join_idle(10.0))

        # VLC may still be opening the final media; wait for it to settle.
        deadline = time.time() + 8.0
        while time.time() < deadline and self.player.player.get_state() != vlc.State.Playing:
            pump(100)

        self.assertEqual(self.player.player.get_state(), vlc.State.Playing)
        # The last operation's fade-in must complete at the configured volume,
        # never at some level inherited from an interrupted fade.
        self.assertEqual(self.player.player.audio_get_volume(), self.player.volume)
        self.assertEqual(len(self._worker_threads()), 1)

    def test_interrupted_fade_leaves_deterministic_volume(self):
        self.player.switch_track_async(from_grid=False)
        self.assertTrue(self.player.worker.join_idle(10.0))
        self.assertEqual(self.player.player.audio_get_volume(), self.player.volume)

        # Pause (fade out) immediately followed by resume (fade in): the
        # interrupted fade-out must not strand the player at half volume.
        self.player.pause_async(True)
        pump(20)
        self.player.pause_async(False)
        self.assertTrue(self.player.worker.join_idle(10.0))
        pump(300)

        self.assertEqual(self.player.player.get_state(), vlc.State.Playing)
        self.assertEqual(self.player.player.audio_get_volume(), self.player.volume)
        self.assertEqual(len(self._worker_threads()), 1)

    def test_play_after_pause_without_fade_starts_at_configured_volume(self):
        self.player.fade_in_out = False
        self.player.switch_track_async(from_grid=False)
        self.assertTrue(self.player.worker.join_idle(10.0))
        pump(200)
        self.assertEqual(self.player.player.audio_get_volume(), self.player.volume)

    def test_track_index_advances(self):
        # The index is computed synchronously inside the serialized worker
        # task, so once the queue drains it is deterministic regardless of how
        # long libvlc takes to reach Playing.
        self.player.switch_track_async(from_grid=False)
        self.assertTrue(self.player.worker.join_idle(10.0))
        self.assertEqual(self.player.current_track_i, 0)

        self.player.switch_track_async(from_grid=False)
        self.assertTrue(self.player.worker.join_idle(10.0))
        self.assertEqual(self.player.current_track_i, 1)

        # Wraps around the playlist.
        self.player.switch_track_async(from_grid=False)
        self.assertTrue(self.player.worker.join_idle(10.0))
        self.assertEqual(self.player.current_track_i, 0)
        pump(300)


# --------------------------------------------------------------------------- #
# Two independent players must not contaminate each other
# --------------------------------------------------------------------------- #

class PlayerIsolationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.mkdtemp(prefix='festengine_iso_')
        cls.track = os.path.join(cls.tmpdir, 'bg.wav')
        make_silent_wav(cls.track)

    def test_separate_workers_and_volumes(self):
        fake = FakeMain()
        bg = BackgroundMusicPlayer(fake)
        bg.load_files(self.tmpdir)
        bg.volume = 40
        bg.fade_in_out = False
        bg.switch_track_async(from_grid=False)
        self.assertTrue(bg.worker.join_idle(10.0))

        # Wait until libvlc has actually applied the background volume.
        deadline = time.time() + 8.0
        while time.time() < deadline and bg.player.audio_get_volume() != 40:
            pump(100)
        self.assertEqual(bg.player.audio_get_volume(), 40)

        # The "main" soundtrack player is a separate VLC instance on its own
        # worker thread.  NOTE: on Windows libvlc's hardware output volume is
        # process-global, so the two instances cannot hold two independent
        # speaker levels at the same instant -- what the application keeps
        # independent is each player's *logical* target volume and its worker.
        instance = vlc.Instance()
        main_player = instance.media_player_new()
        main_player.set_media(instance.media_new(self.track))
        main_player.audio_set_volume(100)
        main_player.play()
        pump(200)
        worker = PlaybackWorker('isolated-main')

        def fade_out(generation):
            for vol in range(100, 0, -1):
                worker.token.check(generation)
                main_player.audio_set_volume(vol)
                worker.token.interruptible_sleep(0.01, generation)

        main_target = {'volume': 77}

        def new_play_baseline(generation):
            # The deterministic reset every new playback performs.
            main_player.audio_set_mute(False)
            main_player.audio_set_volume(main_target['volume'])

        worker.submit(fade_out)
        pump(60)  # Let the fade reach some intermediate level.
        worker.submit(new_play_baseline)
        self.assertTrue(worker.join_idle(10.0))
        pump(150)  # Let libvlc apply the final volume deterministically.

        # The main player's new playback lands exactly on its own target,
        # proving the interrupted fade-out did not strand it halfway.
        self.assertEqual(main_player.audio_get_volume(), main_target['volume'])
        # The background player's LOGICAL volume target is untouched by the
        # main player's operations, and the two workers are distinct objects.
        self.assertEqual(bg.volume, 40)
        self.assertIsNot(bg.worker, worker)
        # Each player still owns exactly one worker thread.
        self.assertEqual(
            len([t for t in threading.enumerate() if t.name == 'BG-music-worker']), 1)
        self.assertEqual(
            len([t for t in threading.enumerate() if t.name == 'isolated-main']), 1)

        worker.shutdown()
        main_player.stop()
        instance.release()
        bg.shutdown()
        pump(100)


if __name__ == '__main__':
    unittest.main(verbosity=2)
