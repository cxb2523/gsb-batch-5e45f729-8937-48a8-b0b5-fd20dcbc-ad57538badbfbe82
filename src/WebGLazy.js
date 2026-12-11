import Gl, {
	Shader,
	Texture
} from './gl';

var defaultVertex = `// default vertex shader
attribute vec4 position;
void main() {
	gl_Position = position;
}`;
var defaultFragment = `// default fragment shader
precision mediump float;
uniform sampler2D tex0;
uniform sampler2D tex1;
uniform vec2 resolution;

void main() {
	vec2 coord = gl_FragCoord.xy;
	vec2 uv = coord.xy / resolution.xy;
	gl_FragColor = texture2D(tex0, uv);
}`;

// Mouse event types forwarded from the output canvas to the source element
var MOUSE_EVENTS = [
	'mousedown',
	'mouseup',
	'mousemove',
	'mouseenter',
	'mouseexit',
	'mouseover',
	'mouseout',
	'mouseleave',
	'click',
	'dblclick',
	'contextmenu'
];

// Touch event types forwarded from the output canvas to the source element
var TOUCH_EVENTS = [
	'touchstart',
	'touchend',
	'touchmove',
	'touchcancel'
];

// CSS properties applied to html/body while a presentation is active.
// Applied as inline styles and fully reverted on destroy, so they never
// outlive the presentation that set them.
var DOCUMENT_STYLE_PROPS = [
	'padding',
	'margin',
	'width',
	'height',
	'top',
	'left',
	'right',
	'bottom',
	'background',
	'color',
	'overflow'
];

/**
 * wee!!
 * @param {Object} options
 * @param {HTMLElement} options.source        Element to treat as a source for output; default: see `sources`
 * @param {Array} options.sources             If `source` isn't provided, finds the first tag from this list of possible tags; default: `['canvas', 'video', 'img']`
 * @param {boolean} options.hideSource        If `true`, extra CSS is used to hide everything except the output canvas; default: `true`
 * @param {string} options.background         Background CSS applied to HTML, BODY, and canvasContainer element; default: `'black'`
 * @param {Number} options.scaleMultiplier    Multiplier applied to size of source canvas; default: `1`
 * @param {string} options.scaleMode          Defines the scaling behaviour of the output canvas; see SCALE_MODES for possible settings; default: `WebGLazy.SCALE_MODES.FIT`
 * @param {boolean} options.allowDownscaling  Allow scaling the output canvas smaller than the original size * `scaleMultiplier` (only applies when scaleMode is `FIT` or `COVER`); default: `false`
 * @param {boolean} options.autoInit          Call `this.init` in constructor; default: `true`
 * @param {Number} options.timestep           Target duration between frames (in milliseconds); default: `1 / 60 * 1000`, i.e. 60fps
 * @param {boolean} options.pixelate          If `true`, uses `GL_NEAREST` and `image-rendering: pixelated`; default: `true`
 * @param {string} options.vertex             Vertex shader source; default: a functional pass-through
 * @param {string} options.fragment           Fragment shader source; default: a functional pass-through
 */
export default class WebGLazy {
	// the single presentation currently active on the page; taking over a new
	// canvas fully tears this one down before the new presentation starts
	static active = null;
	// monotonic counter used to give every presentation unique element ids
	static idCounter = 0;

	constructor({
		source,
		sources = ['canvas', 'video', 'img'],
		hideSource = true,
		background = 'black',
		scaleMultiplier = 1,
		scaleMode = WebGLazy.SCALE_MODES.FIT,
		allowDownscaling = false,
		timestep = 1 / 60 * 1000,
		disableFeedbackTexture = false,
		disableMouseEvents = false,
		pixelate = true,
		autoInit = true,
		vertex = defaultVertex,
		fragment = defaultFragment,
	}) {
		this.sources = sources;
		this.source = source || this.getSource();
		this.hideSource = hideSource;
		this.background = background;
		this.scaleMultiplier = scaleMultiplier;
		this._scale = scaleMultiplier;
		this.scaleMode = scaleMode;
		this.allowDownscaling = allowDownscaling;
		this.timestep = timestep;
		this.disableFeedbackTexture = !!disableFeedbackTexture;
		this.disableMouseEvents = !!disableMouseEvents;
		this.pixelate = pixelate;
		this.vertex = vertex;
		this.fragment = fragment;

		// lifecycle flags / bookkeeping
		this.id = ++WebGLazy.idCounter;
		this.initialized = false;
		this.destroyed = false;
		this.style = null;
		this.canvasContainer = null;
		this.canvas = null;
		this.gl = null;
		this.shader = null;
		this.textureSource = null;
		this.textureFeedback = null;
		this.vertexBuffer = null;
		this.canvas2d = null;
		this._savedDocumentStyles = null;
		this._savedSourceStyles = null;

		if (autoInit) {
			this.init();
		}
	}

