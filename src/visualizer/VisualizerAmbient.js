import AnalyserVideo from './AnalyserVideo.js';
import DomSmith from '../../lib/dom/DomSmith.js';
import Looper from '../../lib/util/Looper.js';
import { lerp } from '../../lib/util/math.js';
import { extend, isString } from '../../lib/util/object.js';

/**
 * The VisualizerAmbient component renders a real-time ambient visualization based on color data extracted from the video stream in real time.
 * It creates a visual effect similar to "AmbiLight", where the average color of the video is extended to the surrounding canvas.
 * @exports module:src/visualizer/VisualizerAmbient
 * @requires lib/dom/DomSmith
 * @requires lib/util/Looper
 * @requires lib/util/object
 * @requires lib/util/math
 * @augments module:src/visualizer/AnalyserVideo
 * @author   Frank Kudermann - alphanull
 * @version  1.2.0
 * @license  MIT
 */
export default class VisualizerAmbient extends AnalyserVideo {

    /**
     * Number of render frames used to smoothly converge to a newly sampled frame while paused.
     * At ~60fps this corresponds to roughly 1.5 seconds of transition.
     * @type {number}
     */
    static #BURST_FRAMES = 90;

    /**
     * Interpolation factor used while converging to a new frame during a paused seek burst.
     * @type {number}
     */
    static #BURST_LERP = 0.12;

    /**
     * Configuration options for the VisualizerAmbient component.
     * @type     {Object}
     * @property {number} [selector="body"]  CSS selector resolving to the dom element to attach to.
     * @property {number} [smooth=0.96]      Additional interpolation factor (on top on "lerp") to smooth pixel values over time.
     */
    #config;

    /**
     * Reference to the main player instance.
     * @type {module:src/core/Player}
     */
    #player;

    /**
     * Holds tokens of subscriptions to player events, for later unsubscribe.
     * @type {number[]}
     */
    #subscriptions;

    /**
     * DomSmith instance for the ambient visualizer container.
     * @type {module:lib/dom/DomSmith}
     */
    #dom;

    /**
     * DomSmith instance for the settings menu slider.
     * @type {module:lib/dom/DomSmith|undefined}
     */
    #menu;

    /**
     * Canvas element used to draw the final ambient visualization.
     * @type {HTMLCanvasElement}
     */
    #renderCanvas;

    /**
     * 2D rendering context for the render canvas.
     * @type {CanvasRenderingContext2D}
     */
    #renderCtx;

    /**
     * Canvas element used for the final upscale.
     * @type {HTMLCanvasElement|OffscreenCanvas}
     */
    #scaleCanvas;

    /**
     * 2D rendering context for the scale canvas.
     * @type {CanvasRenderingContext2D}
     */
    #scaleCtx;

    /**
     * Pixel data from the current analysis frame.
     * @type {ImageData|boolean}
     */
    #pixelData;

    /**
     * Pixel data from the previous render iteration, used for smoothing.
     * @type {Uint8ClampedArray}
     */
    #prevPixelData;

    /**
     * Render Loop Instance, used for updating the ambient glow.
     * @type {module:lib/util/Looper}
     */
    #renderLoop;

    /**
     * Set of active display-state reasons that hide the player surface (e.g. 'pip', 'airplay', 'chromecast', 'fullscreen').
     * Using a set prevents one mode's exit from re-enabling the visualizer while another mode is still active.
     * @type {Set<string>}
     */
    #displayModes = new Set();

    /**
     * Remaining render frames of the convergence burst used while paused.
     * @type {number}
     */
    #burstTicks = 0;

