import React, {useLayoutEffect} from 'react';
import {useThree} from '@react-three/fiber';
import {useCurrentFrame, useVideoConfig} from 'remotion';
import * as THREE from 'three';
import {CamPose} from './camPath';

// The ONE persistent perspective camera. Pose comes from the keyframed path in src/camera.json (edit the keys, not this file).
// sub = sub-frame offset used by the motion-blur passes of render-final.mjs.
// The aspect ratio is set explicitly from the live composition on every seek, so the projection can
// never keep a previous format's aspect when the canvas is reused across aspect ratios.
export const CameraRig: React.FC<{at: (f: number) => CamPose; sub?: number}> = ({at, sub = 0}) => {
  const frame = useCurrentFrame();
  const {width, height} = useVideoConfig();
  const aspect = width / height;
  const {camera, invalidate} = useThree();
  useLayoutEffect(() => {
    const c = camera as THREE.PerspectiveCamera; const p = at(frame + sub);
    c.aspect = aspect;
    c.position.set(...p.pos); c.fov = p.fov; c.lookAt(...p.look); c.updateProjectionMatrix(); invalidate();
  }, [frame, sub, at, aspect, camera, invalidate]);
  return null;
};