	/**
	 * Returns the currently active WebGLazy presentation, or null if none
	 * @return {WebGLazy|null}
	 */
	static getActive() {
		return WebGLazy.active;
	}

	/**
	 * Finds a source on the page by searching for elements with supported tag names
	 * Throws an exception if one could not be found
	 * @return {HTMLElement} First found source
	 */
	getSource() {
		var i;
		var sources = [];
		for (i = 0; i < this.sources.length; ++i) {
			sources.push(Array.prototype.slice.call(document.getElementsByTagName(this.sources[i])));
		}
		sources = Array.prototype.concat.apply([], sources);
		if (sources.length === 0) {
			throw 'Couldn\'t find an element from ' + this.sources + ' to use as a source';
		}
		return sources[0];
	}

	/**
	 * Reads the current intrinsic size of the source element, scaled by scaleMultiplier
	 * @return {{x: number, y: number}}
	 */
	_readSourceSize() {
		var x = this.source.width || parseFloat(this.source.style.width) || 0;
		var y = this.source.height || parseFloat(this.source.style.height) || 0;
		var multiplier = this.scaleMultiplier || 1;
		return {
			x: x * multiplier,
			y: y * multiplier
		};
	}

	/**
	 * Applies the fullscreen-document styles to html/body and hides the source.
	 * All previous inline values are saved so they can be restored on destroy.
	 */
	_applyDocumentStyles() {
		var html = document.documentElement;
		var body = document.body;
		var hiddenVisibility = this.hideSource ? 'hidden' : null;
		var save = {};
		var applyTo = function (el, record) {
			DOCUMENT_STYLE_PROPS.forEach(function (prop) {
				record[prop] = el.style[prop];
			});
			el.style.padding = '0';
			el.style.margin = '0';
			el.style.width = '100%';
			el.style.height = '100%';
			el.style.top = '0';
			el.style.left = '0';
			el.style.right = '0';
			el.style.bottom = '0';
			el.style.background = this.background;
			el.style.color = '#FFFFFF';
			el.style.overflow = 'hidden';
			if (hiddenVisibility) {
				record.visibility = el.style.visibility;
				el.style.visibility = 'hidden';
			}
		}.bind(this);
		save.html = {};
		save.body = {};
		applyTo(html, save.html);
		applyTo(body, save.body);

		// hide only the source element itself; every other element on the page
		// (including other canvases) keeps its own styling untouched
		this._savedSourceStyles = {};
		if (this.hideSource) {
			['visibility', 'pointerEvents'].forEach(function (prop) {
				this._savedSourceStyles[prop] = this.source.style[prop];
			}.bind(this));
			this.source.style.visibility = 'hidden';
			this.source.style.pointerEvents = 'none';
		}
		this._savedDocumentStyles = save;
	}

	/**
	 * Reverts every inline style applied by _applyDocumentStyles
	 */
	_restoreDocumentStyles() {
		if (!this._savedDocumentStyles) {
			return;
		}
		var restoreTo = function (el, record) {
			Object.keys(record).forEach(function (prop) {
				el.style[prop] = record[prop];
			});
		};
		restoreTo(document.documentElement, this._savedDocumentStyles.html);
		restoreTo(document.body, this._savedDocumentStyles.body);
		this._savedDocumentStyles = null;

		if (this._savedSourceStyles && this.source) {
			Object.keys(this._savedSourceStyles).forEach(function (prop) {
				this.source.style[prop] = this._savedSourceStyles[prop];
			}.bind(this));
		}
		this._savedSourceStyles = null;
	}

