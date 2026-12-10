import {Effect} from 'postprocessing';
import * as THREE from 'three';

const frag = /* glsl */ `
uniform float uFrame;
uniform float uVignette;
uniform float uGrain;
uniform vec3 uLift;
float h21(vec2 p){
  uvec2 q = uvec2(ivec2(p * 1024.0)) * uvec2(1597334673u, 3812015801u);
  uint n = (q.x ^ q.y) * 1597334673u;
  n ^= n >> 15; n *= 2246822519u; n ^= n >> 13;
  return float(n) / 4294967296.0;
}
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor){
  vec3 c = inputColor.rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(c, uLift);                                             // lifted blacks (film look: no pure-black crush)
  float d = length((uv - 0.5) * vec2(1.0, 0.75));
  c *= 1.0 - uVignette * smoothstep(0.3, 0.85, d);               // vignette
  float g = h21(uv + vec2(uFrame * 0.0137, uFrame * 0.0071)) - 0.5; // grain keyed on the FRAME number (deterministic, never Math.random)
  c += g * uGrain * (0.4 + l);
  outputColor = vec4(max(c, 0.0), inputColor.a);
}`;

// Grade: vignette, lifted blacks, deterministic grain. Tune the three numbers below, nothing else.
export class GradeEffect extends Effect {
  constructor(lift = '#0a0910', vignette = 0.35, grain = 0.01) {
    const l = new THREE.Color(lift);
    super('GradeEffect', frag, {
      uniforms: new Map<string, THREE.Uniform>([
        ['uFrame', new THREE.Uniform(0)], ['uVignette', new THREE.Uniform(vignette)], ['uGrain', new THREE.Uniform(grain)],
        ['uLift', new THREE.Uniform(new THREE.Vector3(l.r, l.g, l.b))],
      ]),
    });
  }
  setFrame(f: number) { (this.uniforms.get('uFrame') as THREE.Uniform).value = f; }
}
