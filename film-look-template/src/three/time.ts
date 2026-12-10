// Shared time for anything that moves. useT() = frame + sub-frame offset (render-final.mjs motion-blur passes).
// Use useT() instead of useCurrentFrame() for OBJECT motion so objects blur together with the camera.
import {createContext, useContext} from 'react';
import {useCurrentFrame} from 'remotion';
export const SubFrame = createContext(0);
export const useT = () => useCurrentFrame() + useContext(SubFrame);
// Periodic drift in frames (no fps maths in scene code): wave(t, 120, 0.06) = one cycle every 120 frames, amplitude 0.06.
export const wave = (t: number, periodFrames: number, amp: number, phase = 0) => Math.sin((t / periodFrames) * Math.PI * 2 + phase) * amp;
