---
"crt-shader": patch
---

Keep each preview canvas on its newest request. A new render for a canvas now supersedes the pending one before it can be rejected, so a replaced request always ends with `AbortError` and never paints over a newer request, even when the newer call is itself aborted.

Release the GPU targets and source uploads taken but not yet retained when reconstruction or the 2D copy fails, so repeated failed renders no longer leak targets, textures or framebuffers. Successful renders, stage reuse, cache budgets and rendered pixels are unchanged.

Also make the repository's test harness portable on Windows: resolve bundled output paths by either separator, spawn the Changesets CLI through Node instead of its shell shim, and compare TypeScript diagnostics paths in one form. Add browser regression tests for latest-wins cancellation, settings-only texture reuse, mixed switch/close, and bounded linear work.
