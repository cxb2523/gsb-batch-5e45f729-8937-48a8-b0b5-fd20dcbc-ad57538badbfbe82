// Deterministic hash. Use instead of Math.random: the same frame must always look identical.
export const hash32 = (x: number): number => {
  x |= 0; x ^= x >>> 16; x = Math.imul(x, 0x7feb352d); x ^= x >>> 15; x = Math.imul(x, 0x846ca68b); x ^= x >>> 16;
  return x >>> 0;
};
export const hash01 = (i: number, salt = 0): number =>
  hash32((Math.imul(i, 0x9e3779b1) + Math.imul(salt, 0x85ebca6b) + 1) | 0) / 4294967296;
