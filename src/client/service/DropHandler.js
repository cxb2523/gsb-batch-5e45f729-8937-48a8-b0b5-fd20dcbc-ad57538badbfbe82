import {
    loadVideoFromFile,
    loadVideoFromUrl,
    loadVideoFromYoutube,
    loadSubtitle,
    completeVideoFromFile,
    videoError,
    subtitleError,
} from '@client/store/player';
import HeadRequest from '@client/http/HeadRequest';
import TokenRegistry from '@client/service/TokenRegistry';

const FILENAME_MATCHER = /^\/?(.+)\.(\w+)$/i;

const VIDEO_MIME_TYPES = ['video/webm', 'video/mp4', 'video/quicktime'];
const VTT_MIME_TYPES = ['text/vtt'];
const SRT_MIME_TYPES = ['text/srt', 'application/x-subrip'];

export default class DropHandler {
    constructor(store, converter, youtube, registry = new TokenRegistry()) {
        this.store = store;
        this.converter = converter;
        this.youtube = youtube;
        this.registry = registry;

        this.onDragOver = this.onDragOver.bind(this);
        this.onDrop = this.onDrop.bind(this);
        this.onPaste = this.onPaste.bind(this);
        this.handleFile = this.handleFile.bind(this);
        this.handleText = this.handleText.bind(this);
        this.handleVideo = this.handleVideo.bind(this);
        this.handleSubtitle = this.handleSubtitle.bind(this);
    }

    start() {
        document.addEventListener('dragover', this.onDragOver);
        document.addEventListener('drop', this.onDrop);
        document.addEventListener('paste', this.onPaste);
    }

    onDragOver(event) {
        event.preventDefault();
    }

    onDrop(event) {
        event.preventDefault();

        const files = Array.from(event.dataTransfer.items || [])
            .filter(item => item.kind === 'file')
            .map(item => item.getAsFile())
            .filter(Boolean);

        if (!files.length) {
            return;
        }

        // A single drop is one atomic switch: all files share the same
        // generation token, and videos are committed before subtitles so the
        // subtitles land on the video they were dropped with.
        const token = this.beginGeneration();

        files.forEach(file => this.handleFile(file, token));
    }

    onPaste(event) {
        const content = (event.clipboardData || window.clipboardData).getData('text');

        content.split('\n').forEach(line => {
            const value = line.trim();

            if (value) {
                this.handleText(value);
            }
        });
    }

    /**
     * Start a new loading generation and return its token. The previous
     * generation's object URLs are revoked at this point.
     */
    beginGeneration() {
        return this.registry.next();
    }

    /**
     * Token of the generation currently represented in the store.
     */
    activeGeneration() {
        return this.store.getState().player.generation;
    }

    handleFile(file, explicitToken = null) {
        const { name, type } = file;
        const extension = this.getExtention(name);
        const token = explicitToken || this.registry.current();
        const isVideo = VIDEO_MIME_TYPES.includes(type) || extension === 'mkv';
        const isVtt = VTT_MIME_TYPES.includes(type) || extension === 'vtt';
        const isSrt = SRT_MIME_TYPES.includes(type) || extension === 'srt';

        if (!isVideo && !isVtt && !isSrt) {
            if (type) {
                console.info(`File type "${type}" not supported.`);
            }

            if (extension) {
                console.info(`File extension "${extension}" not supported.`);
            }

            return;
        }

        if (isVideo) {
            return this.handleVideo(file, token);
        }

        if (isVtt) {
            return this.handleSubtitle(file, token);
        }

        return this.handleSrtSubtitle(file, token);
    }

    handleVideo(file, token = this.registry.current()) {
        const { player } = this.store.getState();
        const isFileFromServer = player.source === 'file' && player.fromServer;
        const action = isFileFromServer ? completeVideoFromFile : loadVideoFromFile;
        const url = this.registry.track(token, URL.createObjectURL(file));

        this.store.dispatch(action(url, file.name, file.type, token));
    }

    handleSubtitle(file, token = this.registry.current()) {
        const url = this.registry.track(token, URL.createObjectURL(file));

        this.dispatchSubtitle(url, file.name, token);
    }

    handleSrtSubtitle(file, token = this.registry.current()) {
        this.converter.srtFileToVttFile(
            file,
            vtt => {
                if (!this.registry.isCurrent(token)) {
                    return;
                }

                const url = this.registry.track(token, URL.createObjectURL(vtt));

                this.dispatchSubtitle(url, vtt.name, token);
            },
            error => this.dispatchSubtitleError(file.name, error, token)
        );
    }

    handleVideoUrl(url, name, type, token) {
        if (!this.registry.isCurrent(token)) {
            return;
        }

        this.store.dispatch(loadVideoFromUrl(url, name, type, token));
    }

    handleSubtitleUrl(url, name, type, token) {
        if (!this.registry.isCurrent(token)) {
            return;
        }

        this.dispatchSubtitle(url, name, token);
    }

    handleSrtSubtitleUrl(url, name, token) {
        this.converter.srtUrlToVttFile(
            url,
            vtt => {
                if (!this.registry.isCurrent(token)) {
                    return;
                }

                const objectUrl = this.registry.track(token, URL.createObjectURL(vtt));

                this.dispatchSubtitle(objectUrl, vtt.name, token);
            },
            error => this.dispatchSubtitleError(name, error, token)
        );
    }

    /**
     * Commit a subtitle only when it still belongs to the active video.
     */
    dispatchSubtitle(url, label, token) {
        if (!this.registry.isCurrent(token) || token !== this.activeGeneration()) {
            URL.revokeObjectURL(url);

            return;
        }

        this.store.dispatch(loadSubtitle(url, label, token));
    }

    dispatchSubtitleError(label, error, token) {
        console.error(error);

        if (!this.registry.isCurrent(token)) {
            return;
        }

        this.store.dispatch(subtitleError(label, error ? error.message : null));
    }

    handleText(value) {
        const id = this.youtube.getVideoId(value);

        if (id) {
            const token = this.beginGeneration();

            return this.store.dispatch(loadVideoFromYoutube(id, token));
        }

        const { href, pathname } = this.getUrl(value);

        if (href) {
            const token = this.beginGeneration();

            return new HeadRequest(href, ['Content-Type', 'Content-Length'], ([type]) => {
                if (!this.registry.isCurrent(token)) {
                    return;
                }

                const extension = this.getExtention(pathname);
                const isVideo = VIDEO_MIME_TYPES.includes(type) || extension === 'mkv';
                const isVtt = VTT_MIME_TYPES.includes(type) || extension === 'vtt';
                const isSrt = SRT_MIME_TYPES.includes(type) || extension === 'srt';

                if (isVideo) {
                    return this.handleVideoUrl(href, pathname, type, token);
                }

                if (isVtt) {
                    return this.handleSubtitleUrl(href, pathname, type, token);
                }

                if (isSrt) {
                    return this.handleSrtSubtitleUrl(href, pathname, token);
                }

                console.info(`Url "${value}" of type "${type}" not supported.`);
            }, error => this.dispatchVideoError(pathname || href, error, token));
        }
    }

    dispatchVideoError(label, error, token) {
        console.error(error);

        if (!this.registry.isCurrent(token)) {
            return;
        }

        this.store.dispatch(videoError(label, error ? error.message : null));
    }

    getExtention(filename) {
        const matches = filename.match(FILENAME_MATCHER);

        if (!matches) {
            return null;
        }

        return matches[2];
    }

    getUrl(value) {
        try {
            return new URL(value);
        } catch (error) {
            return {};
        }
    }
}
