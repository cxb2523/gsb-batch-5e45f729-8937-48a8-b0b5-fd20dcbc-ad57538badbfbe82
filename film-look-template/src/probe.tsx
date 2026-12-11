// Persistent-page probe entry, structured as a Remotion root so `bundle()` can serve it.
// On mount it builds its own host DOM and renders a Remotion <Player>, exposing a window.__probe API.
// The harness keeps ONE page and WebGL context alive while seeking frames and switching formats -
// the exact scenario where geometry/material accumulation would surface. (renderStill opens/closes a
// page per frame, which cannot accumulate by construction.)
//
// A standalone HTML host (scripts/probe-host.html, copied next to the bundled bundle.js) loads this
// entry instead of the studio page whose bootstrap only runs inside Remotion Studio.
import React from 'react';
import {registerRoot, Composition} from 'remotion';
import {Player, type PlayerRef} from '@remotion/player';
import {_roots} from '@react-three/fiber';
import type * as THREE from 'three';
import type {Root as ReactRoot} from 'react-dom/client';
import {Film} from './Film';
import camera from './camera.json';
import {FORMATS, type FormatId} from './formats';

const PROBE_HOST = 'probe-host';

type ProbeHostEl = HTMLDivElement & {__probeInstalled?: boolean};

const installProbe = async () => {
  if (!document.getElementById(PROBE_HOST)) {
    const host = document.createElement('div');
    host.id = PROBE_HOST;
    host.style.width = '100vw';
    host.style.height = '100vh';
    document.body.appendChild(host);
  }
  const {createRoot} = await import('react-dom/client');
  const host = document.getElementById(PROBE_HOST) as ProbeHostEl;
  if (!host || host.__probeInstalled) return;
  host.__probeInstalled = true;
  // One React root for the whole probe lifetime. React 19 forbids calling createRoot twice on the same
  // container, so format switches render a different <Player> through this single root; switching
  // compositions makes Remotion unmount the old ThreeCanvas and mount the new one (a real teardown).
  const root = createRoot(host);
  const refs = new Map<FormatId, React.RefObject<PlayerRef | null>>();
  let active: FormatId | null = null;

  const playerFor = (f: (typeof FORMATS)[number], ref: React.RefObject<PlayerRef | null>) => (
    <Player
      key={f.id}
      ref={ref}
      component={Film}
      inputProps={{sub: 0}}
      durationInFrames={camera.frames}
      fps={camera.fps}
      compositionWidth={f.width}
      compositionHeight={f.height}
      style={{width: f.width / 2, height: f.height / 2}}
      autoPlay={false}
      loop={false}
      controls={false}
    />
  );

  const mount = (formatId: FormatId): React.RefObject<PlayerRef | null> => {
    const f = FORMATS.find((x) => x.id === formatId);
    if (!f) throw new Error(`unknown format ${formatId}`);
    let ref = refs.get(formatId);
    if (!ref) {
      ref = React.createRef<PlayerRef | null>();
      refs.set(formatId, ref);
    }
    root.render(playerFor(f, ref));
    active = formatId;
    return ref;
  };

  // Live GPU-object counts from the R3F renderer. R3F v9 keeps every canvas root in its exported
  // _roots registry (keyed by canvas). The renderer's own properties registry is a WeakMap and so has
  // no enumerable size; the scene-graph counts below are the enumerable signal for geometry/material/
  // texture retention - they must stay flat across frame seeks and format switches.
  const countGpu = () => {
    const canvas = document.querySelector('canvas');
    if (!canvas || _roots.size === 0) return null;
    const root = _roots.get(canvas) ?? [..._roots.values()][0];
    if (!root) return null;
    const state = root.store.getState() as unknown as {scene: THREE.Scene};
    const {scene} = state;
    let geometries = 0;
    let materials = 0;
    let textures = 0;
    scene.traverse((o) => {
      const obj = o as THREE.Object3D & {geometry?: THREE.BufferGeometry; material?: THREE.Material | THREE.Material[]};
      if (obj.geometry) geometries++;
      if (obj.material) {
        const ms = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of ms) {
          materials++;
          for (const k of Object.keys(m)) {
            const v = (m as unknown as Record<string, unknown>)[k];
            if (v && (v as {isTexture?: boolean}).isTexture) textures++;
          }
        }
      }
    });
    return {sceneGeometries: geometries, sceneMaterials: materials, sceneTextures: textures};
  };

  window.__probe = {
    mount,
    seek: (frame: number) => {
      const ref = active ? refs.get(active) : undefined;
      if (!ref || !ref.current) throw new Error('call mount(format) first');
      ref.current.seekTo(frame);
    },
    measure: async () => {
      try { (globalThis as {gc?: () => void}).gc?.(); } catch { /* gc may be unavailable */ }
      await new Promise((r) => setTimeout(r, 120));
      return {
        heap: performance.memory ? {used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize} : null,
        gpu: countGpu(),
      };
    },
    unmountActive: () => root.unmount(),
    formats: () => FORMATS.map((f) => f.id),
  };
  window.__probeReady = true;
};

declare global {
  interface Window {
    __probeReady?: boolean;
    __probe?: {
      mount: (f: FormatId) => React.RefObject<PlayerRef | null>;
      seek: (frame: number) => void;
      measure: () => Promise<{heap: {used: number; total: number} | null; gpu: unknown}>;
      unmountActive: () => void;
      formats: () => FormatId[];
    };
  }
}

// registerRoot needs a component (the bundler requires one), but on the standalone host page the
// Remotion Studio mount target does not exist, so the component never renders. The probe therefore
// installs itself at module load instead of from a React effect.
const Probe: React.FC = () => null;

const ProbeRoot: React.FC = () => (
  <Composition id="Probe" component={Probe} durationInFrames={camera.frames} fps={camera.fps} width={1920} height={1080} />
);

registerRoot(ProbeRoot);

if (typeof document !== 'undefined') {
  const start = () => void installProbe();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
  else start();
}
