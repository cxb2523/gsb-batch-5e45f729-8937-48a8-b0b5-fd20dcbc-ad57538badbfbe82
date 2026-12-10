import {Composition} from 'remotion';
import {Film} from './Film';
import camera from './camera.json';

// One composition id, "Film". Frame count and fps come from camera.json so the camera and the render always agree.
export const Root = () => (
  <Composition id="Film" component={Film} width={1920} height={1080} fps={camera.fps} durationInFrames={camera.frames} defaultProps={{sub: 0}} />
);