	/**
	 * Inserts the presentation's scoped stylesheet into the document head
	 */
	insertStylesheet() {
		this.style = document.createElement('style');
		this.style.setAttribute('data-webglazy-id', this.id);
		document.head.appendChild(this.style);
		this.style.innerHTML = `
div#${this.containerId}{
	padding:0;
	margin:0;

	width:100%;
	height:100%;

	position:fixed;
	top:0;
	left:0;
	right:0;
	bottom:0;

	background: ${this.background};
	color:#FFFFFF;

	overflow:hidden;
}

canvas#${this.canvasId}{
${this.pixelate ? `
	image-rendering: optimizeSpeed;
	image-rendering: -webkit-crisp-edges;
	image-rendering: -moz-crisp-edges;
	image-rendering: -o-crisp-edges;
	image-rendering: crisp-edges;
	image-rendering: -webkit-optimize-contrast;
	image-rendering: optimize-contrast;
	image-rendering: pixelated;
	-ms-interpolation-mode: nearest-neighbor;
` : ''}

	position:absolute;
	margin:auto;
	top:0;
	left:-1000%;
	right:-1000%;
	bottom:0;

	visibility: visible;
			${this.scaleMode === this.constructor.SCALE_MODES.MULTIPLES ? `
	transition:
		width  0.2s cubic-bezier(0.22, 1.84, 0.88, 0.77),
		height 0.2s cubic-bezier(0.22, 1.84, 0.88, 0.77);` : ''}
};`;
	}

	/**
	 * Internal initialization implementation.
	 * This needs to be called once, after which the main loop will maintain itself.
	 * Any previously active presentation is fully destroyed first, guaranteeing
	 * that at most one presentation exists at any time.
	 */
	_init() {
		if (this.destroyed) {
			throw 'Cannot re-init a destroyed WebGLazy; create a new instance instead';
		}
		if (this.initialized) {
			return;
		}

		// take over: retire the previous presentation (its DOM, GL resources,
		// listeners and styles) before this one becomes active
		if (WebGLazy.active && WebGLazy.active !== this) {
			WebGLazy.active.destroy();
		}

		// unique, instance-scoped ids so multiple presentations never collide
		this.containerId = 'canvasContainer-' + this.id;
		this.canvasId = 'outputCanvas-' + this.id;

		// determine size/ratio from source
		this.size = this._readSourceSize();
		this.ratio = this.size.x / this.size.y;
		this._sourceSize = {
			x: this.source.width || 0,
			y: this.source.height || 0
		};

		// apply document styles + insert scoped stylesheet
		this._applyDocumentStyles();
		this.insertStylesheet();

		// create canvasContainer
		this.canvasContainer = document.createElement('div');
		this.canvasContainer.id = this.containerId;
		this.canvasContainer.setAttribute('data-webglazy-id', this.id);
		if (!this.allowDownscaling) {
			this.canvasContainer.style.minWidth = this.size.x + 'px';
			this.canvasContainer.style.minHeight = this.size.y + 'px';
		}
		// create canvas
		this.canvas = document.createElement('canvas');
		this.canvas.id = this.canvasId;
		this.canvas.width = this.size.x;
		this.canvas.height = this.size.y;
		this.canvas.style.width = this.canvas.style.height = 0;
		this.canvasContainer.appendChild(this.canvas);
		document.body.appendChild(this.canvasContainer);

		// create rendering context (per-instance, never shared)
		try {
			this.gl = new Gl(this.canvas);
			this.render = this.renderGL;
		} catch (__error) {
			console.warn('Falling back to canvas rendering: ', __error);
			this.gl = null;
			this.render = this.renderCanvas;
			this.canvas2d = this.canvas.getContext('2d');
		}
		if (this.gl) {
			// create plane
			this.vertices = new Float32Array([-1.0, -1.0, 1.0, -1.0, -1.0, 1.0, 1.0, -1.0, 1.0, 1.0, -1.0, 1.0]);
			this.vertexBuffer = this.gl.createBuffer();
			this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.vertexBuffer);
			this.gl.bufferData(this.gl.ARRAY_BUFFER, this.vertices, this.gl.STATIC_DRAW);
			// create textures
			this.textureSource = new Texture(this.gl, this.source, 0, this.pixelate);
			if (!this.disableFeedbackTexture) {
				this.textureFeedback = new Texture(this.gl, this.canvas, 1, this.pixelate);
			}
			// create shader
			this.setShader(this.vertex, this.fragment);
			// misc. GL setup
			this.gl.viewport(0, 0, this.size.x, this.size.y);
			this.gl.clearColor(0, 0, 0, 1.0);
		}

