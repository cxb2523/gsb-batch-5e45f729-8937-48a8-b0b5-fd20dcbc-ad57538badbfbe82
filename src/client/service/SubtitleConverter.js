import GetRequest from '@client/http/GetRequest';

export default class SubtitleConverter {
    static CONTENT_REPLACER = [
        /(\d{2}:\d{2}:\d{2}),(\d{3} --> \d{2}:\d{2}:\d{2}),(\d{3})/gi,
        '$1.$2.$3',
    ];

    static FILENAME_REPLACER = [
        /^(.+)\.srt$/ig,
        '$1.vtt',
    ];

    /**
     * Convert a local SRT file into a VTT File.
     *
     * @param {File} file
     * @param {Function} onSuccess Receives the converted VTT File.
     * @param {Function} onError   Receives the read/convert error.
     */
    srtFileToVttFile(file, onSuccess, onError) {
        this.readFromFile(
            file,
            content => this.handleResult(() => this.convertToVtt(content, file.name), onSuccess, onError),
            onError
        );
    }

    /**
     * Convert a remote SRT url into a VTT File.
     *
     * @param {String} url
     * @param {Function} onSuccess Receives the converted VTT File.
     * @param {Function} onError   Receives the request/convert error.
     */
    srtUrlToVttFile(url, onSuccess, onError) {
        new GetRequest(
            url,
            content => this.handleResult(() => this.convertToVtt(content, url), onSuccess, onError),
            onError
        );
    }

    handleResult(convert, onSuccess, onError) {
        try {
            onSuccess(convert());
        } catch (error) {
            onError(error);
        }
    }

    convertToVtt(content, filename) {
        const { CONTENT_REPLACER, FILENAME_REPLACER } = this.constructor;
        const lines = ['WEBVTT\n\n', content.replace(...CONTENT_REPLACER)];
        const name = filename.replace(...FILENAME_REPLACER);

        return new File(lines, name, { type: 'text/vtt' });
    }

    readFromFile(file, success, failure) {
        const reader = new FileReader();

        reader.addEventListener('error', () => failure(reader.error));
        reader.addEventListener('load', () => success(reader.result));

        reader.readAsText(file);
    }
}
