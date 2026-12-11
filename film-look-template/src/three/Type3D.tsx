import React, {useEffect, useMemo} from 'react';
import * as THREE from 'three';
import {useVideoConfig} from 'remotion';
import {FontLoader} from 'three/examples/jsm/loaders/FontLoader.js';
import {TextGeometry} from 'three/examples/jsm/geometries/TextGeometry.js';
import fontJson from '../../public/fonts/inter-900.typeface.json';
import {CamCfg, makeCamera} from './camPath';

// Extruded 3D type (real thickness, per-letter control). The bundled font has CAPITAL LETTERS A-Z and space only (Inter Black, SIL OFL).
// To use another font: convert a TTF to typeface.json (facetype.js), drop it in public/fonts, change the import above.
const font = new FontLoader().parse(fontJson as never);
const G = (fontJson as unknown as {glyphs: Record<string, {ha: number}>; resolution: number});
const UP = new THREE.Vector3(0, 1, 0);

// Stable default colours at module scope. If these were created per render, useMemo would rebuild
// (and the cleanup effect would dispose) the materials on every frame — geometry/material churn that
// accumulates across format switches.
const DEFAULT_COLOR = new THREE.Color(1, 1, 1);
const DEFAULT_SIDE = new THREE.Color(0.55, 0.55, 0.58);

// Reusable scratch objects. Everything computed from them is copied into plain arrays in the JSX
// below, so no React element retains a scratch reference. This removes the per-frame Vector3/Quaternion
// allocations of the old implementation (which grew the heap on every seek/format switch).
const scratch = {
  pos: new THREE.Vector3(),
  look: new THREE.Vector3(),
  fwd: new THREE.Vector3(),
  q: new THREE.Quaternion(),
  m4: new THREE.Matrix4(),
  letterPos: new THREE.Vector3(),
};

type Letter = {geo: THREE.BufferGeometry; x: number; w: number};
const layout = (word: string): {letters: Letter[]; width: number} => {
  let x = 0; const letters: Letter[] = [];
  for (const ch of word.toUpperCase()) {
    const g = G.glyphs[ch]; if (!g) continue;                       // unknown character: skipped
    const adv = g.ha / G.resolution;
    letters.push({geo: new TextGeometry(ch, {font, size: 1, depth: 0.06, curveSegments: 5, bevelEnabled: false}), x, w: adv});
    x += adv - 0.01;                                                // tracking -0.01 em
  }
  return {letters, width: x + 0.01};
};

// No word may occupy more than this fraction of the frame width: the hard guarantee that type never
// crosses the frame edge in any of the four aspect ratios (fly-in overshoot included).
const SAFE_WIDTH_FRAC = 0.92;

// Camera-anchored layout helper: a point d units in front of the camera at time t (so a word can fly toward / past the lens).
// The aspect ratio comes from the LIVE video config, so the same layout code is correct in 16:9, 9:16, 4:5 and 1:1.
const useCam = (cam: CamCfg, t: number) => {
  const at = useMemo(() => makeCamera(cam), [cam]);
  const {width, height} = useVideoConfig();
  const aspect = width / height;
  const p = at(t);
  scratch.pos.set(p.pos[0], p.pos[1], p.pos[2]);
  scratch.look.set(p.look[0], p.look[1], p.look[2]);
  scratch.q.setFromRotationMatrix(scratch.m4.lookAt(scratch.pos, scratch.look, UP));
  scratch.fwd.copy(scratch.look).sub(scratch.pos).normalize();
  const visH = (d: number) => 2 * d * Math.tan((p.fov * Math.PI) / 360);
  return {aspect, visH, fov: p.fov};
};

// A word in front of the CAMERA. dist(i) = distance of letter i from the lens (animate it for fly-ins / fly-throughs).
// frac = width of the word as a fraction of the FRAME WIDTH when it is refDist away (width-relative, so the word keeps
// the same on-screen width fraction in every aspect ratio and can never be clipped or stretched). yOff/xOff are
// fractions of the view height/width at the letter's own distance.
export const Word3D: React.FC<{word: string; cam: CamCfg; t: number; color?: THREE.Color; side?: THREE.Color; dist: (i: number) => number; frac?: number; refDist?: number; yOff?: number; xOff?: number; opacity?: number; visible?: boolean}> =
  ({word, cam, t, color = DEFAULT_COLOR, side = DEFAULT_SIDE, dist, frac = 0.5, refDist = 6, yOff = 0, xOff = 0, opacity = 1, visible = true}) => {
    const lay = useMemo(() => layout(word), [word]);
    const mats = useMemo(() => [color, side].map((c) => new THREE.MeshBasicMaterial({color: c, toneMapped: false, transparent: true})), [color, side]);
    useEffect(() => () => { lay.letters.forEach((l) => l.geo.dispose()); mats.forEach((m) => m.dispose()); }, [lay, mats]);
    mats.forEach((m) => { m.opacity = opacity; });
    const c = useCam(cam, t);
    const safeFrac = Math.min(frac, SAFE_WIDTH_FRAC);
    const s = (safeFrac * c.visH(refDist) * c.aspect) / lay.width;   // world scale so the word is `safeFrac` of the frame width at refDist
    const cx = lay.width / 2;
    return (
      <group visible={visible}>
        {lay.letters.map((l, i) => {
          const d = dist(i);
          scratch.letterPos.copy(scratch.pos).addScaledVector(scratch.fwd, d);
          const anchor = scratch.letterPos.toArray();
          const quat = scratch.q.toArray();
          const inner: [number, number, number] = [(l.x + l.w / 2 - cx) * s + xOff * c.visH(d) * c.aspect, yOff * c.visH(d), 0];
          const meshPos: [number, number, number] = [-(l.w / 2) * s, -0.365 * s, 0];
          return (
            <group key={i} position={anchor} quaternion={quat}>
              <group position={inner}>
                <mesh geometry={l.geo} material={mats} position={meshPos} scale={s} />
              </group>
            </group>
          );
        })}
      </group>
    );
  };
