import React, {useEffect, useMemo} from 'react';
import * as THREE from 'three';
import {FontLoader} from 'three/examples/jsm/loaders/FontLoader.js';
import {TextGeometry} from 'three/examples/jsm/geometries/TextGeometry.js';
import fontJson from '../../public/fonts/inter-900.typeface.json';
import {CamCfg, makeCamera} from './camPath';

// Extruded 3D type (real thickness, per-letter control). The bundled font has CAPITAL LETTERS A-Z and space only (Inter Black, SIL OFL).
// To use another font: convert a TTF to typeface.json (facetype.js), drop it in public/fonts, change the import above.
const font = new FontLoader().parse(fontJson as never);
const G = (fontJson as unknown as {glyphs: Record<string, {ha: number}>; resolution: number});
const UP = new THREE.Vector3(0, 1, 0);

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

// Camera-anchored layout helper: a point d units in front of the camera at time t (so a word can fly toward / past the lens).
const useCam = (cam: CamCfg, t: number) => {
  const at = useMemo(() => makeCamera(cam), [cam]);
  const p = at(t); const pos = new THREE.Vector3(...p.pos), look = new THREE.Vector3(...p.look);
  const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(pos, look, UP));
  const fwd = look.clone().sub(pos).normalize();
  const visH = (d: number) => 2 * d * Math.tan((p.fov * Math.PI) / 360);
  return {pos, q, fwd, visH, aspect: 16 / 9};
};

// A word in front of the CAMERA. dist(i) = distance of letter i from the lens (animate it for fly-ins / fly-throughs).
// frac = width of the word as a fraction of the frame width when it is refDist away. yOff/xOff = offset as a fraction of the view height/width.
export const Word3D: React.FC<{word: string; cam: CamCfg; t: number; color?: THREE.Color; side?: THREE.Color; dist: (i: number) => number; frac?: number; refDist?: number; yOff?: number; xOff?: number; opacity?: number; visible?: boolean}> =
  ({word, cam, t, color = new THREE.Color(1, 1, 1), side = new THREE.Color(0.55, 0.55, 0.58), dist, frac = 0.5, refDist = 6, yOff = 0, xOff = 0, opacity = 1, visible = true}) => {
    const lay = useMemo(() => layout(word), [word]);
    const mats = useMemo(() => [color, side].map((c) => new THREE.MeshBasicMaterial({color: c, toneMapped: false, transparent: true})), [color, side]);
    useEffect(() => () => { lay.letters.forEach((l) => l.geo.dispose()); mats.forEach((m) => m.dispose()); }, [lay, mats]);
    mats.forEach((m) => { m.opacity = opacity; });
    const c = useCam(cam, t);
    const s = (frac * c.visH(refDist) * c.aspect) / lay.width;     // world scale so the word is `frac` of the frame width at refDist
    const cx = lay.width / 2;
    return (
      <group visible={visible}>
        {lay.letters.map((l, i) => {
          const d = dist(i); const g = c.pos.clone().addScaledVector(c.fwd, d);
          return (
            <group key={i} position={g.toArray()} quaternion={c.q}>
              <group position={[(l.x + l.w / 2 - cx) * s + xOff * c.visH(d) * c.aspect, yOff * c.visH(d), 0]}>
                <mesh geometry={l.geo} material={mats} position={[-(l.w / 2) * s, -0.365 * s, 0]} scale={s} />
              </group>
            </group>
          );
        })}
      </group>
    );
  };
