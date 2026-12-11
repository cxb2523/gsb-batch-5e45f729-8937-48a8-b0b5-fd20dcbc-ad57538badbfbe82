# This video project (Remotion + three.js)
Rules for every session in this folder. Part of the code-animations skill (film-look-template/).
- One timeline, four aspect ratios. `src/formats.ts` defines `16x9` (1920x1080, comp id `Film`), `9x16`, `4x5`, `1x1` (comp ids `Film-<aspect>`), all registered in `src/Root.tsx` with the same fps/frame count. A frame number means the same moment in every format.
- Composition id is `Film` (the 16:9 primary). Camera keys live in `src/camera.json` (one smooth path, no cuts unless the example has cuts).
- Frame-driven only: time comes from `useT()` (`src/three/time.ts`; = frame + motion-blur sub-frame) for anything that moves in 3D, `useCurrentFrame()` elsewhere. No `Math.random`, `Date`, `useFrame` clocks, `THREE.Clock`. Use `hash01` for jitter.
- Multi-format layout rules: the camera keeps a constant vertical fov; `CameraRig` sets `camera.aspect` from the live `useVideoConfig()` on every seek. Type is positioned by FRAME WIDTH fraction (`Word3D` `frac`, clamped to a 0.92 safe width) so it never clips or stretches in any aspect. Other 3D content scales uniformly to fit (see `Scene.tsx` `useGrid`/`referenceFrustum`) - never scale x/y differently, that distorts. Never hardcode 16/9.
- Determinism: grain in `gradeShader.ts` is keyed on frame number + uv, so it cannot drift with aspect or render count. Keep all post params (DOF/bloom in `src/post.json`) a function of frame only.
- Real thickness on 3D objects. Textures are pre-baked PNG/JPG (min 768 px). No `CanvasTexture` (renders black headless).
- One persistent `ThreeCanvas`; never remount it per scene. `dpr={1}`, `--gl=angle`.
- The film look is built in: `World` (GL warm-up, one canvas), `Post` (depth of field + bloom + grade, keys in `src/post.json`), `Word3D` (extruded type, capitals only), motion blur via `render-final.mjs --samples 5`. Do not rip these out to "simplify".
- Resource hygiene: dispose geometry/material on unmount (`Word3D` already does); keep default colours/materials at module scope, not per render. The post composer resizes its render targets in place, so format switches must not allocate a new chain.
- QA gates (run both, they must pass): `node scripts/verify-all.mjs` (byte-identical frames on re-render/cold-seek/reverse, cross-format isolation, flat browser memory across format cycles, per-format frame-time and cycle-time checks) and `node scripts/check-heap.mjs` (persistent-page geometry/material counts stay flat across sweeps, GL tree released on unmount).
- Motion blur averages sub-frame passes in Node (`scripts/motion-blur.mjs` + `scripts/png-codec.mjs`) because the bundled ffmpeg has no mix/blend filters; `render-final.mjs --format <aspect> --samples N` drives it. The PNG codec is cross-validated against the browser's native decoder.
- Never overwrite a render: use `-v1`, `-v2`. Re-render only changed frame ranges.
- Check visuals only through contact sheets 1024 px wide or less (`ref-tools/sheet.py` of the code-animations skill). Never view raw frames in bulk.
- Log every asset source in `SOURCES.md`. Only assets you have the right to use.

