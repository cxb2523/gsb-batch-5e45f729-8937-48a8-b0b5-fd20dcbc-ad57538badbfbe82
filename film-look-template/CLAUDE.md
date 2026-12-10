# This video project (Remotion + three.js)
Rules for every session in this folder. Part of the code-animations skill (film-look-template/).
- Composition id is `Film`. Camera keys live in `src/camera.json` (one smooth path, no cuts unless the example has cuts).
- Frame-driven only: time comes from `useT()` (`src/three/time.ts`; = frame + motion-blur sub-frame) for anything that moves in 3D, `useCurrentFrame()` elsewhere. No `Math.random`, `Date`, `useFrame` clocks, `THREE.Clock`. Use `hash01` for jitter.
- Real thickness on 3D objects. Textures are pre-baked PNG/JPG (min 768 px). No `CanvasTexture` (renders black headless).
- One persistent `ThreeCanvas`; never remount it per scene. `dpr={1}`, `--gl=angle`.
- The film look is built in: `World` (GL warm-up, one canvas), `Post` (depth of field + bloom + grade, keys in `src/post.json`), `Word3D` (extruded type, capitals only), motion blur via `render-final.mjs --samples 5`. Do not rip these out to "simplify".
- Never overwrite a render: use `-v1`, `-v2`. Re-render only changed frame ranges.
- Check visuals only through contact sheets 1024 px wide or less (`ref-tools/sheet.py` of the code-animations skill). Never view raw frames in bulk.
- Log every asset source in `SOURCES.md`. Only assets you have the right to use.
