// Creates (or reuses) a WebGL context for the given canvas.
// Contexts are tracked per-canvas in a WeakMap instead of a single shared
// static, so multiple WebGLazy instances each get their own isolated GL state
// and a destroyed instance's context can be garbage collected with its canvas.
export default function Gl(canvas) {
	if (!canvas) {
		throw 'Gl requires a canvas';
	}
	var context = Gl.contexts.get(canvas);
	if (!context) {
		context = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
		if (!context) {
			throw 'No WebGL support';
		}
		Gl.contexts.set(canvas, context);
	}
	return context;
}

Gl.contexts = new WeakMap();

export class Shader {
	constructor(gl, vertSource, fragSource) {
		this.gl = gl;
		this.vertSource = vertSource;
		this.fragSource = fragSource;
		this.program = this.gl.createProgram();

		try {
			this.vertShader = this.compileShader(this.vertSource, this.gl.VERTEX_SHADER);
			this.fragShader = this.compileShader(this.fragSource, this.gl.FRAGMENT_SHADER);
		} catch (error) {
			this.gl.deleteProgram(this.program);
			delete this.program;
			console.error('Couldn\'t create shader: ', error);
			throw error;
		}

		this.gl.attachShader(this.program, this.vertShader);
		this.gl.deleteShader(this.vertShader);
		delete this.vertShader;
		this.gl.attachShader(this.program, this.fragShader);
		this.gl.deleteShader(this.fragShader);
		delete this.fragShader;
		this.gl.linkProgram(this.program);
	}

	/**
	 * Compiles shader source code into bytecode
	 *
	 * @param  {string} source Shader source code in plain text format
	 * @param  {enum} type     Shader type (e.g. gl.VERTEX_SHADER)
	 * @return {object}          Compiled shader
	 */
	compileShader(source, type) {
		try {
			var s = this.gl.createShader(type);
			this.gl.shaderSource(s, source);
			this.gl.compileShader(s);

			if (!this.gl.getShaderParameter(s, this.gl.COMPILE_STATUS)) {
				throw this.gl.getShaderInfoLog(s);
			}

			return s;
		} catch (error) {
			console.error(`Couldn't compile shader (${type}): `, source, error);
			throw error;
		}
	}

	/**
	 * Tells GL to use this shader as the current program
	 */
	useProgram() {
		this.gl.useProgram(this.program);
	}

	/**
	 * Releases the GL program owned by this shader
	 */
	destroy() {
		if (this.gl && this.program) {
			this.gl.deleteProgram(this.program);
		}
		this.program = null;
	}
}

export class Texture {
	constructor(gl, source, id, pixelate) {
		this.gl = gl;
		this.source = source;
		this.texture = this.gl.createTexture();
		this.bind(id);

		this.gl.pixelStorei(this.gl.UNPACK_FLIP_Y_WEBGL, true);
		this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, this.source);

		this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, pixelate ? this.gl.NEAREST : this.gl.LINEAR);
		this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, pixelate ? this.gl.NEAREST : this.gl.LINEAR);

		this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
		this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);

		this.gl.bindTexture(this.gl.TEXTURE_2D, null);
	}

	/**
	 * Updates the texture from its source
	 */
	update() {
		this.bind();
		this.gl.pixelStorei(this.gl.UNPACK_FLIP_Y_WEBGL, true);
		this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, this.source);
		this.gl.bindTexture(this.gl.TEXTURE_2D, null);
	}

	/**
	 * Tells GL to use this texture
	 * @param {int} id The texture bound is `gl.TEXTURE0 + id`; default: 0
	 */
	bind(id) {
		var _id = id || this.lastBoundId || 0;
		this.gl.activeTexture(this.gl.TEXTURE0 + _id);
		this.gl.bindTexture(this.gl.TEXTURE_2D, this.texture);
		this.lastBoundId = _id;
	}

	/**
	 * Releases the GL texture owned by this texture wrapper
	 */
	destroy() {
		if (this.gl && this.texture) {
			this.gl.deleteTexture(this.texture);
		}
		this.texture = null;
		this.source = null;
	}
}
