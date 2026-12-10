import {interpolate} from 'remotion';
import {EASE, prog, lerp} from './three/ease';
import {hash01} from './three/hash';
import {useT} from './three/time';
import {Word3D} from './three/Type3D';
import camera from './camera.json';

// Demo scene: 12 slabs WITH THICKNESS fly in on a seeded stagger, then a 3D word flies in from depth.
// Replace with your own scene, keep the rules: time only from useT(), no Math.random, real thickness, pre-baked textures (no CanvasTexture).
export const Scene = () => {
  const t = useT();
  return (
    <>
      {Array.from({length: 12}, (_, i) => {
        const start = 4 + i * 3;
        const p = interpolate(t, [start, start + 24], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: EASE.dec});
        const x = ((i % 4) - 1.5) * 1.5;
        const y = (Math.floor(i / 4) - 1) * 1.1;
        const jitter = (hash01(i, 7) - 0.5) * 0.2; // seeded, never Math.random
        return (
          <mesh key={i} position={[x + jitter, y, (1 - p) * 6]} rotation={[0, (1 - p) * 1.2, 0]} scale={[p, p, p]}>
            <boxGeometry args={[1.2, 0.8, 0.16]} />
            <meshStandardMaterial color={i % 3 === 0 ? '#e5484d' : '#d8d8e0'} roughness={0.35} metalness={0.2} />
          </mesh>
        );
      })}
      <Word3D word="HELLO" cam={camera} t={t} frac={0.4} refDist={2.4}
        dist={(i) => lerp(14, 2.4, EASE.dec(prog(t, [60 + i * 2, 84 + i * 2])))} visible={t >= 60} />
    </>
  );
};
