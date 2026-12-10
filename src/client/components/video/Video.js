import { Component } from 'react';
import PropTypes from 'prop-types';
import Subtitles from '@client/components/Subtitles';

export default class Video extends Component {
    static propTypes = {
        src: PropTypes.string.isRequired,
        name: PropTypes.string,
        generation: PropTypes.number.isRequired,
        playing: PropTypes.bool.isRequired,
        time: PropTypes.number.isRequired,
        authorized: PropTypes.bool.isRequired,
        loaded: PropTypes.bool.isRequired,
        setDuration: PropTypes.func.isRequired,
        setLoaded: PropTypes.func.isRequired,
        setAuthorized: PropTypes.func.isRequired,
        videoError: PropTypes.func.isRequired,
        clearError: PropTypes.func.isRequired,
        end: PropTypes.func.isRequired,
        onTimeUpdate: PropTypes.func.isRequired,
        onDurationChange: PropTypes.func.isRequired,
        onProgress: PropTypes.func.isRequired,
        onPlayed: PropTypes.func.isRequired,
        onPaused: PropTypes.func.isRequired,
        onEnded: PropTypes.func.isRequired,
        preload: PropTypes.string,
        volume: PropTypes.number.isRequired,
    };

    static defaultProps = {
        preload: 'auto',
        name: null,
    };

    constructor(props) {
        super(props);

        this.element = null;
        this.mounted = false;

        this.setElement = this.setElement.bind(this);
        this.play = this.play.bind(this);
        this.pause = this.pause.bind(this);
        this.onLoadStart = this.onLoadStart.bind(this);
        this.onCanPlay = this.onCanPlay.bind(this);
        this.onDurationChange = this.onDurationChange.bind(this);
        this.onNotAuthorized = this.onNotAuthorized.bind(this);
        this.onEnded = this.onEnded.bind(this);
        this.onAuthorized = this.onAuthorized.bind(this);
        this.onError = this.onError.bind(this);
    }

    get currentTime() { return parseFloat(this.element.currentTime.toFixed(3), 10); }
    get duration() { return parseFloat(this.element.duration.toFixed(3), 10); }
    get buffered() { return this.element.buffered; }

    componentDidMount() {
        this.mounted = true;
        // A fresh element means the previous video's "loaded" state cannot apply.
        this.props.setLoaded(false);
        this.props.clearError('video');
    }

    componentWillUnmount() {
        this.mounted = false;
    }

    componentDidUpdate(prevProps) {
        const { time, playing, volume } = this.props;

        if (!this.element) {
            return;
        }

        if (playing !== prevProps.playing) {
            playing ? this.play(time) : this.pause(time);
        } else if (time !== prevProps.time) {
            this.seek(time);
        }

        if (volume !== prevProps.volume) {
            this.element.volume = this.props.volume;
        }
    }

    setElement(element) {
        this.element = element;

        if (element) {
            this.element.volume = this.props.volume;
        }
    }

    play(time) {
        this.seek(time);

        let promise = null;

        try {
            promise = this.element.play();
        } catch (error) {
            this.onNotAuthorized(error);
        }

        if (promise) {
            promise.then(this.onAuthorized).catch(this.onNotAuthorized);
        } else {
            this.onAuthorized();
        }
    }

    pause(time) {
        this.element.pause();
        this.seek(time);
    }

    seek(time) {
        if (typeof time === 'number' && this.element) {
            this.element.currentTime = time;
        }
    }

    onAuthorized() {
        if (this.mounted && !this.props.authorized) {
            this.props.setAuthorized(true);
        }
    }

    onNotAuthorized(error) {
        if (this.mounted && error instanceof DOMException && error.name === 'NotAllowedError' && this.props.authorized) {
            this.props.setAuthorized(false);
        }
    }

    onLoadStart() {
        if (this.mounted && this.props.loaded) {
            this.props.setLoaded(false);
        }
    }

    onCanPlay() {
        if (!this.mounted || this.props.loaded) {
            return;
        }

        this.props.setLoaded(true);

        if (this.props.time > this.element.currentTime) {
            this.seek(this.props.time);
        }
    }

    onDurationChange() {
        if (!this.mounted) {
            return;
        }

        const duration = this.element.duration;

        if (Number.isFinite(duration)) {
            this.props.setDuration(duration);
            this.props.onDurationChange();
        }
    }

    onEnded() {
        if (!this.mounted) {
            return;
        }

        this.props.end();
        this.props.onEnded();
    }

    onError(event) {
        console.error(event);

        if (this.mounted) {
            this.props.setLoaded(false);
            this.props.videoError(this.props.name || this.props.src);
        }
    }

    render() {
        const { src, preload } = this.props;

        return (
            <video
                ref={this.setElement}
                src={src}
                preload={preload}
                onLoadStart={this.onLoadStart}
                onProgress={this.props.onProgress}
                onCanPlay={this.onCanPlay}
                onDurationChange={this.onDurationChange}
                onTimeUpdate={this.props.onTimeUpdate}
                onPlay={this.props.onPlayed}
                onPause={this.props.onPaused}
                onEnded={this.onEnded}
                onError={this.onError}
            >
                <Subtitles />
            </video>
        );
    }
}
