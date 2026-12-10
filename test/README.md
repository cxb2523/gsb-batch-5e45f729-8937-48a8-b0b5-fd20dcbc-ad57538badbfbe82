# Lifecycle tests

These tests verify the stream stop/teardown behavior across the three buffer
writing strategies (manual, timer and worker) and the three ending paths
(active stop, natural end of data and temporary data exhaustion).

The library targets the browser (`AudioWorkletNode`, `Worker`, `window`), so a
real browser is not required here: `shims.mjs` provides minimal stand-ins and
`lifecycle.test.mjs` drives the real compiled strategy and node state machine.
The AudioWorkletProcessor's stop acknowledgement is emulated by posting the
same `stop` message the real processor would send.

## What is asserted

- After a stop request, no further audio frames are written and the fill timer
  is released immediately.
- Repeated/concurrent `stop()` calls share one promise that resolves once, and
  `StopEvent` fires at most once.
- Temporary underrun never ends the stream and playback resumes when data
  returns.
- Timers and workers are fully released; repeated create/stop rounds leave zero
  lingering resources and do not increase teardown latency.
- The worker-side `BufferFillWorker` clears its timer on stop and reports end of
  data exactly once.

## Running

```bash
npm test
```

This first runs `tsc` (the tests import the compiled output from `dist/`), then
launches the built-in Node test runner with `esm-loader.mjs`. The loader only
exists for these tests: it resolves the repository's extensionless relative
imports and the bundler-only `module` field of `@ain1084/audio-frame-buffer`,
neither of which Node resolves natively without a bundler.