		// bind the resize via addEventListener (window.onresize would clobber
		// other listeners); stored so it can be removed on destroy
		this._onResize = this.onResize.bind(this);
		window.addEventListener('resize', this._onResize);
		this._onResize();

		// bind mouse/touch events with addEventListener and remember every
		// binding so they can all be removed again on destroy
		this._boundListeners = [];
		if (!this.disableMouseEvents) {
			this._onMouseEvent = this.onMouseEvent.bind(this);
			MOUSE_EVENTS.forEach(function (type) {
				this.canvas.addEventListener(type, this._onMouseEvent);
				this._boundListeners.push([type, this._onMouseEvent]);
			}.bind(this));
			if (typeof window.TouchEvent !== 'undefined') {
				this._onTouchEvent = this.onTouchEvent.bind(this);
				TOUCH_EVENTS.forEach(function (type) {
					this.canvas.addEventListener(type, this._onTouchEvent);
					this._boundListeners.push([type, this._onTouchEvent]);
				}.bind(this));
			}
		}

		// main loop setup
		this.accumulator = 0;
		if (window.performance && typeof window.performance.now === 'function') {
			this.now = function () {
				return window.performance.now();
			};
		} else {
			this.now = function () {
				return window.Date.now();
			};
		}
		if (typeof window.requestPostAnimationFrame === 'function') {
			this.requestAnimationFrame = function (__cb) {
				window.requestPostAnimationFrame(__cb);
			};
		} else if (typeof window.requestAnimationFrame === 'function') {
			this.requestAnimationFrame = function (__cb) {
				return window.requestAnimationFrame(__cb);
			};
		} else {
			this.requestAnimationFrame = function (__cb) {
				return setTimeout(__cb, -1);
			};
		}
		this.startTime = this.now();
		this.curTime = this.lastTime = 0;

		this.initialized = true;
		WebGLazy.active = this;