    /**
     * Creates an instance of the VisualizerAmbient component.
     * @param  {module:src/core/Player}     player            Reference to the media player instance.
     * @param  {module:src/util/AudioChain} parent            Reference to the parent instance.
     * @param  {Object}                     [options]         Additional options.
     * @param  {symbol}                     [options.apiKey]  Token for extended access to the player API.
     * @throws {Error}                                        If the configured selector does not match any element.
     */
    constructor(player, parent, { apiKey }) {

        const config = player.getConfig('visualizerAmbient');
        if (!config || !config.selector) return [false];

        const configExt = extend({
            selector: config === true ? 'body' : isString(config) ? config : config.selector,
            gridSize: 4,
            gridScale: 4,
            smooth: 0.96,
            opacity: 0.7,
            analyseTimer: 250
        }, config);

        const attachNode = document.querySelector(configExt.selector);
        if (!attachNode) throw new Error(`[VisualizerAmbient] provided selector: ${configExt.selector} yielded no match.`);

        super(player, configExt, apiKey); // Call the parent class constructor with the extended configuration.

        this.#config = configExt;
        this.#player = player;
        this.#player.setConfig({ visualizerAmbient: this.#config });

        this.#dom = new DomSmith({
            _ref: 'wrapper',
            className: 'vip-visualizer vip-visualizer-ambient',
            _nodes: [{
                _ref: 'renderCanvas',
                _tag: 'canvas',
                className: 'vip-visualizer-ambient-canvas',
                style: `opacity: ${this.#config.opacity};`
            }]
        }, attachNode);

        // check if we have the settings menu available for additional UI
        const settingsPopup = this.#player.getComponent('ui.controller.popupSettings', apiKey);

        if (settingsPopup) {
            this.#menu = new DomSmith({
                _ref: 'menu',
                className: 'vip-menu',
                _nodes: [{
                    _tag: 'label',
                    _nodes: [
                        {
                            _tag: 'span',
                            className: 'form-label-text',
                            _nodes: [this.#player.locale.t('visualizerAmbient.header')]
                        }, {
                            _tag: 'input',
                            _ref: 'slider',
                            type: 'range',
                            min: 0,
                            max: 1,
                            step: 0.01,
                            value: this.#config.opacity,
                            className: 'has-center-line',
                            ariaLabel: this.#player.locale.t('visualizerAmbient.slider'),
                            'aria-valuetext': `${this.#config.opacity * 100}%`,
                            style: this.#config.opacity === 0 ? 'opacity: 0.5;' : '',
                            change: this.#setOpacity,
                            input: this.#setOpacity
                        }
                    ]
                }]
            }, settingsPopup.getElement('bottom'));
        }

        this.#prevPixelData = new Uint8ClampedArray(this.#config.gridSize * this.#config.gridSize * 4);
        this.#prevPixelData.fill(0);

        this.#renderLoop = new Looper(this.#render);

        this.#renderCanvas = this.#dom.renderCanvas;
        this.#renderCtx = this.#renderCanvas.getContext('2d', { alpha: false });
        this.#renderCtx.filter = 'blur(8px)';

        if (typeof window.OffscreenCanvas === 'undefined') {
            this.#scaleCanvas = document.createElement('canvas');
            this.#scaleCanvas.width = this.#scaleCanvas.height = this.#config.gridSize;
        } else {
            // use offscreencanvas if possible for better performance
            this.#scaleCanvas = new OffscreenCanvas(this.#config.gridSize, this.#config.gridSize);
        }

        this.#scaleCtx = this.#scaleCanvas.getContext('2d', { alpha: false });

        // NOTE: These subscriptions are registered exactly once and never re-created, so repeated display
        // state changes or seeks cannot accumulate listeners. Handlers only reconcile the internal state.
        this.#subscriptions = [
            ['media/enterpictureinpicture', () => this.#setDisplayMode('pip', false)],
            ['media/leavepictureinpicture', () => this.#setDisplayMode('pip', true)],
            ['airplay/start', () => this.#setDisplayMode('airplay', false)],
            ['airplay/stop', () => this.#setDisplayMode('airplay', true)],
            ['chromecast/start', () => this.#setDisplayMode('chromecast', false)],
            ['chromecast/stop', () => this.#setDisplayMode('chromecast', true)],
            ['fullscreen/enter', () => this.#setDisplayMode('fullscreen', false)],
            ['fullscreen/leave', () => this.#setDisplayMode('fullscreen', true)]
        ].map(([event, handler]) => player.subscribe(event, handler));

        this.#applyVisibility();

    }

    /**
     * Decides whether the visualizer should actually be sampling and drawing right now.
     * @returns {boolean} `true` if video analysis is active, the surface is displayed and opacity is above zero.
     */
    #isVisible() {

        return this.isEnabled() && this.#displayModes.size === 0 && Number(this.#config.opacity) > 0;

    }

    /**
     * Toggles the visibility class of the ambient wrapper based on the current state.
     */
    #applyVisibility() {

        this.#dom?.wrapper?.classList.toggle('is-visible', this.#isVisible());

    }

    /**
     * Updates a display state reason and resumes or suspends the loops accordingly.
     * @param {string}  mode     The display mode, e.g. 'pip', 'airplay', 'chromecast' or 'fullscreen'.
     * @param {boolean} visible  Whether the player surface is visible again after the given mode ended.
     */
    #setDisplayMode(mode, visible) {

        const wasVisible = this.#displayModes.size === 0;

        if (visible) this.#displayModes.delete(mode);
        else this.#displayModes.add(mode);

        const isVisible = this.#displayModes.size === 0;

        if (wasVisible === isVisible) return;

        if (isVisible) this.#resume();
        else this.stopLoop();

        this.#applyVisibility();

    }

    /**
     * Resumes updating: restarts the loops and, while paused, aligns the glow with the currently visible frame.
     */
    #resume() {

        if (!this.#isVisible()) return;

        // Restart the loops and sample the currently visible frame immediately, so a display state
        // change (PiP, fullscreen, casting) never leaves a frozen glow or stale colors behind.
        this.startLoop();
        this.refresh();

    }

    /**
     * Starts the ambient visualizer render loop and the underlying analysis loop.
     * @override
     * @listens module:src/casting/ChromeCast#chromecast/stop
     * @listens module:src/casting/AirPlay#airplay/stop
     * @listens module:src/core/Media#media/leavepictureinpicture
     */
    startLoop() {

        if (!this.#isVisible()) {
            super.stopLoop();
            this.#renderLoop?.stop();
            return;
        }

        if (this.#player.getState('media.paused') !== false) {
            // Paused: no frame grabbing, only allow an already scheduled convergence burst to render.
            super.stopLoop();
            if (this.#burstTicks > 0) this.#renderLoop?.start();
            else this.#renderLoop?.stop();
            return;
        }

        super.startLoop();
        this.#renderLoop?.start();

    }

    /**
     * Stops the ambient visualizer render loop and the underlying analysis loop.
     * @override
     * @listens module:src/casting/ChromeCast#chromecast/start
     * @listens module:src/casting/AirPlay#airplay/start
     * @listens module:src/core/Media#media/enterpictureinpicture
     */
    stopLoop() {

        super.stopLoop();
        this.#burstTicks = 0;
        this.#renderLoop?.stop();

    }

    /**
     * Performs one iteration of the analysis loop and stores the resulting pixel data.
     * @override
     */
    analyseLoop() {

        const data = super.analyseLoop();

        if (data?.width) this.#pixelData = data;

    }

    /**
     * Refreshes the visualization immediately. Used when seeking or when resuming from a display state change.
     * @override
     * @listens module:src/core/Media#media/seeked
     * @listens module:src/core/Media#media/canplay
     */
    refresh() {

        if (!this.#isVisible()) return false;

        const data = super.refresh();

        if (!data?.width) return false;

        this.#pixelData = data;

        if (this.#player.getState('media.paused') === false) {
            // while playing, the running render loop will converge on its own
            this.#renderLoop?.start();
        } else {
            // paused: run a short limited render burst so the glow smoothly converges to the new frame
            this.#burstTicks = VisualizerAmbient.#BURST_FRAMES;
            this.#renderLoop?.start();
        }

        return true;

    }

    /**
     * Renders the ambient visualization. Applies linear interpolation to smooth pixel data,
     * draws the processed image onto the scale canvas, and then draws the scaled image onto the render canvas.
     */
    #render = () => {

        const playing = this.#player.getState('media.paused') === false;

        this.#drawFrame(playing ? 1 - this.#config.smooth : VisualizerAmbient.#BURST_LERP);

        if (!playing) {
            this.#burstTicks -= 1;
            if (this.#burstTicks <= 0) this.#renderLoop.stop();
        }

    };

    /**
     * Draws a single frame, interpolating the previous color buffer towards the current pixel data.
     * @param {number} lr  Interpolation factor (0..1).
     */
    #drawFrame(lr) {

        if (!this.#pixelData?.width || !this.#scaleCtx || !this.#renderCtx) return;

        const avgData = new ImageData(this.#pixelData.width, this.#pixelData.height);

        for (let i = 0; i < avgData.data.length; i += 1) {
            avgData.data[i] = lerp(this.#prevPixelData[i], this.#pixelData.data[i], lr);
        }

        this.#prevPixelData = avgData.data;
        this.#scaleCtx.putImageData(avgData, 0, 0);
        this.#renderCtx.drawImage(this.#scaleCanvas, 0, 0, this.#renderCanvas.width, this.#renderCanvas.height);

    }

    /**
     * Samples the current frame once and draws it without any transition. Used to eliminate stale
     * colors after the visualizer was off while the picture behind it may have changed.
     */
    #snapToCurrentFrame() {

        if (!this.#isVisible()) return;

        const data = super.refresh();

        if (!data?.width) return;

        this.#pixelData = data;
        this.#prevPixelData = new Uint8ClampedArray(data.data);
        this.#drawFrame(1);

    }

    /**
     * Sets the ambient visualizer opacity.
     * @param {event} event  The event object containing the target element.
     */
    #setOpacity = ({ target }) => {

        const oldOpacity = Number(this.#config.opacity),
              newOpacity = Number(target.value);

        this.#config.opacity = this.#dom.renderCanvas.style.opacity = newOpacity;
        this.#player.setConfig({ visualizerAmbient: { opacity: newOpacity } });
        this.#menu?.slider.setAttribute('aria-valuetext', `${newOpacity * 100}%`);

        if (oldOpacity === 0 && newOpacity > 0) {
            if (this.#menu) this.#menu.slider.style.opacity = 1;
            this.#applyVisibility();
            // align to the frame currently on screen so no stale color remains from before it was off
            this.#snapToCurrentFrame();
            this.startLoop();
        } else if (newOpacity === 0 && oldOpacity > 0) {
            // fully stop frame grabbing and drawing, nothing should keep running in the background
            this.stopLoop();
            this.#applyVisibility();
            if (this.#menu) this.#menu.slider.style.opacity = 0.5;
        }

    };

    /**
     * Enables the analyser and applies the visibility state.
     * @override
     */
    enable() {

        const wasEnabled = this.isEnabled();

        super.enable();
        this.#menu?.mount();
        this.#applyVisibility();

        // If analysis just became active again (e.g. back from a cast session or an audio item),
        // the picture may have changed in the meantime - realign the glow with the visible frame.
        if (!wasEnabled && this.isEnabled() && this.#player.getState('media.paused') !== false && this.#isVisible()) {
            this.#snapToCurrentFrame();
        }

    }

    /**
     * Disables the analyser and applies the visibility state.
     * @override
     */
    disable() {

        super.disable();
        this.#menu?.unmount();
        this.#applyVisibility();

    }

    /**
     * Removes all events, subscriptions and DOM nodes created by this component.
     */
    destroy() {

        this.#player.unsubscribe(this.#subscriptions);
        this.#renderLoop.destroy();
        this.#menu?.destroy();
        this.#dom?.destroy();
        super.destroy();
        this.#player = this.#dom = this.#menu = this.#scaleCtx = this.#scaleCanvas = this.#renderCtx = this.#renderCanvas = this.#renderLoop = null;

    }
}
