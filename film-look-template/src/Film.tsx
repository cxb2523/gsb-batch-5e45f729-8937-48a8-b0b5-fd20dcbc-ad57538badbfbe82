import {AbsoluteFill} from 'remotion';
import {World} from './three/World';
import {Scene} from './Scene';
import camera from './camera.json';

// ONE persistent canvas for the whole film (World owns it). `sub` is set by render-final.mjs for motion-blur passes; leave it alone.
export const Film = ({sub = 0}: {sub?: number}) => (
  <AbsoluteFill style={{background: '#0b0b10'}}>
    <World cam={camera} sub={sub}>
      <Scene />
    </World>
  </AbsoluteFill>
);
