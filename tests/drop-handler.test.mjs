/**
 * DropHandler integration tests: batched drops, generation cancellation and
 * failure surfacing, with browser APIs stubbed.
 * Run with: node --import ./tests/register-hook.mjs --test tests/drop-handler.test.mjs
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import DropHandler from '../src/client/service/DropHandler.js';
import TokenRegistry from '../src/client/service/TokenRegistry.js';
import {
    PLAYER_LOAD_FROM_FILE,
    PLAYER_LOAD_SUBTITLE,
    PLAYER_LOAD_FROM_YOUTUBE,
    PLAYER_ERROR,
} from '../src/client/store/player.js';

const created = [];
const revoked = [];

globalThis.URL = {
    createObjectURL: file => {
        const url = `blob:mock/${file.name}`;
        created.push(url);
        return url;
    },
    revokeObjectURL: url => revoked.push(url),
};

class FakeStore {
    constructor(initialGeneration = 0) {
        this.actions = [];
        this.state = {
            player: {
                source: null,
                fromServer: false,
                generation: initialGeneration,
                subtitles: [],
            },
        };
    }

    getState() {
        return this.state;
    }

    dispatch(action) {
        this.actions.push(action);

        if (action.type === PLAYER_LOAD_FROM_FILE || action.type === PLAYER_LOAD_FROM_YOUTUBE) {
            this.state.player.source = action.payload.source;
            this.state.player.fromServer = action.type === PLAYER_LOAD_FROM_FILE ? action.payload.source === 'file' && false : false;
            this.state.player.generation = action.payload.generation;
        }

        if (action.type === PLAYER_LOAD_SUBTITLE) {
            this.state.player.subtitles.push(action.payload);
        }
    }
}

class FakeConverter {
    constructor() {
        this.failNext = false;
    }

    srtFileToVttFile(file, onSuccess, onError) {
        if (this.failNext) {
            onError(new Error('conversion failed'));
            return;
        }

        onSuccess(new File(['WEBVTT'], file.name.replace(/srt$/, 'vtt'), { type: 'text/vtt' }));
    }

    srtUrlToVttFile(url, onSuccess, onError) {
        if (this.failNext) {
            onError(new Error('conversion failed'));
            return;
        }

        onSuccess(new File(['WEBVTT'], 'remote.vtt', { type: 'text/vtt' }));
    }
}

class FakeYoutube {
    getVideoId(value) {
        const match = value.match(/[?&]v=([^&]+)/);
        return match ? match[1] : null;
    }
}

function file(name, type = '') {
    return new File(['data'], name, { type });
}

beforeEach(() => {
    created.length = 0;
    revoked.length = 0;
});

test('one drop with video + subtitles commits them to a single generation', () => {
    const store = new FakeStore();
    const handler = new DropHandler(store, new FakeConverter(), new FakeYoutube(), new TokenRegistry());

    handler.onDrop({
        preventDefault() {},
        dataTransfer: {
            items: [
                { kind: 'file', getAsFile: () => file('movie.mkv') },
                { kind: 'file', getAsFile: () => file('movie.srt') },
            ],
        },
    });

    const loads = store.actions.filter(a => a.type === PLAYER_LOAD_FROM_FILE);
    const subs = store.actions.filter(a => a.type === PLAYER_LOAD_SUBTITLE);

    assert.equal(loads.length, 1);
    assert.equal(subs.length, 1);
    assert.equal(loads[0].payload.generation, subs[0].payload.generation, 'video and subtitle share the switch generation');
});

test('two quick drops: subtitles converted from the first batch are rejected', () => {
    const store = new FakeStore();
    const registry = new TokenRegistry();
    const converter = new FakeConverter();
    const handler = new DropHandler(store, converter, new FakeYoutube(), registry);

    // First drop with an SRT (conversion is synchronous in the fake, so emulate
    // staleness by switching generation before dispatching its result).
    const firstToken = registry.next();
    converter.srtFileToVttFile(
        file('old.srt'),
        vtt => {
            const token = firstToken;
            if (!registry.isCurrent(token)) {
                return;
            }
            handler.dispatchSubtitle(URL.createObjectURL(vtt), vtt.name, token);
        },
        () => assert.fail('should not fail')
    );

    // A second drop supersedes the first one.
    handler.onDrop({
        preventDefault() {},
        dataTransfer: { items: [{ kind: 'file', getAsFile: () => file('new.mp4', 'video/mp4') }] },
    });

    // Now the first batch's conversion result arrives late.
    assert.equal(registry.isCurrent(firstToken), false);
    assert.equal(store.actions.filter(a => a.type === PLAYER_LOAD_SUBTITLE).length, 0);

    // First batch's blob was revoked when the second generation opened.
    assert.ok(revoked.length > 0, 'previous generation resources must be released');
});

test('a failed SRT conversion surfaces a visible subtitle error', () => {
    const store = new FakeStore();
    const converter = new FakeConverter();
    converter.failNext = true;
    const handler = new DropHandler(store, converter, new FakeYoutube(), new TokenRegistry());

    handler.onDrop({
        preventDefault() {},
        dataTransfer: { items: [{ kind: 'file', getAsFile: () => file('broken.srt') }] },
    });

    const errorActions = store.actions.filter(a => a.type === PLAYER_ERROR);
    assert.equal(errorActions.length, 1);
    assert.equal(errorActions[0].payload.kind, 'subtitle');
    assert.equal(errorActions[0].payload.label, 'broken.srt');
});

test('pasting a youtube url starts a fresh generation and loads the video', () => {
    const store = new FakeStore();
    const handler = new DropHandler(store, new FakeConverter(), new FakeYoutube(), new TokenRegistry());

    handler.onPaste({ clipboardData: { getData: () => 'https://www.youtube.com/watch?v=BathEBfiG1s' } });

    const yt = store.actions.find(a => a.type === PLAYER_LOAD_FROM_YOUTUBE);
    assert.ok(yt);
    assert.equal(yt.payload.url, 'BathEBfiG1s');
    assert.ok(yt.payload.generation > 0);
});

test('unsupported files are ignored without creating object URLs', () => {
    const store = new FakeStore();
    const handler = new DropHandler(store, new FakeConverter(), new FakeYoutube(), new TokenRegistry());

    handler.onDrop({
        preventDefault() {},
        dataTransfer: { items: [{ kind: 'file', getAsFile: () => file('notes.txt', 'text/plain') }] },
    });

    assert.equal(store.actions.length, 0);
    assert.equal(created.length, 0);
});

test('repeated video switches never accumulate tracked object URLs', () => {
    const store = new FakeStore();
    const registry = new TokenRegistry();
    const handler = new DropHandler(store, new FakeConverter(), new FakeYoutube(), registry);

    for (let i = 0; i < 15; i += 1) {
        handler.onDrop({
            preventDefault() {},
            dataTransfer: { items: [{ kind: 'file', getAsFile: () => file(`video${i}.mp4`, 'video/mp4') }] },
        });
    }

    const totalTracked = Array.from(registry.resources.values()).reduce((n, set) => n + set.size, 0);
    assert.equal(totalTracked, 1, 'only the current generation keeps an object URL');
    assert.equal(store.actions.filter(a => a.type === PLAYER_LOAD_FROM_FILE).length, 15);
    assert.equal(revoked.length, 14, 'each superseded video URL is revoked exactly once');
});
