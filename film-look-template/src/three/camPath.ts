// Camera path through keys with continuous velocity (monotone cubic, PCHIP): no stop at inner keys, no overshoot.
export type Key = {f: number; pos: number[]; look: number[]; fov: number};
export type CamCfg = {fps: number; frames: number; keys: Key[]};
export type CamPose = {pos: [number, number, number]; look: [number, number, number]; fov: number};

export const pchip = (xs: number[], ys: number[]) => {
  const n = xs.length; const h: number[] = []; const d: number[] = []; const m = new Array(n).fill(0);
  for (let i = 0; i < n - 1; i++) { h.push(xs[i + 1] - xs[i]); d.push((ys[i + 1] - ys[i]) / h[i]); }
  if (n === 2) { m[0] = m[1] = d[0]; }
  else {
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) m[i] = 0;
      else { const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1]; m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]); }
    }
    const end = (h0: number, h1: number, d0: number, d1: number) => {
      let v = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
      if (Math.sign(v) !== Math.sign(d0)) v = 0;
      else if (Math.sign(d0) !== Math.sign(d1) && Math.abs(v) > Math.abs(3 * d0)) v = 3 * d0;
      return v;
    };
    m[0] = end(h[0], h[1], d[0], d[1]);
    m[n - 1] = end(h[n - 2], h[n - 3] ?? h[n - 2], d[n - 2], d[n - 3] ?? d[n - 2]);
  }
  return (x: number) => {
    if (x <= xs[0]) return ys[0] + m[0] * (x - xs[0]);
    if (x >= xs[n - 1]) return ys[n - 1] + m[n - 1] * (x - xs[n - 1]);
    let i = 0; while (x > xs[i + 1]) i++;
    const t = (x - xs[i]) / h[i], t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h[i] * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h[i] * m[i + 1];
  };
};

export const makeCamera = (cfg: CamCfg) => {
  const f = cfg.keys.map((k) => k.f);
  const ch = (pick: (k: Key) => number) => pchip(f, cfg.keys.map(pick));
  const px = ch((k) => k.pos[0]), py = ch((k) => k.pos[1]), pz = ch((k) => k.pos[2]);
  const lx = ch((k) => k.look[0]), ly = ch((k) => k.look[1]), lz = ch((k) => k.look[2]);
  const fv = ch((k) => k.fov);
  return (frame: number): CamPose => ({pos: [px(frame), py(frame), pz(frame)], look: [lx(frame), ly(frame), lz(frame)], fov: fv(frame)});
};
