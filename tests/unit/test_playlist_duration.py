"""Regression tests for playlist duration probing ownership and lifecycle.

These tests never need ffprobe/ffmpeg or a display: race semantics are driven through
a controllable prober double, while the real ``_DurationProber`` thread is exercised
with a scripted ``subprocess.Popen`` double (including prompt shutdown cancellation).
"""

from __future__ import annotations

import os
import threading
import time

import pytest

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtWidgets import QApplication  # noqa: E402

from samovar_lite import playlist as pl  # noqa: E402
from samovar_lite.playlist import (  # noqa: E402
    DURATION_ROLE,
    ENTRY_ROLE,
    PATH_ROLE,
    PlaylistPanel,
    _DurationOutcome,
)


@pytest.fixture(scope="module")
def qapp():
    app = QApplication.instance() or QApplication([])
    yield app


@pytest.fixture
def panels():
    created: list[PlaylistPanel] = []
    yield created
    for panel in created:
        try:
            panel.shutdown()
        except Exception:
            pass


def pump(ms: float) -> None:
    """Pump Qt events while letting background Python threads run (unlike QTest.qWait
    on some Windows/CI setups, whose waiting can hold the GIL and starve the worker)."""
    deadline = time.monotonic() + ms / 1000.0
    while time.monotonic() < deadline:
        QApplication.processEvents()
        time.sleep(0.005)


