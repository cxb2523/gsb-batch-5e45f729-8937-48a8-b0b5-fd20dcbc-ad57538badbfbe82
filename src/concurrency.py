# -*- coding: utf-8 -*-
"""
Serialization and cancellation primitives for the playback subsystem.

The application has two VLC players (the main soundtrack player and the
background-music player).  Historically every user action (play, stop, fade,
track switch, pause) spawned its own ``threading.Thread``.  Fast repeated
keyboard presses therefore produced an ever growing number of threads that
concurrently drove the *same* VLC player: an interrupted fade-out kept
lowering the volume after a new playback started, stale callbacks updated
widgets of windows that had already been destroyed, etc.

The primitives below solve two problems:

* :class:`PlaybackWorker` -- exactly ONE long-lived background thread per
  player.  All blocking playback work is serialized on it, so the number of
  threads no longer depends on how many times the operator presses a key.
* :class:`GenerationToken` -- monotonically increasing "operation epoch".
  Each submitted task captures the current generation.  When a newer
  operation starts the generation is bumped and every still queued/running
  older task aborts at the next :meth:`check` / :meth:`interruptible_sleep`
  boundary instead of touching shared state that no longer belongs to it.

The module deliberately depends neither on wx nor on vlc so that its
behaviour can be unit-tested headless.
"""

import queue
import threading


class TaskSuperseded(Exception):
    """Raised inside a worker task when a newer operation bumped the generation."""


class GenerationToken(object):
    """A monotonically increasing epoch counter.

    Every logical operation (a playback, a fade, a track switch...) is
    performed against the generation that was current when the operation was
    requested.  A new user action bumps the generation, which invalidates all
    previously submitted operations.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._generation = 0
        self._waiters = []

    def bump(self):
        """Invalidate every previous operation and return the new generation."""
        with self._lock:
            self._generation += 1
            return self._generation

    @property
    def generation(self):
        with self._lock:
            return self._generation

    def check(self, expected):
        """Raise :class:`TaskSuperseded` if ``expected`` is no longer current."""
        if self._generation != expected:
            raise TaskSuperseded()

    def interruptible_sleep(self, seconds, expected):
        """Sleep that wakes up immediately as soon as the generation changes.

        Fade loops use it instead of :func:`time.sleep`, so an interrupted
        fade stops within a single tick instead of sleeping through the
        whole remaining fade.  The generation is checked both on entry (in
        case it was already stale before the sleep registered) and on exit
        (in case a bump landed during the wait).
        """
        self.check(expected)
        with self._lock:
            event = threading.Event()
            self._waiters.append(event)
        try:
            event.wait(seconds)
            self.check(expected)
        finally:
            with self._lock:
                try:
                    self._waiters.remove(event)
                except ValueError:
                    pass

    def bump_and_notify(self):
        new_generation = self.bump()
        with self._lock:
            for waiter in self._waiters:
                waiter.set()
        return new_generation


class PlaybackWorker(object):
    """A single daemon thread executing serialized, generation-aware tasks.

    Each task is called as ``task(generation)`` and is expected to consult
    the shared :class:`GenerationToken` (``worker.token``) at every
    cancellation point.  A newer ``submit()`` bumps the generation, which
    makes queued tasks skip work and running tasks abort at their next
    checkpoint -- so the thread count stays constant no matter how many
    times the operator fires shortcuts.
    """

    _SHUTDOWN = object()

    def __init__(self, name):
        self.name = name
        self.token = GenerationToken()
        self._queue = queue.Queue()
        self._thread = None
        self._lock = threading.Lock()

    # -------------------------------------------------- lifecycle --------------------------------------------------

    def start(self):
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(target=self._run, name=self.name)
            self._thread.daemon = True
            self._thread.start()

    def shutdown(self, timeout=2.0):
        """Stop the worker.  Pending tasks are discarded; never raises."""
        with self._lock:
            thread = self._thread
        if thread is None or not thread.is_alive():
            return
        # Drain pending work so a stale task cannot run during shutdown.
        self.bump()
        self._queue.put(self._SHUTDOWN)
        thread.join(timeout)

    def _run(self):
        while True:
            item = self._queue.get()
            if item is self._SHUTDOWN:
                return
            task, generation = item
            try:
                task(generation)
            except TaskSuperseded:
                # A newer operator request invalidated this task: normal path.
                pass
            except Exception:
                # A misbehaving task must never kill the single worker thread,
                # otherwise every later action would silently stop working.
                import traceback
                traceback.print_exc()

    # -------------------------------------------------- submission -------------------------------------------------

    def submit(self, task, bump=True):
        """Enqueue ``task(generation)``.  Bumps the generation by default."""
        generation = self.token.bump_and_notify() if bump else self.token.generation
        self.start()
        self._queue.put((task, generation))
        return generation

    def bump(self):
        """Invalidate running/queued tasks without enqueuing anything."""
        return self.token.bump_and_notify()

    @property
    def generation(self):
        return self.token.generation

    # ---------------------------------------------------- tests ----------------------------------------------------

    def join_idle(self, timeout=5.0):
        """Block until all queued tasks have been processed (test helper)."""
        deadline_event = threading.Event()

        def marker(_generation):
            deadline_event.set()

        self._queue.put((marker, self.token.generation))
        deadline_event.wait(timeout)
        return deadline_event.is_set()
