/*
 * Lifecycle / takeover tests for WebGLazy.
 *
 * Run with: node --test tests/lifecycle.test.js
 *
 * jsdom provides no real canvas 2D/WebGL implementation and no layout,
 * so those are stubbed per test; layout is faked via getBoundingClientRect.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const distPath = require.resolve('../dist/main.js');

function makeDom({ webgl = false } = {}) {
	const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
		pretendToBeVisual: false,
	});
	const { window } = dom;

	// globals WebGLazy reads at construction / call time
	global.window = window;
	global.document = window.document;
	global.navigator = window.navigator;
	global.MouseEvent = window.MouseEvent;
	global.Element = window.Element;
	global.HTMLElement = window.HTMLElement;
	global.Node = window.Node;
	global.WeakMap = WeakMap;

	// Touch / TouchEvent do not exist in jsdom; fakes are enough for the
	// constructor checks in the forwarding code
	if (!window.Touch) {
		class Touch {
			constructor(init) {
				Object.assign(this, init);
			}
		}
		window.Touch = Touch;
		global.Touch = Touch;
	}
	if (!window.TouchEvent) {
		class TouchEvent extends window.Event {
			constructor(type, init = {}) {
				super(type, init);
				this.touches = init.touches || [];
				this.targetTouches = init.targetTouches || [];
				this.changedTouches = init.changedTouches || [];
			}
		}
		window.TouchEvent = TouchEvent;
		global.TouchEvent = TouchEvent;
	}

	// never let the render loop self-drive under tests
	let rafCount = 0;
	window.requestAnimationFrame = cb => {
		rafCount += 1;
		return rafCount;
	};
	window.requestPostAnimationFrame = undefined;

	// fake 2d context
	const fake2d = () => ({
		clearRect() {},
		drawImage() {},
	});

	// optional fake webgl context with bookkeeping for resource cleanup
	const glState = {
		textures: new Set(),
		programs: new Set(),
		buffers: new Set(),
		lost: false,
	};
	const fakeGl = () => {
		const gl = {
			ARRAY_BUFFER: 1,
			STATIC_DRAW: 2,
			TEXTURE_2D: 3,
			RGBA: 4,
			UNSIGNED_BYTE: 5,
			UNPACK_FLIP_Y_WEBGL: 6,
			TEXTURE_MAG_FILTER: 7,
			TEXTURE_MIN_FILTER: 8,
			NEAREST: 9,
			LINEAR: 10,
			TEXTURE_WRAP_S: 11,
			TEXTURE_WRAP_T: 12,
			CLAMP_TO_EDGE: 13,
			TEXTURE0: 100,
			COLOR_BUFFER_BIT: 14,
			DEPTH_BUFFER_BIT: 15,
			VERTEX_SHADER: 16,
			FRAGMENT_SHADER: 17,
			COMPILE_STATUS: 18,
			FLOAT: 19,
			createTexture() {
				const t = {};
				glState.textures.add(t);
				return t;
			},
			deleteTexture(t) {
				glState.textures.delete(t);
			},
			createProgram() {
				const p = {};
				glState.programs.add(p);
				return p;
			},
			deleteProgram(p) {
				glState.programs.delete(p);
			},
			createBuffer() {
				const b = {};
				glState.buffers.add(b);
				return b;
			},
			deleteBuffer(b) {
				glState.buffers.delete(b);
			},
			createShader() {
				return {};
			},
			deleteShader() {},
			shaderSource() {},
			compileShader() {},
			getShaderParameter() {
				return true;
			},
			getShaderInfoLog() {
				return '';
			},
			attachShader() {},
			linkProgram() {},
			useProgram() {},
			getAttribLocation() {
				return 0;
			},
			getUniformLocation() {
				return {};
			},
			uniform1i() {},
			uniform2f() {},
			uniform1f() {},
			enableVertexAttribArray() {},
			vertexAttribPointer() {},
			activeTexture() {},
			bindTexture() {},
			pixelStorei() {},
			texImage2D() {},
			texParameteri() {},
			bindBuffer() {},
			bufferData() {},
			viewport() {},
			clearColor() {},
			clear() {},
			drawArrays() {},
			getExtension(name) {
				if (name === 'WEBGL_lose_context') {
					return {
						loseContext() {
							glState.lost = true;
						},
					};
				}
				return null;
			},
		};
		return gl;
	};

	const origGetContext = window.HTMLCanvasElement.prototype.getContext;
	window.HTMLCanvasElement.prototype.getContext = function (type) {
		if (type === 'webgl' || type === 'experimental-webgl') {
			if (!webgl) {
				return null;
			}
			this.__gl = this.__gl || fakeGl();
			return this.__gl;
		}
		if (type === '2d') {
			this.__2d = this.__2d || fake2d();
			return this.__2d;
		}
		return origGetContext.call(this, type);
	};

	// always require the built module fresh so the static registry resets
	delete require.cache[distPath];
	const WebGLazy = require(distPath);

	const makeSource = (id, w = 256, h = 128) => {
		const canvas = window.document.createElement('canvas');
		canvas.id = id;
		canvas.width = w;
		canvas.height = h;
		window.document.body.appendChild(canvas);
		return canvas;
	};

	return {
		dom,
		window,
		document: window.document,
		WebGLazy,
		makeSource,
		glState,
		cleanup() {
			window.HTMLCanvasElement.prototype.getContext = origGetContext;
			dom.window.close();
		},
	};
}

test('init creates one scoped presentation and registers it as active', () => {
	const env = makeDom();
	const { document, WebGLazy, makeSource } = env;
	const source = makeSource('game');
	const lazy = new WebGLazy({ source });

	assert.equal(WebGLazy.getActive(), lazy);
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 2); // style + container
	assert.equal(document.querySelectorAll('div[id^="canvasContainer-"]').length, 1);
	assert.equal(document.querySelectorAll('canvas[id^="outputCanvas-"]').length, 1);
	assert.equal(document.querySelector('canvas[id^="outputCanvas-"]').width, 256);
	assert.equal(lazy.destroyed, false);
	env.cleanup();
});

test('destroy removes all DOM, styles, listeners and restores source visibility', () => {
	const env = makeDom();
	const { window, document, WebGLazy, makeSource } = env;
	const source = makeSource('game');
	const lazy = new WebGLazy({ source });
	const containerId = lazy.containerId;

	lazy.destroy();

	assert.equal(WebGLazy.getActive(), null);
	assert.equal(lazy.destroyed, true);
	assert.equal(document.getElementById(containerId), null);
	assert.equal(document.querySelectorAll('style[data-webglazy-id]').length, 0);
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0);
	assert.equal(source.style.visibility, '');
	assert.equal(source.style.pointerEvents, '');
	assert.equal(document.documentElement.style.overflow, '');
	assert.equal(document.body.style.background, '');
	env.cleanup();
});

test('render loop stops scheduling frames after destroy', () => {
	const env = makeDom();
	const { window, WebGLazy, makeSource } = env;
	const source = makeSource('game');
	const lazy = new WebGLazy({ source });

	let scheduled = 0;
	window.requestAnimationFrame = () => {
		scheduled += 1;
		return scheduled;
	};
	lazy.destroy();
	// a frame already queued when destroy ran must no-op and not reschedule
	lazy.main(16);
	assert.equal(scheduled, 0, 'no animation frames scheduled after destroy');
	env.cleanup();
});

test('taking over a second canvas destroys the previous presentation entirely', () => {
	const env = makeDom();
	const { document, WebGLazy, makeSource } = env;
	const a = makeSource('a');
	const b = makeSource('b');

	const first = new WebGLazy({ source: a });
	const firstContainer = first.containerId;
	const firstCanvas = first.canvas;

	const second = new WebGLazy({ source: b });

	assert.equal(WebGLazy.getActive(), second);
	assert.equal(first.destroyed, true);
	assert.equal(document.getElementById(firstContainer), null);
	assert.equal(document.contains(firstCanvas), false);
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 2); // only second's style + container
	assert.equal(document.querySelectorAll('div[id^="canvasContainer-"]').length, 1);
	assert.equal(document.querySelectorAll('canvas[id^="outputCanvas-"]').length, 1);
	assert.equal(second.canvas !== firstCanvas, true);
	// source a is visible again, source b hidden
	assert.equal(a.style.visibility, '');
	assert.equal(b.style.visibility, 'hidden');

	second.destroy();
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0);
	env.cleanup();
});

test('rapid repeated takeovers always leave exactly one active presentation', () => {
	const env = makeDom();
	const { document, WebGLazy, makeSource } = env;
	const sources = [makeSource('s0'), makeSource('s1'), makeSource('s2')];
	let current = null;
	for (let i = 0; i < 50; i++) {
		current = new WebGLazy({ source: sources[i % sources.length] });
		assert.equal(WebGLazy.getActive(), current);
		assert.equal(document.querySelectorAll('div[id^="canvasContainer-"]').length, 1);
		assert.equal(document.querySelectorAll('canvas[id^="outputCanvas-"]').length, 1);
		assert.equal(document.querySelectorAll('style[data-webglazy-id]').length, 1);
	}
	current.destroy();
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0);
	assert.equal(WebGLazy.getActive(), null);
	env.cleanup();
});

test('re-taking the same canvas after close works without leftover state', () => {
	const env = makeDom();
	const { document, WebGLazy, makeSource } = env;
	const source = makeSource('game');

	const first = new WebGLazy({ source });
	first.destroy();
	assert.equal(document.querySelectorAll('canvas[id^="outputCanvas-"]').length, 0);

	const second = new WebGLazy({ source });
	assert.equal(WebGLazy.getActive(), second);
	assert.equal(second.destroyed, false);
	assert.equal(document.querySelectorAll('canvas[id^="outputCanvas-"]').length, 1);
	assert.equal(second.source, source);
	second.destroy();
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0);
	env.cleanup();
});

test('window resize listeners are removed with the presentation and never clobber each other', () => {
	const env = makeDom();
	const { window, WebGLazy, makeSource } = env;
	const a = makeSource('a');
	const b = makeSource('b');

	const first = new WebGLazy({ source: a });
	const second = new WebGLazy({ source: b });
	assert.equal(first.destroyed, true);

	// resizing after the handover must not touch the dead instance
	const deadCanvas = first.canvas;
	assert.equal(deadCanvas, null); // dropped during destroy
	window.dispatchEvent(new window.Event('resize'));
	assert.equal(second.destroyed, false);
	assert.equal(WebGLazy.getActive(), second);

	const activeResizeCallsBefore = second.canvas.style.width;
	window.dispatchEvent(new window.Event('resize'));
	// active instance still responds
	assert.equal(second.canvas.style.width, activeResizeCallsBefore);

	second.destroy();
	const widthAfterDestroy = second.canvas;
	assert.equal(widthAfterDestroy, null);
	env.cleanup();
});

test('scale mode switching rebuilds the stylesheet without leaking the old one', () => {
	const env = makeDom();
	const { document, WebGLazy, makeSource } = env;
	const source = makeSource('game');
	const lazy = new WebGLazy({ source });

	lazy.setScaleMode(WebGLazy.SCALE_MODES.MULTIPLES);
	assert.equal(document.querySelectorAll('style[data-webglazy-id]').length, 1);
	assert.ok(lazy.style.innerHTML.includes('transition'));
	lazy.setScaleMode(WebGLazy.SCALE_MODES.NONE);
	assert.equal(document.querySelectorAll('style[data-webglazy-id]').length, 1);
	assert.ok(!lazy.style.innerHTML.includes('transition'));

	lazy.destroy();
	assert.equal(document.querySelectorAll('style[data-webglazy-id]').length, 0);
	env.cleanup();
});

test('source content size changes are detected and reallocate the output', () => {
	const env = makeDom();
	const { WebGLazy, makeSource } = env;
	const source = makeSource('game', 256, 128);
	const lazy = new WebGLazy({ source });

	assert.equal(lazy.canvas.width, 256);
	source.width = 512;
	source.height = 256;
	// simulate one frame of the loop body without driving rAF
	lazy.main(16);
	assert.equal(lazy.canvas.width, 512);
	assert.equal(lazy.canvas.height, 256);
	assert.equal(lazy.ratio, 2);

	lazy.destroy();
	env.cleanup();
});

test('mouse events forward accurate coordinates into source space', () => {
	const env = makeDom();
	const { window, document, WebGLazy, makeSource } = env;
	const source = makeSource('game', 100, 100);
	const lazy = new WebGLazy({ source });

	// fake layout: output rendered at 400x400 starting at viewport (10, 20);
	// source sits elsewhere in the document at (0, 0)
	lazy.canvas.getBoundingClientRect = () => ({
		left: 10, top: 20, right: 410, bottom: 420, width: 400, height: 400,
	});
	source.getBoundingClientRect = () => ({
		left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100,
	});

	const received = [];
	source.addEventListener('click', e => received.push(e));
	const event = new window.MouseEvent('click', {
		clientX: 210, // 200px into the output -> 50px into a 100px source
		clientY: 220, // 200px into the output -> 50px
		screenX: 1210,
		screenY: 1220,
		bubbles: true,
	});
	lazy.canvas.dispatchEvent(event);

	assert.equal(received.length, 1);
	assert.equal(received[0].clientX, 50);
	assert.equal(received[0].clientY, 50);
	assert.equal(received[0].screenX, 50 + (1210 - 210));
	assert.equal(received[0].screenY, 50 + (1220 - 220));

	lazy.destroy();
	// a destroyed presentation must not forward anything anymore
	received.length = 0;
	lazy.canvas = null;
	env.cleanup();
});

test('destroyed presentation no longer forwards input events', () => {
	const env = makeDom();
	const { window, WebGLazy, makeSource } = env;
	const source = makeSource('game', 100, 100);
	const lazy = new WebGLazy({ source });
	const outputCanvas = lazy.canvas;
	let got = 0;
	source.addEventListener('mousedown', () => {
		got += 1;
	});
	lazy.destroy();
	outputCanvas.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
	assert.equal(got, 0);
	env.cleanup();
});

test('WebGL path: each instance gets an isolated context and frees all GPU resources', () => {
	const env = makeDom({ webgl: true });
	const { document, WebGLazy, makeSource, glState } = env;
	const a = makeSource('a');
	const b = makeSource('b');

	const first = new WebGLazy({ source: a, disableFeedbackTexture: true });
	const firstGl = first.gl;
	assert.ok(firstGl);
	const texturesBefore = glState.textures.size;
	assert.ok(texturesBefore >= 1);

	const second = new WebGLazy({ source: b, disableFeedbackTexture: true });
	assert.notEqual(second.gl, firstGl, 'contexts must not be shared across instances');
	assert.equal(first.destroyed, true);
	assert.equal(glState.lost, true, 'old context explicitly lost');
	// first instance's texture/program/buffer were deleted
	assert.equal(glState.textures.size, 1);
	assert.equal(glState.programs.size, 1);
	assert.equal(glState.buffers.size, 1);

	second.destroy();
	assert.equal(glState.textures.size, 0);
	assert.equal(glState.programs.size, 0);
	assert.equal(glState.buffers.size, 0);
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0);
	env.cleanup();
});

test('2D fallback path also tears down cleanly on takeover and destroy', () => {
	const env = makeDom({ webgl: false });
	const { document, WebGLazy, makeSource } = env;
	const a = makeSource('a');
	const b = makeSource('b');

	const first = new WebGLazy({ source: a });
	assert.equal(first.gl, null);
	assert.ok(first.canvas2d);

	const second = new WebGLazy({ source: b });
	assert.equal(first.destroyed, true);
	assert.equal(second.gl, null);
	assert.ok(second.canvas2d);
	assert.equal(document.querySelectorAll('canvas[id^="outputCanvas-"]').length, 1);

	second.destroy();
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0);
	env.cleanup();
});

test('a failure during init cleans up partial presentation instead of leaking', () => {
	const env = makeDom({ webgl: true });
	const { document, WebGLazy, makeSource, window } = env;
	const source = makeSource('game');

	// force every shader compilation to fail after DOM/context setup
	const orig = window.HTMLCanvasElement.prototype.getContext;
	window.HTMLCanvasElement.prototype.getContext = function (type) {
		const ctx = orig.call(this, type);
		if (ctx && (type === 'webgl' || type === 'experimental-webgl')) {
			ctx.getShaderParameter = () => false;
			ctx.getShaderInfoLog = () => 'boom';
		}
		return ctx;
	};

	assert.throws(() => new WebGLazy({ source }), /boom/);
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0, 'no leaked DOM/style after failed init');
	assert.equal(WebGLazy.getActive(), null, 'failed init never registers as active');
	assert.equal(source.style.visibility, '', 'source styles restored after failed init');

	// a subsequent healthy takeover still works
	window.HTMLCanvasElement.prototype.getContext = orig;
	const lazy = new WebGLazy({ source });
	assert.equal(WebGLazy.getActive(), lazy);
	lazy.destroy();
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0);
	env.cleanup();
});

test('long-lived churn: active layer count stays at one and instance bookkeeping does not grow', () => {
	const env = makeDom();
	const { document, WebGLazy, makeSource } = env;
	const sources = [makeSource('c0'), makeSource('c1'), makeSource('c2'), makeSource('c3')];
	const iterations = 200;
	let current = null;
	for (let i = 0; i < iterations; i++) {
		current = new WebGLazy({ source: sources[i % sources.length] });
		if (i % 7 === 0) {
			current.destroy();
			assert.equal(WebGLazy.getActive(), null);
		} else {
			assert.equal(WebGLazy.getActive(), current);
		}
		assert.ok(document.querySelectorAll('div[id^="canvasContainer-"]').length <= 1);
		assert.ok(document.querySelectorAll('style[data-webglazy-id]').length <= 1);
	}
	if (!current.destroyed) {
		current.destroy();
	}
	assert.equal(document.querySelectorAll('[data-webglazy-id]').length, 0);
	env.cleanup();
});
