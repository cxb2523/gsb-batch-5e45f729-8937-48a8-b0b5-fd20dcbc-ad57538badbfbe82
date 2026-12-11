const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { test } = require('node:test');
const { io } = require('socket.io-client');

function nextEvent(emitter, name) {
    return once(emitter, name, { signal: AbortSignal.timeout(4000) });
}

async function startServer(t) {
    const server = spawn(process.execPath, ['server.js'], {
        cwd: __dirname,
        env: { ...process.env, PORT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(server, 'exit');
    t.after(async () => {
        if (server.exitCode === null && server.signalCode === null) {
            server.kill();
            await exited;
        }
    });

    const lines = createInterface({ input: server.stdout });
    const origin = await new Promise((resolve, reject) => {
        let output = '';
        const timeout = setTimeout(() => {
            reject(new Error(`Timed out waiting for the server:\n${output}`));
        }, 4000);
        function onLine(line) {
            output += line + '\n';
            const match = /Server listening on port (\d+)/.exec(line);
            if (match) {
                lines.off('line', onLine);
                clearTimeout(timeout);
                resolve(`http://127.0.0.1:${match[1]}`);
            }
        }
        lines.on('line', onLine);
        server.stderr.on('data', (chunk) => { output += chunk; });
        server.once('error', (error) => {
            clearTimeout(timeout);
            reject(error);
        });
        server.once('exit', (code) => {
            clearTimeout(timeout);
            reject(new Error(`Server exited with code ${code}:\n${output}`));
        });
    });
    return { origin, lines };
}

async function waitForDisconnect(lines, socketId) {
    const signal = AbortSignal.timeout(4000);
    for (;;) {
        const [line] = await once(lines, 'line', { signal });
        if (line.startsWith(socketId + ' disconnected:')) {
            return;
        }
    }
}

async function connect(t, origin, transport = 'polling') {
    const socket = io(origin, {
        autoConnect: false,
        reconnection: false,
        transports: [transport],
    });
    t.after(() => socket.disconnect());
    const connected = nextEvent(socket, 'connect');
    socket.connect();
    await connected;
    return socket;
}

async function join(socket, room, username) {
    assert.equal(await socket.timeout(4000).emitWithAck('new user', username), true);
    const users = nextEvent(socket, 'get users');
    socket.emit('new room', room);
    return (await users)[0];
}

test('serves the app and keeps playback room state through a host handoff', async (t) => {
    const { origin, lines } = await startServer(t);
    const home = await fetch(origin);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Vynchronize/);
    const clientScript = await fetch(origin + '/socket.io/socket.io.js');
    assert.equal(clientScript.status, 200);
    assert.match(await clientScript.text(), /Socket\.IO v4\./);

    const host = await connect(t, origin, 'websocket');
    const guest = await connect(t, origin);
    const hostAssigned = nextEvent(host, 'setHost');
    assert.deepEqual(await join(host, 'runtime-test', 'Host'), ['Host']);
    await hostAssigned;
    assert.deepEqual(await join(guest, 'runtime-test', 'Guest'), ['Host', 'Guest']);

    const played = nextEvent(guest, 'justPlay');
    host.emit('play other', { room: 'runtime-test' });
    await played;

    host.on('get title', ({ videoId }, reply) => reply({ videoId, title: 'Queued video' }));
    const queueUpdated = nextEvent(guest, 'get vidlist');
    host.emit('enqueue video', { videoId: 'M7lc1UVf-VE', user: 'Host' });
    assert.deepEqual((await queueUpdated)[0].vidlist.yt, [
        { videoId: 'M7lc1UVf-VE', title: 'Queued video' },
    ]);
    assert.deepEqual(await guest.timeout(4000).emitWithAck('play next', {}), {
        videoId: 'M7lc1UVf-VE',
    });

    const changedVideo = nextEvent(guest, 'changeVideoClient');
    host.emit('change video', { room: 'runtime-test', videoId: 'aqz-KE-bpKQ', time: 0 });
    assert.deepEqual((await changedVideo)[0], { videoId: 'aqz-KE-bpKQ' });

    const autoHost = nextEvent(guest, 'autoHost');
    const usersUpdated = nextEvent(guest, 'get users');
    host.disconnect();
    assert.deepEqual((await autoHost)[0], { roomnum: 'runtime-test' });
    assert.deepEqual((await usersUpdated)[0], ['Guest']);
    const hostChanged = nextEvent(guest, 'setHost');
    guest.emit('change host', { room: 'runtime-test' });
    await hostChanged;
    assert.equal(await guest.timeout(4000).emitWithAck('get video'), 'aqz-KE-bpKQ');

    const guestDisconnected = waitForDisconnect(lines, guest.id);
    guest.disconnect();
    await guestDisconnected;
    const newcomer = await connect(t, origin);
    const newHost = nextEvent(newcomer, 'setHost');
    assert.deepEqual(await join(newcomer, 'runtime-test', 'Newcomer'), ['Newcomer']);
    await newHost;
});

test('player switch hands off state and keeps per-player queues separate', async (t) => {
    const { origin } = await startServer(t);
    const host = await connect(t, origin, 'websocket');
    await join(host, 'switch-test', 'Host');

    // Queue a YouTube video while on the YouTube player
    host.on('get title', ({ videoId }, reply) => reply({ videoId, title: 'YT video' }));
    let vidlist = nextEvent(host, 'get vidlist');
    host.emit('enqueue video', { videoId: 'yt-1', user: 'Host' });
    assert.deepEqual((await vidlist)[0].vidlist.yt, [{ videoId: 'yt-1', title: 'YT video' }]);

    // Switch the room to Vimeo: state must update before anything else reacts
    const created = nextEvent(host, 'createVimeo');
    const switchedList = nextEvent(host, 'get vidlist');
    host.emit('change player', { room: 'switch-test', playerId: 2 });
    await created;
    assert.equal((await switchedList)[0].currPlayer, 2);

    // Enqueue a Vimeo video; it must land in the Vimeo queue only
    vidlist = nextEvent(host, 'get vidlist');
    host.emit('enqueue video', { videoId: 'vimeo-1', user: 'Host' });
    const [vimeoList] = await vidlist;
    assert.deepEqual(vimeoList.vidlist.vimeo, [{ videoId: 'vimeo-1', title: '' }]);
    assert.deepEqual(vimeoList.vidlist.yt, [{ videoId: 'yt-1', title: 'YT video' }]);

    // Play next draws from the Vimeo queue, then reports an explicit empty result
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'vimeo-1' });
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'QUEUE IS EMPTY' });

    // Change the Vimeo video so the room tracks it as current
    host.emit('change video', { room: 'switch-test', videoId: 'vimeo-9', time: 0 });
    assert.equal(await host.timeout(4000).emitWithAck('get video'), 'vimeo-9');

    // A late joiner must see the Vimeo player with the room's current Vimeo video
    const guest = await connect(t, origin);
    assert.equal(await guest.timeout(4000).emitWithAck('new user', 'Guest'), true);
    const guestCreated = nextEvent(guest, 'createVimeo');
    const guestVideo = nextEvent(guest, 'changeVideoClient');
    guest.emit('new room', 'switch-test');
    await guestCreated;
    assert.deepEqual((await guestVideo)[0], { videoId: 'vimeo-9' });

    // Switch back to YouTube: its queue survived the Vimeo detour
    const backToYt = nextEvent(host, 'createYoutube');
    host.emit('change player', { room: 'switch-test', playerId: 0 });
    await backToYt;
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'yt-1' });
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'QUEUE IS EMPTY' });

    // play at returns the video id and removes only that entry
    host.emit('enqueue video', { videoId: 'yt-a', user: 'Host' });
    host.emit('enqueue video', { videoId: 'yt-b', user: 'Host' });
    const queued = new Promise((resolve) => {
        function onList(data) {
            if (data.vidlist.yt.length === 2) {
                host.off('get vidlist', onList);
                resolve(data);
            }
        }
        host.on('get vidlist', onList);
    });
    assert.equal((await queued).vidlist.yt.length, 2);
    assert.deepEqual(await host.timeout(4000).emitWithAck('play at', { idx: 1 }), { videoId: 'yt-b' });
    // Out-of-range indexes are a no-op, not a crash
    assert.deepEqual(await host.timeout(4000).emitWithAck('play at', { idx: 5 }), { videoId: '' });
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'yt-a' });

    // Emptying the YouTube queue leaves the other players' queues alone
    host.emit('change player', { room: 'switch-test', playerId: 1 });
    host.emit('enqueue video', { videoId: 'dm-1', user: 'Host' });
    const dmQueued = new Promise((resolve) => {
        function onList(data) {
            if (data.vidlist.dm.length === 1) {
                host.off('get vidlist', onList);
                resolve(data);
            }
        }
        host.on('get vidlist', onList);
    });
    await dmQueued;
    host.emit('change player', { room: 'switch-test', playerId: 0 });
    host.emit('empty queue', { room: 'switch-test' });
    const emptied = new Promise((resolve) => {
        function onList(data) {
            if (data.currPlayer === 0 && data.vidlist.yt.length === 0) {
                host.off('get vidlist', onList);
                resolve(data);
            }
        }
        host.on('get vidlist', onList);
    });
    assert.deepEqual((await emptied).vidlist.dm, [{ videoId: 'dm-1', title: '' }]);

    // A socket that never joined a room still gets a explicit empty result
    const stranger = await connect(t, origin);
    assert.deepEqual(await stranger.timeout(4000).emitWithAck('play next', {}), {
        videoId: 'QUEUE IS EMPTY',
    });
});

