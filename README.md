# WebGLazy

Responsive + configurable WebGL canvas replacement

![example](https://seans.site/stuff/WebGLazy/example.gif "example")

## How to Use

### Browser

1. Download [./dist/WebGLazy.min.js](WebGLazy.min.js) and add it to your project's files
1. Add `<script src='WebGLazy.min.js'></script>` to your page's `<head>`

### Node

1. `npm install webglazy --save`
1. `import WebGLazy from 'webglazy';`

### Use

Add `new WebGLazy();` somewhere in your code after your game's canvas has been initialized. If you're not sure where/when that happens, alternatively add a new tag that calls the same code after a short delay (e.g. `<script>setTimeout(function(){new WebGLazy();}, 1000);</script>`).

### Configuration

`WebGLazy` behaviour can be configured by passing an options object into the constructor; e.g.:

```js
new WebGLazy({
    background: 'white',
    scaleMode: WebGLazy.SCALE_MODES.COVER,
    source: document.getElementById('myGameCanvas')
});
```

* `source`
  : Element to treat as a source for output; default: see `sources`
* `sources`
  : If `source` isn't provided, finds the first tag from this list of possible tags; default: `['canvas', 'video', 'img']`
* `hideSource`
  : If `true`, extra CSS is used to hide everything except the output canvas; default: `true`
* `background`
  : Background CSS applied to HTML, BODY, and canvasContainer element; default: `'black'`
* `scaleMultiplier`
  : Multiplier applied to size of source canvas; default: `1`
* `scaleMode`
  : Defines the scaling behaviour of the output canvas; see [Scale Modes](#scale-modes) for possible settings; default: `WebGLazy.SCALE_MODES.FIT`
* `allowDownscaling`
  : Allow scaling the output canvas smaller than the original size * `scaleMultiplier` (only applies when scaleMode is `FIT` or `COVER`); default: `false`
* `autoInit`
  : Call `this.init` in constructor; default: `true`
* `timestep`
  : Target duration between frames (in milliseconds); default: `1 / 60 * 1000`, i.e. 60fps
* `pixelate`
  : If `true`, uses `GL_NEAREST` and `image-rendering: pixelated`; default: `true`
* `disableFeedbackTexture`
  : Disables a second texture, which contains a copy of the WebGL output; default: `false`
* `disableMouseEvents`
  : if `true`, MouseEvents triggered on the output canvas will not be dispatched on the source element; default: `false`
* `vertex`
  : Vertex shader source; default: a functional pass-through
* `fragment`
  : Frament shader source; default: a functional pass-through

### Scale Modes

Scale modes define how the output canvas is scaled in relation to the screen size. Available scale modes are:

* `WebGLazy.SCALE_MODES.FIT`
  : scale output canvas to fit screen (i.e. largest possible size with all content visible)
* `WebGLazy.SCALE_MODES.COVER`
  : scale output canvas to cover screen (i.e. smallest possible size with no background visible)
* `WebGLazy.SCALE_MODES.MULTIPLES`
  : scale up in multiples of original size (e.g. if the source's original size was 256x256 and the screen size is 1920x1080, the output canvas will be 1024x1024). This mode is particularly useful for upscaling pixel-art without artifacts.
* `WebGLazy.SCALE_MODES.NONE`
  : output canvas size doesn't scale with screen

![handy-dandy scaleMode diagram](https://seans.site/stuff/WebGLazy/scaleModes.svg "handy-dandy scaleMode diagram")

### Post-processing

Since `WebGLazy` renders to a WebGL canvas, simple post-processing shader support is made trivially easy!
Use the `vertex` and `fragment` options to override the default shaders.

Available uniforms:

```glsl
uniform sampler2D tex0;  // source
uniform sampler2D tex1;  // output from last frame
uniform vec2 resolution; // size of output (uv coordinates = gl_FragCoord.xy / resolution)
uniform float time;      // milliseconds since initialization (equal to performance.now())
```

Example vertex shader:

```glsl
// pass-through vertex shader
attribute vec4 position;
void main(){
	gl_Position = position;
}
```

Example fragment shader:

```glsl
// uv-wave fragment shader
precision mediump float;
uniform sampler2D tex0;
uniform sampler2D tex1;
uniform float time;
uniform vec2 resolution;

void main(){
	vec2 coord = gl_FragCoord.xy;
	vec2 uv = coord.xy / resolution.xy;
	uv.x += sin(uv.y * 10.0 + time / 200.0) / 60.0;
	uv.y += cos(uv.x * 10.0 + time / 200.0) / 60.0;
	vec3 col = texture2D(tex0,uv).rgb;
	gl_FragColor = vec4(col, 1.0);
}
```

## Limitations

* If WebGL is not supported, `WebGLazy` will fallback to 2D canvas rendering, which does not support shaders

## Multiple canvases / takeovers

Only one presentation is active at a time. Constructing a new `WebGLazy`
automatically destroys the previously active one: its output canvas and
container are removed from the DOM, its WebGL resources (textures, shader
program, buffers, context) are released, all event/resize listeners are
detached, its stylesheet is removed, and the previous source canvas is made
visible again.

An active presentation can also be closed explicitly with `destroy()`;
afterwards the page is left exactly as it was before the takeover (no residual
elements, styles or listeners), and the same source canvas can be taken over
again by constructing a new instance:

```js
const lazy = new WebGLazy({ source: myGameCanvas });
// ... later ...
lazy.destroy();          // presentation fully removed, myGameCanvas visible again
const again = new WebGLazy({ source: myGameCanvas }); // clean re-takeover
```

`WebGLazy.getActive()` returns the currently active instance, or `null` when
nothing is presented. The scale mode of a running presentation can be changed
with `instance.setScaleMode(WebGLazy.SCALE_MODES.COVER)`. Source content size
changes are detected automatically between frames, and the output canvas, GL
viewport and layout are reallocated to match, so resize/scale-mode/source-size
changes all keep the current scaling correct. Input events (mouse and touch)
are forwarded to the source with coordinates mapped from output space into the
source's own coordinate space.
