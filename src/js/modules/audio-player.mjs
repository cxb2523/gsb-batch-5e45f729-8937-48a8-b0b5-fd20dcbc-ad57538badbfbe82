import { AudioStreamPlayer } from './audio-stream-player.mjs';
import { Player } from '../lit-components/player.mjs';

export class AudioPlayer {
  _ui;
  _audio;
  _readSize;
  _mime;
  _codec;
  _decoder;
  _onPageHide;

  constructor({ url, wrapper, readBufferSize, mime, codec, onStateChange, decoder }) {
    this._readSize = readBufferSize;
    this._ui = new Player(wrapper);
    this._ui.onAction = this._onAction.bind(this);
    this._audio = new AudioStreamPlayer(url, readBufferSize, codec.toUpperCase());
    this._audio.onUpdateState = this._onUpdateState.bind(this);

    this._mime = mime;
    this._codec = codec;
    this._onStateChange = onStateChange;
    this._decoder = decoder;

    // Make sure a page close/navigation tears the whole pipeline down too.
    this._onPageHide = () => {
      try { this._audio.close(); } catch (_) { /* noop */ }
    };
    window.addEventListener('pagehide', this._onPageHide);

    this.reset();
  }

  _onAction(action) {
    if (this[action]) {
      this[action]();
    }
  }

  _onUpdateState(state) {
    this._ui.setState(state);
  }

  start() {
    // Reset the per-round counters/metrics in the UI immediately so a restart
    // never renders the previous round's values while the new session warms
    // up.  The audio layer also tears down any session still alive.
    this._ui.setState({
      playState: 'playing',
      readBuffer: this._readSize,
      decoder: this._decoder,
      latency: null,
      bytesRead: null,
      bytesTotal: null,
      dlRate: null,
      abCreated: 0,
      abEnded: 0,
      abRemaining: 0,
      skips: 0,
      error: null
    });

    this._audio.start();

    this._onStateChange('started');
    this._onStateChange('playing');
  }

  pause() {
    // Immediate UI feedback; AudioStreamPlayer reconciles when the context
    // suspension promise settles and freezes every pipeline stage.
    this._ui.setState({ playState: 'paused' });
    this._audio.pause();
    this._onStateChange('paused');
  }

  resume() {
    this._ui.setState({ playState: 'playing' });
    this._audio.resume();
    this._onStateChange('playing');
  }

  reset() {
    // Stops download + decoder worker + scheduled sources + audio context and
    // drops all session callbacks before the UI returns to its initial state.
    this._audio.close();
    this._ui.setState({
      playState: 'init',
      mime: this._mime,
      codec: this._codec,
      latency: null,
      bytesRead: null,
      bytesTotal: null,
      dlRate: null,
      abCreated: null,
      abEnded: null,
      abRemaining: null,
      error: null,
      readBuffer: null,
      decoder: null,
      skips: null,
    });
    this._onStateChange('reset');
  }
}