test('room state is released after the last member leaves', async (t) => {
    const { origin, lines } = await startServer(t);
    const host = await connect(t, origin, 'websocket');
    await join(host, 'ephemeral-test', 'Host');

    // Dirty the room: switch player and change the video
    host.emit('change player', { room: 'ephemeral-test', playerId: 3 });
    host.emit('change video', { room: 'ephemeral-test', videoId: 'http://example.com/v.mp4', time: 0 });
    assert.equal(await host.timeout(4000).emitWithAck('get video'), 'http://example.com/v.mp4');

    const hostGone = waitForDisconnect(lines, host.id);
    host.disconnect();
    await hostGone;

    // Rejoining the same room name starts from a clean default state
    const newcomer = await connect(t, origin);
    const newHost = nextEvent(newcomer, 'setHost');
    await join(newcomer, 'ephemeral-test', 'Newcomer');
    await newHost;
    assert.equal(await newcomer.timeout(4000).emitWithAck('get video'), 'M7lc1UVf-VE');
    assert.deepEqual(await newcomer.timeout(4000).emitWithAck('play next', {}), {
        videoId: 'QUEUE IS EMPTY',
    });
});

test('rapid player switches and enqueues stay consistent', async (t) => {
    const { origin } = await startServer(t);
    const host = await connect(t, origin, 'websocket');
    await join(host, 'rapid-test', 'Host');
    host.on('get title', ({ videoId }, reply) => reply({ videoId, title: 'T:' + videoId }));

    // Fire a burst of switches; the final one (Vimeo) must win
    for (const playerId of [1, 2, 3, 0, 2]) {
        host.emit('change player', { room: 'rapid-test', playerId });
    }
    host.emit('enqueue video', { videoId: 'rapid-vimeo', user: 'Host' });
    const vimeoQueued = new Promise((resolve) => {
        function onList(data) {
            if (data.currPlayer === 2 && data.vidlist.vimeo.length === 1) {
                host.off('get vidlist', onList);
                resolve(data);
            }
        }
        host.on('get vidlist', onList);
    });
    const list = await vimeoQueued;
    assert.deepEqual(list.vidlist.vimeo, [{ videoId: 'rapid-vimeo', title: '' }]);
    assert.deepEqual(list.vidlist.yt, []);
    assert.deepEqual(list.vidlist.dm, []);
    assert.deepEqual(list.vidlist.html5, []);
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'rapid-vimeo' });

    // Rapid-fire YouTube enqueues all land in order in the YouTube queue
    host.emit('change player', { room: 'rapid-test', playerId: 0 });
    host.emit('enqueue video', { videoId: 'r1', user: 'Host' });
    host.emit('enqueue video', { videoId: 'r2', user: 'Host' });
    host.emit('enqueue video', { videoId: 'r3', user: 'Host' });
    const ytQueued = new Promise((resolve) => {
        function onList(data) {
            if (data.vidlist.yt.length === 3) {
                host.off('get vidlist', onList);
                resolve(data);
            }
        }
        host.on('get vidlist', onList);
    });
    assert.deepEqual((await ytQueued).vidlist.yt, [
        { videoId: 'r1', title: 'T:r1' },
        { videoId: 'r2', title: 'T:r2' },
        { videoId: 'r3', title: 'T:r3' },
    ]);
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'r1' });
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'r2' });
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'r3' });
    assert.deepEqual(await host.timeout(4000).emitWithAck('play next', {}), { videoId: 'QUEUE IS EMPTY' });
});
