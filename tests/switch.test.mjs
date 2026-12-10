/**
 * Standalone behavioral tests for the clean video-switching logic.
 * Run with: node --test tests/switch.test.mjs
 *
 * These import the raw reducer and registry directly (no webpack alias layer)
 * and exercise the exact scenarios from the issue: stale subtitles, batched
 * drops, generation cancellation, error state and resource revocation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'redux';

import player, {
    loadVideoFromFile,
    loadVideoFromYoutube,
    loadVideoFromServer,
    loadSubtitle,
    completeVideoFromFile,
    setDuration,
    setLoaded,
    play,
    seek,
    videoError,
    subtitleError,
    clearError,
} from '../src/client/store/player.js';
import TokenRegistry from '../src/client/service/TokenRegistry.js';

// Minimal browser globals used by TokenRegistry when a URL impl is provided.
const revoked = [];
globalThis.URL = {
    createObjectURL: file => `blob:mock/${file.name}`,
    revokeObjectURL: url => revoked.push(url),
};

function freshStore() {
    return createStore(player);
}

test('loading a new video clears subtitles, duration, progress and loaded state', () => {
    const store = freshStore();
    const first = 1;

    store.dispatch(loadVideoFromFile('blob:1', 'a.mp4', 'video/mp4', first));
    store.dispatch(loadSubtitle('blob:sub1', 'a.vtt', first));
    store.dispatch(setDuration(120));
    store.dispatch(setLoaded(true));
    store.dispatch(play(42));

    assert.equal(store.getState().subtitles.length, 1);
    assert.equal(store.getState().duration, 120);
    assert.equal(store.getState().loaded, true);
    assert.equal(store.getState().time, 42);

    const second = 2;
    store.dispatch(loadVideoFromFile('blob:2', 'b.mp4', 'video/mp4', second));

    const state = store.getState();
    assert.deepEqual(state.subtitles, [], 'old subtitles must be gone');
    assert.equal(state.duration, null, 'old duration must be cleared');
    assert.equal(state.loaded, false, 'loaded status must be reset');
    assert.equal(state.playing, false, 'playback must be stopped');
    assert.equal(state.time, 0, 'progress must be reset');
    assert.equal(state.generation, second);
    assert.equal(state.videoError, null);
    assert.equal(state.subtitleError, null);
});

test('a subtitle from a previous generation cannot attach to the new video', () => {
    const store = freshStore();

    store.dispatch(loadVideoFromFile('blob:1', 'a.mp4', 'video/mp4', 1));
    store.dispatch(loadSubtitle('blob:sub1', 'a.vtt', 1));
    store.dispatch(loadVideoFromFile('blob:2', 'b.mp4', 'video/mp4', 2));

    // Late-arriving result of the first video's async SRT conversion.
    store.dispatch(loadSubtitle('blob:stale', 'stale.vtt', 1));

    assert.equal(store.getState().subtitles.length, 0, 'stale subtitle must be rejected');

    // Current-generation subtitle is accepted.
    store.dispatch(loadSubtitle('blob:sub2', 'b.vtt', 2));
    assert.equal(store.getState().subtitles.length, 1);
    assert.equal(store.getState().subtitles[0].url, 'blob:sub2');
});

test('subtitles dropped in the same batch as a video land on that same generation', () => {
    const store = freshStore();
    const registry = new TokenRegistry();

    // Simulate one drop event: token opened once, video then subtitle share it.
    const token = registry.next();
    const videoUrl = registry.track(token, URL.createObjectURL({ name: 'movie.mkv' }));
    const subUrl = registry.track(token, URL.createObjectURL({ name: 'movie.srt' }));

    store.dispatch(loadVideoFromFile(videoUrl, 'movie.mkv', '', token));
    store.dispatch(loadSubtitle(subUrl, 'movie.vtt', token));

    const state = store.getState();
    assert.equal(state.generation, token);
    assert.equal(state.subtitles.length, 1);
    assert.equal(state.subtitles[0].generation, token);
});

test('a superseded file completion never resurrects the old video', () => {
    const store = freshStore();

    // Remote file placeholder (waiting for local drop).
    store.dispatch(loadVideoFromServer('file', 'remote.mkv', null, 1));
    // User switches to a different local video before dropping the remote file.
    store.dispatch(loadVideoFromFile('blob:new', 'new.mp4', 'video/mp4', 2));
    // The remote file drop completes late.
    store.dispatch(completeVideoFromFile('blob:old', 'remote.mkv', 'video/x-matroska', 1));

    const state = store.getState();
    assert.equal(state.url, 'blob:new', 'current video must remain the new one');
    assert.equal(state.generation, 2);
});

test('a same-generation file completion resets playback and duration', () => {
    const store = freshStore();

    store.dispatch(loadVideoFromServer('file', 'remote.mkv', null, 1));
    store.dispatch(setLoaded(true));
    store.dispatch(play(30));
    store.dispatch(completeVideoFromFile('blob:filled', 'remote.mkv', 'video/x-matroska', 1));

    const state = store.getState();
    assert.equal(state.url, 'blob:filled');
    assert.equal(state.loaded, false);
    assert.equal(state.playing, false);
    assert.equal(state.time, 0);
    assert.equal(state.duration, null);
});

test('conversion and video failures produce visible error state, not a half-loaded UI', () => {
    const store = freshStore();
    store.dispatch(loadVideoFromFile('blob:1', 'a.mp4', 'video/mp4', 1));
    store.dispatch(setLoaded(true));

    store.dispatch(subtitleError('bad.srt', 'Invalid format'));
    assert.deepEqual(store.getState().subtitleError, { label: 'bad.srt', message: 'Invalid format' });

    store.dispatch(videoError('a.mp4', 'MEDIA_ERR_SRC_NOT_SUPPORTED'));
    assert.equal(store.getState().loaded, false, 'a failed video cannot stay marked loaded');
    assert.deepEqual(store.getState().videoError, { label: 'a.mp4', message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' });

    store.dispatch(clearError('subtitle'));
    assert.equal(store.getState().subtitleError, null);
    assert.ok(store.getState().videoError, 'video error must remain until dismissed');

    // Starting a new source clears both errors.
    store.dispatch(loadVideoFromYoutube('xyz', 2));
    assert.equal(store.getState().videoError, null);
    assert.equal(store.getState().subtitleError, null);
});

test('TokenRegistry revokes every resource of superseded generations', () => {
    revoked.length = 0;
    const registry = new TokenRegistry();

    const t1 = registry.next();
    registry.track(t1, URL.createObjectURL({ name: 'v1' }));
    registry.track(t1, URL.createObjectURL({ name: 's1' }));

    const t2 = registry.next();
    assert.ok(revoked.includes('blob:mock/v1'));
    assert.ok(revoked.includes('blob:mock/s1'));
    assert.equal(registry.isCurrent(t1), false);
    assert.equal(registry.isCurrent(t2), true);

    registry.track(t2, URL.createObjectURL({ name: 'v2' }));
    const t3 = registry.next();
    assert.ok(revoked.includes('blob:mock/v2'));
    assert.equal(registry.isCurrent(t2), false);
    assert.equal(registry.isCurrent(t3), true);

    // After a dozen switches only the latest generation's resources remain.
    let last = t3;
    for (let i = 0; i < 10; i += 1) {
        last = registry.next();
        registry.track(last, URL.createObjectURL({ name: `v${i}` }));
    }

    const trackedTotal = Array.from(registry.resources.values()).reduce((n, set) => n + set.size, 0);
    assert.equal(trackedTotal, 1, 'no abandoned resources accumulate across switches');
});

test('playback controls after a switch always target the current generation', () => {
    const store = freshStore();

    store.dispatch(loadVideoFromFile('blob:1', 'a.mp4', 'video/mp4', 1));
    store.dispatch(setLoaded(true));
    store.dispatch(play(10));

    store.dispatch(loadVideoFromFile('blob:2', 'b.mp4', 'video/mp4', 2));
    store.dispatch(setLoaded(true));
    store.dispatch(seek(5));
    store.dispatch(play(5));

    const state = store.getState();
    assert.equal(state.url, 'blob:2');
    assert.equal(state.time, 5);
    assert.equal(state.playing, true);
    assert.deepEqual(state.subtitles, []);
});
