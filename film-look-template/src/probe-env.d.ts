// Ambient types for APIs the heap/GL probe uses that this TS lib does not declare.
// Kept local to avoid adding a dependency just for the probe entry.
declare module 'react-dom/client' {
  import type {ReactNode} from 'react';
  export type Root = {render: (node: ReactNode) => void; unmount: () => void};
  export function createRoot(container: Element): Root;
}

interface PerformanceMemory {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

interface Performance {
  memory?: PerformanceMemory;
}
