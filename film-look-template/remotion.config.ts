import {Config} from '@remotion/cli/config';
// 'angle' = GPU path (best). If 3D fails with a WebGL error (no graphics card, server, VM), run with REMOTION_GL=swangle (software, slower).
Config.setChromiumOpenGlRenderer((process.env.REMOTION_GL as 'angle' | 'swangle') ?? 'angle');
Config.setVideoImageFormat('jpeg');
Config.setJpegQuality(95);
Config.setPixelFormat('yuv420p');
Config.setColorSpace('bt709');