def wait_until(predicate, timeout: float = 10.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        QApplication.processEvents()
        time.sleep(0.01)
    QApplication.processEvents()
    return bool(predicate())


def header_total(panel: PlaylistPanel) -> float:
    return sum(panel.view.item(i).data(DURATION_ROLE) or 0 for i in range(panel.count()))


def row_map(panel: PlaylistPanel) -> list[tuple[str, int | None, int | None]]:
    return [
        (
            panel.view.item(i).data(PATH_ROLE),
            panel.view.item(i).data(ENTRY_ROLE),
            panel.view.item(i).data(DURATION_ROLE),
        )
        for i in range(panel.count())
    ]


class FakeProber:
    """Controllable double implementing the new prober seam."""

    def __init__(self, on_result, is_live=None):
        self.on_result = on_result
        self.is_live = is_live
        self.ffprobe = "fake-ffprobe"
        self.requests: list[tuple[int, str]] = []
        self.drain_calls = 0
        self.stop_calls = 0
        self.started = False

    def start(self) -> None:
        self.started = True

    def request(self, entry_id: int, path: str) -> None:
        self.requests.append((entry_id, path))

    def drain(self) -> None:
        self.drain_calls += 1

    def stop(self, timeout: float | None = None) -> None:
        self.stop_calls += 1

    def is_alive(self) -> bool:
        return False

    def resolve(self, entry_id: int | None, path: str, duration: float | None) -> None:
        self.on_result(_DurationOutcome(entry_id, path, duration))


def make_fake_panel(qapp, panels, monkeypatch):
    # The real prober is constructed but never started (no ffprobe on PATH).
    monkeypatch.setattr(pl.shutil, "which", lambda name: None)
    panel = PlaylistPanel()
    panel.resize(320, 420)
    panels.append(panel)
    fake = FakeProber(panel._durationResolved.emit, panel._entry_tokens.alive)
    panel._prober = fake
    return panel, fake


def token_for(fake: FakeProber, path: str) -> int:
    matches = [entry_id for entry_id, queued_path in fake.requests if queued_path == path]
    assert matches, "no probe request for %r" % path
    return matches[-1]


# --------------------------------------------------------------------------- A1 / A3
def test_remove_then_readd_same_file_uses_new_entry_token(qapp, panels, monkeypatch, tmp_path):
    panel, fake = make_fake_panel(qapp, panels, monkeypatch)
    path = str(tmp_path / "same.mp4")

    panel.set_items([path])
    first_token = token_for(fake, path)
    fake.resolve(first_token, path, 100.0)
    assert panel.view.item(0).data(DURATION_ROLE) == 100.0
    assert header_total(panel) == pytest.approx(100.0)

    panel.view.item(0).setSelected(True)
    panel.remove_selected()
    assert panel.count() == 0
    assert not panel._entry_tokens.alive(first_token)

    panel.add([path])
    new_item = panel.view.item(0)
    new_token = new_item.data(ENTRY_ROLE)
    assert new_token != first_token
    assert token_for(fake, path) == new_token

    # A late result carrying the OLD ticket must not leak onto the new entry.
    fake.resolve(first_token, path, 999.0)
    qapp.processEvents()
    assert new_item.data(DURATION_ROLE) is None
    assert header_total(panel) == 0

    # The new entry's own tagged result lands and the header converges.
    fake.resolve(new_token, path, 100.0)
    qapp.processEvents()
    assert new_item.data(DURATION_ROLE) == 100.0
    assert header_total(panel) == pytest.approx(100.0)
    panel.grab()  # exercises the delegate + header painting with a duration


# --------------------------------------------------------------------------- A2 / A3
def test_clear_and_reload_same_batch_uses_fresh_generation(qapp, panels, monkeypatch, tmp_path):
    paths = [str(tmp_path / "f%02d.mp4") % i for i in range(24)]
    durations = {path: float(10 + i) for i, path in enumerate(paths)}
    panel, fake = make_fake_panel(qapp, panels, monkeypatch)

    panel.set_items(paths)
    old_requests = list(fake.requests)
    assert [entry_id for entry_id, _ in old_requests] == [
        panel.view.item(i).data(ENTRY_ROLE) for i in range(panel.count())
    ]
    for entry_id, path in old_requests:
        fake.resolve(entry_id, path, durations[path])
    assert header_total(panel) == pytest.approx(sum(durations.values()))

    panel.clear()
    assert fake.drain_calls >= 1
    assert all(not panel._entry_tokens.alive(entry_id) for entry_id, _ in old_requests)

    panel.set_items(paths)
    new_requests = fake.requests[len(old_requests) :]
    new_tokens = {entry_id for entry_id, _ in new_requests}
    assert len(new_requests) == len(paths)
    assert new_tokens.isdisjoint({entry_id for entry_id, _ in old_requests})
    assert fake.drain_calls >= 2

    # Stale results from the first generation (even with bogus values) are dropped.
    for entry_id, path in old_requests:
        fake.resolve(entry_id, path, 9999.0)
    qapp.processEvents()
    assert all(item.data(DURATION_ROLE) is None for item in [panel.view.item(i) for i in range(panel.count())])

    # The current generation converges to the correct per-path values.
    for entry_id, path in new_requests:
        fake.resolve(entry_id, path, durations[path])
    qapp.processEvents()
    assert [panel.view.item(i).data(DURATION_ROLE) for i in range(panel.count())] == [durations[path] for path in paths]
    assert header_total(panel) == pytest.approx(sum(durations.values()))


# --------------------------------------------------------------------------- sorting
def test_sort_preserves_entry_tokens_and_pending_results(qapp, panels, monkeypatch, tmp_path):
    names = ["zebra.mp4", "alpha.mp4", "mid.mp4"]
    paths = [str(tmp_path / name) for name in names]
    panel, fake = make_fake_panel(qapp, panels, monkeypatch)
    panel.set_items(paths)
    tokens = {path: token_for(fake, path) for path in paths}

    fake.resolve(tokens[paths[0]], paths[0], 10.0)  # zebra
    fake.resolve(tokens[paths[1]], paths[1], 20.0)  # alpha
    # mid stays pending until after sorting

    panel.set_current(1)  # alpha is the current entry before sorting
    assert panel.current_row() == 1

    panel.sort_by("name")
    ordered = row_map(panel)
    assert [row[0] for row in ordered] == sorted(paths, key=lambda p: os.path.basename(p).casefold())
    by_path = {path: (token, dur) for path, token, dur in ordered}
    for path in paths:
        assert by_path[path][0] == tokens[path]  # identity survived the rebuild
    assert by_path[paths[1]][1] == 20.0  # alpha duration carried over
    assert by_path[paths[0]][1] == 10.0  # zebra duration carried over
    assert by_path[paths[2]][1] is None  # mid still waiting

    assert panel.current_item is panel.view.item(0)  # alpha now first and still current
    assert panel.current_row() == 0

    # A late tagged result for the reordered pending entry still reaches its row.
    fake.resolve(tokens[paths[2]], paths[2], 30.0)
    qapp.processEvents()
    mid_row = next(i for i in range(panel.count()) if panel.path(i) == paths[2])
    assert panel.view.item(mid_row).data(DURATION_ROLE) == 30.0
    assert header_total(panel) == pytest.approx(60.0)

    panel.sort_by("duration")
    assert [panel.view.item(i).data(DURATION_ROLE) for i in range(panel.count())] == [10.0, 20.0, 30.0]


def test_remove_duplicates_prunes_second_token(qapp, panels, monkeypatch, tmp_path):
    panel, fake = make_fake_panel(qapp, panels, monkeypatch)
    path = str(tmp_path / "dup.mp4")
    panel.add([path, path])
    tokens = [entry_id for entry_id, queued in fake.requests if queued == path]
    assert len(tokens) == 2
    first, second = tokens

    panel._remove_duplicates()
    assert panel.count() == 1
    assert panel.view.item(0).data(ENTRY_ROLE) == first
    assert panel._entry_tokens.alive(first)
    assert not panel._entry_tokens.alive(second)

    # The removed duplicate's late result is dropped and does not corrupt the survivor.
    fake.resolve(second, path, 777.0)
    qapp.processEvents()
    assert panel.view.item(0).data(DURATION_ROLE) is None
    fake.resolve(first, path, 42.0)
    qapp.processEvents()
    assert panel.view.item(0).data(DURATION_ROLE) == 42.0


# ------------------------------------------------------------- real worker thread
class _ScriptedPopen:
    """Popen double returning scripted ffprobe output."""

    durations: dict[str, float] = {}
    failures: set[str] = set()

    def __init__(self, cmd, **kwargs):
        self.path = cmd[-1]
        self.returncode = 0

    def poll(self):
        return self.returncode

    def kill(self):
        self.returncode = -9

    def communicate(self, timeout=None):
        if self.path in self.failures or self.path not in self.durations:
            self.returncode = 1
            return ("", "ffprobe: error")
        self.returncode = 0
        return ("%s\n" % self.durations[self.path], "")


def _patch_ffprobe_backend(monkeypatch, durations, failures=(), popen_cls=_ScriptedPopen):
    monkeypatch.setattr(pl.shutil, "which", lambda name: "ffprobe" if name == "ffprobe" else None)
    popen_cls.durations = dict(durations)
    popen_cls.failures = set(failures)
    monkeypatch.setattr(pl.subprocess, "Popen", popen_cls)


def test_real_prober_thread_fills_entries_and_isolates_failures(qapp, panels, monkeypatch, tmp_path):
    good = [str(tmp_path / "g%03d.mp4") % i for i in range(30)]
    bad = [str(tmp_path / "bad%02d.mp4") % i for i in range(3)]
    durations = {path: float(100 + i) for i, path in enumerate(good)}
    _patch_ffprobe_backend(monkeypatch, durations, failures=bad)

    panel = PlaylistPanel()
    panels.append(panel)
    panel.set_items(good + bad)
    prober = panel._prober
    assert prober.is_alive()

    def converged():
        if panel.count() != len(good) + len(bad):
            return False
        for i, path in enumerate(good):
            if panel.view.item(i).data(DURATION_ROLE) != durations[path]:
                return False
        for j in range(len(bad)):
            if panel.view.item(len(good) + j).data(DURATION_ROLE) is not None:
                return False
        return True

    assert wait_until(converged, 15), row_map(panel)
    assert header_total(panel) == pytest.approx(sum(durations.values()))

    panel.shutdown()
    assert wait_until(lambda: not prober.is_alive(), 3)


class _BlockingPopen:
    """Popen double that stays running until kill() (simulates a hung ffprobe)."""

    release = threading.Event()

    def __init__(self, cmd, **kwargs):
        self.path = cmd[-1]
        self._killed = threading.Event()
        self.returncode = None

    def poll(self):
        return -9 if self._killed.is_set() else None

    def kill(self):
        self._killed.set()
        self.release.set()

    def communicate(self, timeout=None):
        self.release.wait(10)
        return ("", "")


def test_shutdown_kills_in_flight_probe_and_joins_thread(qapp, panels, monkeypatch, tmp_path):
    _BlockingPopen.release.clear()
    _patch_ffprobe_backend(monkeypatch, {}, popen_cls=_BlockingPopen)
    panel = PlaylistPanel()
    panels.append(panel)
    slow = str(tmp_path / "slow.mp4")
    panel.set_items([slow])
    prober = panel._prober

    assert wait_until(lambda: prober._proc is not None, 3)
    started = time.monotonic()
    panel.shutdown()  # must kill the blocked probe and join the worker promptly
    elapsed = time.monotonic() - started
    assert not prober.is_alive()
    assert elapsed < 3.0


def test_twenty_panel_cycles_do_not_accumulate_prober_threads(qapp, monkeypatch):
    class FastPopen(_ScriptedPopen):
        def communicate(self, timeout=None):
            self.returncode = 0
            return ("5.0\n", "")

    _patch_ffprobe_backend(monkeypatch, {}, popen_cls=FastPopen)
    baseline = threading.active_count()
    for cycle in range(20):
        panel = PlaylistPanel()
        paths = [r"D:\media\cycle%d\file%d.mp4" % (cycle, i) for i in range(6)]
        panel.set_items(paths)
        pump(60)  # let the instant probes drain and their queued results deliver
        panel.shutdown()
        assert not panel._prober.is_alive()
        panel.deleteLater()
    pump(200)

    leftovers = [t for t in threading.enumerate() if t.name == "samovar-duration-prober"]
    assert leftovers == []
    # No linear growth of the process thread count across cycles (generous slack for
    # pytest/plugin threads that may exist in the host process).
    assert threading.active_count() <= baseline + 6


def test_hundreds_of_files_converge_and_list_ops_stay_fast(qapp, panels, monkeypatch):
    count = 300
    paths = [r"D:\media\batch\f%03d.mp4" % i for i in range(count)]
    durations = {path: float(i + 1) for i, path in enumerate(paths)}
    _patch_ffprobe_backend(monkeypatch, durations)

    panel = PlaylistPanel()
    panels.append(panel)
    panel.set_items(paths)

    # Operations on the GUI thread must return quickly while probes run in background.
    for operation in (
        lambda: panel.sort_by("name"),
        lambda: panel.sort_by("duration"),
        lambda: panel.sort_by("reverse"),
        lambda: panel.view.scrollToItem(panel.view.item(150)),
        lambda: panel.grab(),
    ):
        started = time.monotonic()
        operation()
        assert time.monotonic() - started < 1.0

    def all_correct():
        if panel.count() != count:
            return False
        for i in range(count):
            item = panel.view.item(i)
            if item.data(DURATION_ROLE) != durations[item.data(PATH_ROLE)]:
                return False
        return True

    assert wait_until(all_correct, 25), "durations did not converge for all entries"
    assert header_total(panel) == pytest.approx(sum(durations.values()))
    panel.shutdown()
    assert wait_until(lambda: not panel._prober.is_alive(), 3)


def test_without_ffprobe_entries_stay_empty_and_no_worker_starts(qapp, panels, monkeypatch, tmp_path):
    monkeypatch.setattr(pl.shutil, "which", lambda name: None)
    panel = PlaylistPanel()
    panels.append(panel)
    assert panel._prober.ffprobe is None
    assert not panel._prober.is_alive()

    panel.set_items([str(tmp_path / "local.mp4"), "https://example.com/stream.mp4"])
    assert panel.count() == 2
    assert all(panel.view.item(i).data(DURATION_ROLE) is None for i in range(2))
    panel.shutdown()  # shutting down a never-started prober must be safe
