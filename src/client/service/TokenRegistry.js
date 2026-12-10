/**
 * Tracks asynchronous loading "generations" and the object URLs they own.
 *
 * Every time a new video source starts loading, a new generation token is
 * issued. Asynchronous results (converted subtitles, remote URL probes...) are
 * tagged with the token of the batch they belong to and can only be committed
 * while that generation is still current, so stale results from a previous
 * video can never land on the new one.
 *
 * Object URLs created for a generation (local video and subtitle blobs) are
 * revoked as soon as the generation is superseded, which keeps memory flat no
 * matter how many sources are switched through.
 */
export default class TokenRegistry {
    constructor() {
        this.generation = 0;
        this.resources = new Map();
    }

    /**
     * Open a new generation, revoking every resource owned by previous ones.
     *
     * @return {Number} The new generation token.
     */
    next() {
        this.revoke();
        this.generation += 1;

        return this.generation;
    }

    /**
     * @return {Number} The currently active generation token.
     */
    current() {
        return this.generation;
    }

    /**
     * Whether the given token still identifies the active generation.
     *
     * @param {Number} token
     *
     * @return {Boolean}
     */
    isCurrent(token) {
        return token === this.generation;
    }

    /**
     * Register an object URL so it is revoked when the generation ends.
     *
     * @param {Number} token Generation the resource belongs to.
     * @param {String} url   Object URL created with URL.createObjectURL.
     *
     * @return {String} The registered url.
     */
    track(token, url) {
        if (!this.resources.has(token)) {
            this.resources.set(token, new Set());
        }

        this.resources.get(token).add(url);

        return url;
    }

    /**
     * Revoke all object URLs owned by generations older than the given token
     * (or every tracked generation when no token is provided).
     *
     * @param {Number|null} keepToken Generation whose resources must be kept.
     */
    revoke(keepToken = null) {
        for (const [token, urls] of this.resources) {
            if (keepToken !== null && token >= keepToken) {
                continue;
            }

            urls.forEach(url => URL.revokeObjectURL(url));
            this.resources.delete(token);
        }
    }
}
