import React, {useLayoutEffect} from 'react';
import {useThree} from '@react-three/fiber';
import {useCurrentFrame} from 'remotion';
import * as THREE from 'three';
import {CamPose} from './camPath';

// The ONE persistent perspective camera. Pose comes from the keyframed path in src/camera.json (edit the keys, not this file).
// sub = sub-frame offset used by the motion-blur passes of render-final.mjs.
export const CameraRig: React.FC<{at: (f: number) => CamPose; sub?: number}> = ({at, sub = 0}) => {
  const frame = useCurrentFrame();
  const {camera, invalidate} = useThree();
  useLayoutEffect(() => {
    const c = camera as THREE.PerspectiveCamera; const p = at(frame + sub);
    c.position.set(...p.pos); c.fov = p.fov; c.lookAt(...p.look); c.updateProjectionMatrix(); invalidate();
  }, [frame, sub, at, camera, invalidate]);
  return null;
};
