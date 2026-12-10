import React, {useEffect, useMemo} from 'react';
import * as THREE from 'three';
import {useThree} from '@react-three/fiber';
import {Bloom, DepthOfField, EffectComposer} from '@react-three/postprocessing';
import {EASE, lerp, prog} from './ease';
import {GradeEffect} from './gradeShader';
import post from '../post.json';

// The "film" post chain: depth of field (focus follows the camera look point) -> bloom -> grade (vignette, lifted blacks, grain).
// DOF and bloom values come from src/post.json keys, eased between keys.
const K = post.keys;
const valuesAt = (t: number) => {
  let i = 0; while (i < K.length - 2 && t > K[i + 1].f) i++;
  const a = K[i], b = K[i + 1], k = EASE.smooth(prog(t, [a.f, b.f]));
  return {range: lerp(a.range, b.range, k), bokeh: lerp(a.bokeh, b.bokeh, k), bloom: lerp(a.bloom, b.bloom, k)};
};

export const Post: React.FC<{t: number; frame: number; look: [number, number, number]; bloomThreshold?: number}> = ({t, frame, look, bloomThreshold = 0.55}) => {
  const grade = useMemo(() => new GradeEffect(), []);
  useEffect(() => () => grade.dispose(), [grade]);
  const {invalidate} = useThree();
  grade.setFrame(frame);
  useEffect(() => { invalidate(); }, [frame, invalidate]);
  const v = valuesAt(t);
  return (
    <EffectComposer frameBufferType={THREE.HalfFloatType} multisampling={0}>
      <DepthOfField target={look} focusRange={v.range} bokehScale={v.bokeh} />
      <Bloom mipmapBlur luminanceThreshold={bloomThreshold} luminanceSmoothing={0.2} intensity={v.bloom} radius={0.78} />
      <primitive object={grade} dispose={null} />
    </EffectComposer>
  );
};