		// start the main loop
		this.main(this.curTime);
	}

	/**
	 * Wraps init so that a failure during setup (e.g. a shader compile error
	 * after the container was created) still tears down anything that was
	 * created instead of leaking a partial presentation.
	 */
	init() {
		try {
			this._init();
		} catch (error) {
			this.destroy();
			throw error;
		}
	}

	/**
	 * Switches the scale mode at runtime and re-applies the current layout.
	 * The scoped stylesheet is rebuilt so mode-specific CSS (e.g. the
	 * MULTIPLES transition) stays in sync, without leaking the old one.
	 * @param {string} scaleMode one of WebGLazy.SCALE_MODES
	 */
	setScaleMode(scaleMode) {
		if (this.destroyed || !this.initialized) {
			return;
		}
		this.scaleMode = scaleMode;
		if (this.style && this.style.parentNode) {
			this.style.parentNode.removeChild(this.style);
		}
		this.insertStylesheet();
		this.onResize();
	}

	/**
	 *
	 * @param {string} [vertex] Vertex shader source; default: a functional pass-through
	 * @param {string} [fragment] Fragment shader source; default: a functional pass-through
	 */
	setShader(vertex = defaultVertex, fragment = defaultFragment) {
		// create shader
		if (this.shader) {
			this.shader.destroy();
		}
		this.shader = new Shader(this.gl, vertex, fragment);
		this.shader.useProgram();
		this.glLocations = {
			position: this.gl.getAttribLocation(this.shader.program, 'position'),
			tex0: this.gl.getUniformLocation(this.shader.program, 'tex0'),
			tex1: this.gl.getUniformLocation(this.shader.program, 'tex1'),
			time: this.gl.getUniformLocation(this.shader.program, 'time'),
			resolution: this.gl.getUniformLocation(this.shader.program, 'resolution'),
		};
		this.gl.uniform1i(this.glLocations.tex0, 0);
		this.gl.uniform1i(this.glLocations.tex1, 1);
		this.gl.uniform2f(this.glLocations.resolution, this.size.x, this.size.y);
		this.gl.enableVertexAttribArray(this.glLocations.position);
		this.gl.vertexAttribPointer(this.glLocations.position, 2, this.gl.FLOAT, false, 0, 0);
	}

	/**
	 * Updated the source texture + shader uniforms, clears the output, and renders a frame
	 */
	renderCanvas() {
		if (this.destroyed) {
			return;
		}
		this.canvas2d.clearRect(0, 0, this.size.x, this.size.y);
		this.canvas2d.drawImage(this.source, 0, 0);
	}

	/**
	 * Updated the source texture + shader uniforms, clears the output, and renders a frame
	 */
	renderGL() {
		if (this.destroyed) {
			return;
		}
		// update
		this.textureSource.update();
		this.gl.uniform1f(this.glLocations.time, this.curTime);
		// clear
		this.gl.clear(this.gl.COLOR_BUFFER_BIT | this.gl.DEPTH_BUFFER_BIT);
		// render
		this.shader.useProgram();
		this.textureSource.bind();
		if (!this.disableFeedbackTexture) {
			this.textureFeedback.bind();
		}
		this.gl.drawArrays(this.gl.TRIANGLES, 0, this.vertices.length / 2);
		if (!this.disableFeedbackTexture) {
			this.textureFeedback.update();
		}
	}

	/**
	 * Detects changes to the source element's intrinsic size and, when changed,
	 * reallocates the output canvas, GL viewport/uniforms and layout so the
	 * presentation keeps scaling correctly after source content resizes.
	 */
	_syncSourceSize() {
		var sourceWidth = this.source.width || 0;
		var sourceHeight = this.source.height || 0;
		if (sourceWidth === this._sourceSize.x && sourceHeight === this._sourceSize.y) {
			return;
		}
		this._sourceSize = {
			x: sourceWidth,
			y: sourceHeight
		};
		var next = this._readSourceSize();
		if (!next.x || !next.y) {
			return;
		}
		this.size = next;
		this.ratio = this.size.x / this.size.y;
		this.canvas.width = this.size.x;
		this.canvas.height = this.size.y;
		if (this.gl) {
			this.gl.viewport(0, 0, this.size.x, this.size.y);
			if (this.glLocations && this.glLocations.resolution) {
				this.gl.uniform2f(this.glLocations.resolution, this.size.x, this.size.y);
			}
		}
		if (!this.allowDownscaling && this.canvasContainer) {
			this.canvasContainer.style.minWidth = this.size.x + 'px';
			this.canvasContainer.style.minHeight = this.size.y + 'px';
		}
		this.onResize();
	}

	/**
	 * Resizes the output canvas based on the window size and scaleMode
	 */
	onResize() {
		if (this.destroyed || !this.canvasContainer || !this.canvas) {
			return;
		}
		var aw;
		var ah;
		var w = this.canvasContainer.offsetWidth;
		var h = this.canvasContainer.offsetHeight;
		var ratio = w / h;
		var scaleModes = this.constructor.SCALE_MODES;
		var scaleMultiplier = 1;
		if (ratio < this.ratio) {
			h = Math.round(w / this.ratio);
		} else {
			w = Math.round(h * this.ratio);
		}
		switch (this.scaleMode) {
			case scaleModes.MULTIPLES:
				// scale to the largest multiple that fits within bounds of screen
				scaleMultiplier = 1;
				aw = this.size.x;
				ah = this.size.y;
				while (aw + this.size.x <= w || ah + this.size.y <= h) {
					aw += this.size.x;
					ah += this.size.y;
					scaleMultiplier += 1;
				}
				break;
			case scaleModes.FIT:
				// scale canvas to fit within bounds of screen
				aw = w;
				ah = h;
				scaleMultiplier = w / this.size.x;
				break;
			case scaleModes.COVER:
				// scale canvas to cover bounds of screen
				w = this.canvasContainer.offsetWidth;
				h = this.canvasContainer.offsetHeight;
				if (ratio < this.ratio) {
					w = Math.round(h * this.ratio);
				} else {
					h = Math.round(w / this.ratio);
				}
				aw = w;
				ah = h;
				scaleMultiplier = w / this.size.x;
				break;
			case scaleModes.NONE:
				// don't scale canvas; leave it as a 1:1 representation
				scaleMultiplier = 1;
				aw = this.size.x;
				ah = this.size.y;
				break;
		}
		this._scale = this.scaleMultiplier * scaleMultiplier;
		this.canvas.style.width = aw + 'px';
		this.canvas.style.height = ah + 'px';
	}

	/**
	 * Dispatches a cloned MouseEvent to the source with
	 * coordinates transformed from output-space to source-space.
	 * Uses getBoundingClientRect on both elements so the transform stays
	 * correct regardless of positioning/offset parents.
	 * @param  {MouseEvent} event The original event triggered on the output canvas
	 */
	onMouseEvent(event) {
		if (this.destroyed || !this.source || !this.canvas) {
			return;
		}
		var outputRect = this.canvas.getBoundingClientRect();
		var sourceRect = this.source.getBoundingClientRect();
		// position of the pointer relative to each element's border box
		var relativeX = event.clientX - outputRect.left;
		var relativeY = event.clientY - outputRect.top;
		// output may be letterboxed: map relative position into the
		// source's own coordinate space via the rendered size ratio
		var scaleX = this.source.width / outputRect.width;
		var scaleY = this.source.height / outputRect.height;
		var sourceClientX = sourceRect.left + relativeX * scaleX;
		var sourceClientY = sourceRect.top + relativeY * scaleY;
		var clone = new MouseEvent(event.type, {
			screenX: sourceClientX + (event.screenX - event.clientX),
			screenY: sourceClientY + (event.screenY - event.clientY),
			clientX: sourceClientX,
			clientY: sourceClientY,
			altKey: event.altKey,
			shiftKey: event.shiftKey,
			metaKey: event.metaKey,
			ctrlKey: event.ctrlKey,
			button: event.button,
			buttons: event.buttons,
			relatedTarget: event.relatedTarget,
			region: event.region,
			bubbles: true,
			cancelable: true,
			view: window
		});
		this.source.dispatchEvent(clone);
		if (clone.defaultPrevented) {
			event.preventDefault();
		}
	}

	/**
	 * Dispatches a cloned TouchEvent to the source with
	 * coordinates transformed from output-space to source-space
	 * @param  {TouchEvent} event The original event triggered on the output canvas
	 */
	onTouchEvent(event) {
		if (this.destroyed || !this.source || !this.canvas || typeof window.Touch === 'undefined') {
			return;
		}
		var outputRect = this.canvas.getBoundingClientRect();
		var sourceRect = this.source.getBoundingClientRect();
		var scaleX = this.source.width / outputRect.width;
		var scaleY = this.source.height / outputRect.height;

		var transformTouch = touch => new Touch({
			identifier: touch.identifier,
			force: touch.force,
			rotationAngle: touch.rotationAngle,
			target: this.source,
			radiusX: touch.radiusX,
			radiusY: touch.radiusY,
			pageX: sourceRect.left + (touch.clientX - outputRect.left) * scaleX + window.pageXOffset,
			pageY: sourceRect.top + (touch.clientY - outputRect.top) * scaleY + window.pageYOffset,
			screenX: sourceRect.left + (touch.clientX - outputRect.left) * scaleX + (touch.screenX - touch.clientX),
			screenY: sourceRect.top + (touch.clientY - outputRect.top) * scaleY + (touch.screenY - touch.clientY),
			clientX: sourceRect.left + (touch.clientX - outputRect.left) * scaleX,
			clientY: sourceRect.top + (touch.clientY - outputRect.top) * scaleY,
		});

		var touches = Array.from(event.touches).map(transformTouch);
		var targetTouches = Array.from(event.targetTouches).map(transformTouch);
		var changedTouches = Array.from(event.changedTouches).map(transformTouch);

		var clone = new event.constructor(event.type, {
			touches,
			targetTouches,
			changedTouches,
			ctrlKey: event.ctrlKey,
			shiftKey: event.shiftKey,
			altKey: event.altKey,
			metaKey: event.metaKey,
			bubbles: true,
			cancelable: true
		});
		this.source.dispatchEvent(clone);
		if (clone.defaultPrevented) {
			event.preventDefault();
		}
	}

	/**
	 * Tears down the presentation completely:
	 * stops the render loop, removes every listener, releases GL/GPU
	 * resources, removes the container and stylesheet, restores document
	 * and source styles, and clears the active-instance registration.
	 * After this call the source canvas is visible again and a brand-new
	 * WebGLazy can take it (or any other canvas) over cleanly.
	 */
	destroy() {
		if (this.destroyed) {
			return;
		}
		this.destroyed = true;

		// deregister as the active presentation
		if (WebGLazy.active === this) {
			WebGLazy.active = null;
		}

		// stop listening to window resizes
		if (this._onResize) {
			window.removeEventListener('resize', this._onResize);
			this._onResize = null;
		}

		// remove every forwarded mouse/touch listener
		if (this._boundListeners && this.canvas) {
			this._boundListeners.forEach(function (entry) {
				this.canvas.removeEventListener(entry[0], entry[1]);
			}.bind(this));
		}
		this._boundListeners = null;
		this._onMouseEvent = null;
		this._onTouchEvent = null;

		// release GPU resources
		if (this.gl) {
			if (this.textureSource) {
				this.textureSource.destroy();
				this.textureSource = null;
			}
			if (this.textureFeedback) {
				this.textureFeedback.destroy();
				this.textureFeedback = null;
			}
			if (this.shader) {
				this.shader.destroy();
				this.shader = null;
			}
			if (this.vertexBuffer) {
				this.gl.deleteBuffer(this.vertexBuffer);
				this.vertexBuffer = null;
			}
			// explicitly lose the context so its backing store and any
			// driver-side resources are released immediately
			var loseExtension = this.gl.getExtension('WEBGL_lose_context');
			if (loseExtension && loseExtension.loseContext) {
				try {
					loseExtension.loseContext();
				} catch (error) {
					/* some test doubles do not implement this; ignore */
				}
			}
			Gl.contexts.delete(this.canvas);
		}
		this.gl = null;
		this.canvas2d = null;
		this.glLocations = null;

		// remove the presentation DOM (container holds the output canvas)
		if (this.canvasContainer && this.canvasContainer.parentNode) {
			this.canvasContainer.parentNode.removeChild(this.canvasContainer);
		}
		this.canvasContainer = null;
		this.canvas = null;

		// remove the scoped stylesheet
		if (this.style && this.style.parentNode) {
			this.style.parentNode.removeChild(this.style);
		}
		this.style = null;

		// restore html/body and source styles
		this._restoreDocumentStyles();
	}

	/**
	 * main loop; callback for requestAnimationFrame
	 * Maintains time information, calls render as needed, and maintains the main loop
	 * @param  {DOMHighResTimeStamp} timestamp the time in milliseconds; default: performance.now()
	 */
	main = timestamp => {
		// a frame already scheduled when destroy() ran must not do any work
		// or schedule another frame
		if (this.destroyed) {
			return;
		}
		// pick up source content size changes between frames
		this._syncSourceSize();
		// update time
		this.lastTime = this.curTime;
		this.curTime = (timestamp || this.now()) - this.startTime;
		this.deltaTime = this.curTime - this.lastTime;
		this.accumulator += this.deltaTime;

		// call render if needed
		if (this.accumulator > this.timestep) {
			this.render();
			this.accumulator -= this.timestep;
		}

		// request another frame to maintain the loop
		this.requestAnimationFrame(this.main);
	}

}

WebGLazy.SCALE_MODES = Object.freeze({
	'FIT': 'FIT', // scale to fit screen
	'COVER': 'COVER', // scale to cover screen
	'MULTIPLES': 'MULTIPLES', // scale up in multiples of original size
	'NONE': 'NONE' // don't scale
});
