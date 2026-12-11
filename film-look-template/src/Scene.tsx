import {interpolate} from 'remotion';
import {EASE, prog, lerp} from './three/ease';
import {hash01} from './three/hash';
import {useT} from './three/time';
import {Word3D} from './three/Type3D';
import {useVideoConfig} from 'remotion';
import camera from './camera.json';

// One camera frustum used for layout. The fit must hold for every key where the wall is the subject,
// so it is derived from the TIGHTEST head-on key of the path itself (not just the start pose): the
// camera pushes closer over time, which would otherwise eat the margin and clip the outer rows.
// The final key is excluded on purpose: it is the fly-through close-up where edge content leaves the
// frame in every format (including 16:9) by design.
const FIT = 0.9; // max share of the visible width/height the whole grid may take -> a 10% margin every side
const SLAB_W = 1.2;
const SLAB_H = 0.8;

// Smallest visible world half-height at the look target across the wall-view keys, and the fov of
// that key. Pure function of camera.json, computed once per format: no per-frame cost.
const referenceFrustum = (cam: typeof camera) => {
  const keys = cam.keys.slice(0, -1);
  let visH = Infinity;
  for (const k of keys) {
    const d = Math.hypot(k.pos[0] - k.look[0], k.pos[1] - k.look[1], k.pos[2] - k.look[2]);
    visH = Math.min(visH, d * Math.tan((k.fov * Math.PI) / 360));
  }
  return visH;
};

// Deterministic per-aspect grid. Landscape stays 4x2 (the original design); portrait reflows into
// narrower, taller columns. Columns/rows depend only on width/height, so the same frame is identical
// on every render, seek order and format switch.
const gridFor = (aspect: number) => (aspect >= 1.4 ? {cols: 4, rows: 2} : aspect >= 0.95 ? {cols: 3, rows: 4} : {cols: 2, rows: 6});

const useGrid = () => {
  const {width, height} = useVideoConfig();
  const aspect = width / height;
  const {cols, rows} = gridFor(aspect);
  const colSpacing = 1.5;
  const rowSpacing = 1.1;
  // Visible world half-extents at the tightest wall-view key (vertical fov stays constant across formats).
  const visH = referenceFrustum(camera);
  const visW = visH * aspect;
  const gridW = (cols - 1) * colSpacing + SLAB_W;
  const gridH = (rows - 1) * rowSpacing + SLAB_H;
  // One UNIFORM scale for the whole wall: fit both axes inside the frame. Uniform means slabs never
  // get stretched, and the wall can neither leave the side edges (portrait) nor the top/bottom.
  const s = Math.min(FIT * ((2 * visW) / gridW), FIT * ((2 * visH) / gridH), 1);
  return {cols, rows, colSpacing, rowSpacing, scale: s};
};

// Demo scene: 12 slabs WITH THICKNESS fly in on a seeded stagger, then a 3D word flies in from depth.
// Replace with your own scene, keep the rules: time only from useT(), no Math.random, real thickness, pre-baked textures (no CanvasTexture).
export const Scene = () => {
  const t = useT();
  const grid = useGrid();
  return (
    <>
      <group scale={grid.scale}>
        {Array.from({length: 12}, (_, i) => {
          const start = 4 + i * 3;
          const p = interpolate(t, [start, start + 24], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: EASE.dec});
          const col = i % grid.cols;
          const row = Math.floor(i / grid.cols);
          const x = (col - (grid.cols - 1) / 2) * grid.colSpacing;
          const y = ((grid.rows - 1) / 2 - row) * grid.rowSpacing;
          const jitter = (hash01(i, 7) - 0.5) * 0.2; // seeded, never Math.random
          return (
            <mesh key={i} position={[x + jitter, y, (1 - p) * 6]} rotation={[0, (1 - p) * 1.2, 0]} scale={[p, p, p]}>
              <boxGeometry args={[SLAB_W, SLAB_H, 0.16]} />
              <meshStandardMaterial color={i % 3 === 0 ? '#e5484d' : '#d8d8e0'} roughness={0.35} metalness={0.2} />
            </mesh>
          );
        })}
      </group>
      <Word3D word="HELLO" cam={camera} t={t} frac={0.4} refDist={2.4}
        dist={(i) => lerp(14, 2.4, EASE.dec(prog(t, [60 + i * 2, 84 + i * 2])))} visible={t >= 60} />
    </>
  );
};
