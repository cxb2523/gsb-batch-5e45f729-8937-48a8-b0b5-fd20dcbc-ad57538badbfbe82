import React, {useMemo, useState} from 'react';
import {ThreeCanvas} from '@remotion/three';
import {continueRender, delayRender, useVideoConfig, useCurrentFrame} from 'remotion';
import type {ReactNode} from 'react';
import {SubFrame} from './time';
import {CameraRig} from './CameraRig';
import {CamCfg, makeCamera} from './camPath';
import {Post} from './Post';

// One persistent canvas + one persistent perspective camera for the whole film. Never remount per scene (a fresh canvas draws dark for ~3 frames).
// sub = sub-frame offset (motion-blur passes). post = optional replacement for the default DOF + bloom + grade chain.
export const World: React.FC<{cam: CamCfg; sub?: number; bg?: string; post?: (i: {t: number; frame: number; look: [number, number, number]}) => ReactNode; children: React.ReactNode}> =
  ({cam, sub = 0, bg = '#0b0b10', post, children}) => {
    const {width, height} = useVideoConfig();
    const at = useMemo(() => makeCamera(cam), [cam]);
    const p0 = at(0);
    const frame = useCurrentFrame();
    const look = at(frame + sub).look as [number, number, number]; // DOF focus follows the camera look point at the same (sub-)frame as the camera
    // GL warm-up: a fresh canvas (and the post composer) draws dark for the first ~3 frames. Hold the render until it has drawn a few times.
    const [warm] = useState(() => delayRender('gl warm-up'));
    const onCreated = (st: {gl: {render: (s: unknown, c: unknown) => void}; scene: unknown; camera: unknown; advance?: (t: number) => void}) => {
      let n = 0;
      const tick = () => { if (st.advance) st.advance(n * 16); else st.gl.render(st.scene, st.camera); if (++n < 6) requestAnimationFrame(tick); else continueRender(warm); };
      requestAnimationFrame(tick);
    };
    return (
      <ThreeCanvas width={width} height={height} dpr={1} camera={{fov: p0.fov, position: p0.pos, near: 0.05, far: 200}} gl={{antialias: true}} onCreated={onCreated as never}>
        <color attach="background" args={[bg]} />
        <ambientLight intensity={0.6} />
        <directionalLight position={[4, 6, 8]} intensity={1.6} />
        <directionalLight position={[-6, -2, -4]} intensity={0.5} />
        <CameraRig at={at} sub={sub} />
        <SubFrame.Provider value={sub}>{children}</SubFrame.Provider>
        {post ? post({t: frame + sub, frame, look}) : <Post t={frame + sub} frame={frame} look={look} />}
      </ThreeCanvas>
    );
  };
