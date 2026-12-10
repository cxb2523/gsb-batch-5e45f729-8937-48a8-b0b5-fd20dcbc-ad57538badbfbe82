# -*- coding: utf-8 -*-
"""Headless tests for the generation/serialization primitives in concurrency.py.

These do not need wx or vlc: they verify the two guarantees that the whole
fix relies on:

1. A single worker thread handles arbitrarily many rapid requests (the thread
   count never grows with the number of operations).
2. A newer operation cancels older ones -- both queued tasks and tasks already
   sleeping inside a fade-like loop -- so an interrupted fade can never keep
   mutating shared state after a new playback starts.
"""

import sys
import os
import threading
import time
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.split(__file__)[0], "..", "src")))

from concurrency import PlaybackWorker, GenerationToken, TaskSuperseded


class GenerationTokenTests(unittest.TestCase):
    def test_bump_invalidates_previous_generation(self):
        token = GenerationToken()
        first = token.bump()
        self.assertEqual(first, 1)
        token.check(first)  # Still current -> no raise
        second = token.bump()
        self.assertEqual(second, 2)
        with self.assertRaises(TaskSuperseded):
            token.check(first)
        token.check(second)  # Current one stays valid

    def test_interruptible_sleep_returns_early_on_bump(self):
        token = GenerationToken()
        generation = token.generation
        token.bump()
        start = time.time()
        with self.assertRaises(TaskSuperseded):
            token.interruptible_sleep(5.0, generation)
        self.assertLess(time.time() - start, 1.0, "Sleep was not interrupted promptly")

    def test_interruptible_sleep_waits_full_duration_when_undisturbed(self):
        token = GenerationToken()
        generation = token.generation
        start = time.time()
        token.interruptible_sleep(0.05, generation)
        self.assertGreaterEqual(time.time() - start, 0.04)

    def test_concurrent_bumps_only_notify_waiters_once_each(self):
        token = GenerationToken()
        events_fired = []

        def waiter():
            gen = token.generation
            try:
                token.interruptible_sleep(2.0, gen)
            except TaskSuperseded:
                events_fired.append(True)

        threads = [threading.Thread(target=waiter) for _ in range(5)]
        for t in threads:
            t.start()
        time.sleep(0.05)
        token.bump_and_notify()
        for t in threads:
            t.join(1.0)
        self.assertEqual(len(events_fired), 5)


class PlaybackWorkerTests(unittest.TestCase):
    def setUp(self):
        self.worker = PlaybackWorker('test-worker')

    def tearDown(self):
        self.worker.shutdown()

    def test_single_thread_serves_many_rapid_requests(self):
        seen_threads = set()
        lock = threading.Lock()

        def task(generation):
            with lock:
                seen_threads.add(threading.get_ident())

        for _ in range(200):
            self.worker.submit(task)
        self.assertTrue(self.worker.join_idle(5.0))
        self.assertEqual(len(seen_threads), 1, "All requests must run on the single worker thread")

    def test_queued_task_runs_latest_generation_only(self):
        results = []

        def slow_task(generation):
            try:
                self.worker.token.interruptible_sleep(0.05, generation)
                results.append(generation)
            except TaskSuperseded:
                results.append(('cancelled', generation))

        first = self.worker.submit(slow_task)
        # Immediately supersede it several times before the worker wakes.
        second = self.worker.submit(slow_task)
        third = self.worker.submit(slow_task)
        self.assertTrue(self.worker.join_idle(5.0))
        # The first two generations must have been cancelled, only the last ran.
        self.assertIn(('cancelled', first), results)
        self.assertIn(('cancelled', second), results)
        self.assertIn(third, results)
        self.assertNotIn(first, [r for r in results if not isinstance(r, tuple)])

    def test_long_running_task_aborts_at_checkpoint(self):
        progress = {'loops': 0, 'finished': False}

        def fader(generation):
            for _ in range(100):
                self.worker.token.check(generation)
                progress['loops'] += 1
                self.worker.token.interruptible_sleep(0.02, generation)
            progress['finished'] = True

        gen = self.worker.submit(fader)
        time.sleep(0.1)  # Let it run a few loops.
        self.worker.bump()
        self.assertTrue(self.worker.join_idle(5.0))
        self.assertFalse(progress['finished'], "The superseded task must not run to completion")
        self.assertGreater(progress['loops'], 0)
        self.assertLess(progress['loops'], 100)

    def test_exception_in_task_does_not_kill_worker(self):
        def boom(generation):
            raise RuntimeError("boom")

        def ok(generation):
            ok.ran = True
        ok.ran = False

        self.worker.submit(boom)
        self.worker.submit(ok)
        self.assertTrue(self.worker.join_idle(5.0))
        self.assertTrue(ok.ran, "Worker must survive a raising task")

    def test_shutdown_drains_and_stops(self):
        counter = {'n': 0}

        def task(generation):
            counter['n'] += 1

        for _ in range(10):
            self.worker.submit(task)
        self.worker.shutdown(timeout=5.0)
        self.assertFalse(self.worker._thread.is_alive())
        self.assertEqual(counter['n'], 10)

    def test_generation_monotonic_under_rapid_submits(self):
        generations = []

        def task(generation):
            generations.append(generation)

        for _ in range(50):
            self.worker.submit(task)
        self.assertTrue(self.worker.join_idle(5.0))
        self.assertEqual(generations, sorted(generations))
        self.assertEqual(len(set(generations)), 50)


if __name__ == '__main__':
    unittest.main(verbosity=2)
