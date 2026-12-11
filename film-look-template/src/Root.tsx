import {Composition} from 'remotion';
import {Film} from './Film';
import camera from './camera.json';
import {FORMATS} from './formats';

// One composition per delivery aspect ratio, all driven by the SAME component and the SAME camera
// timeline. Frame count and fps come from camera.json so the camera, the post keys and the render
// always agree. A frame number means the identical moment in every composition.
// "Film" stays the 16:9 id (project rule: composition id is "Film"); the other ids are "Film-<aspect>".
export const Root = () => (
  <>
    {FORMATS.map((f) => (
      <Composition
        key={f.id}
        id={f.id === '16x9' ? 'Film' : `Film-${f.id}`}
        component={Film}
        width={f.width}
        height={f.height}
        fps={camera.fps}
        durationInFrames={camera.frames}
        defaultProps={{sub: 0}}
      />
    ))}
  </>
);
