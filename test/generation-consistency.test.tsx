import {render, waitFor} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import KinescopePlayer from '../src/player';
import {flush, installMockApi, type MockPlayer} from './helpers';

const poster = (src: string) => ({src});
const chapters = (tag: string) => [{position: 0, title: `${tag}-intro`}];
const vtt = (lang: string) => [
	{label: lang, src: `https://example.com/${lang}.vtt`, srcLang: lang},
];
const bookmarks = (id: string) => [{id, time: 1, title: 'bookmark'}];
const cta = (text: string) => [
	{id: 'cta-1', title: text, button: {text: 'Action'}, trigger: {timePoints: [5]}},
];

function lastPlaylistPatch(player: MockPlayer): Record<string, unknown> | undefined {
	const calls = player.setPlaylistItemOptions.mock.calls;
	return calls.length > 0 ? (calls[calls.length - 1][0] as Record<string, unknown>) : undefined;
}

describe('A2: playlist parameters changed during creation reach the live player', () => {
	it('all non-create params changed while the latest creation is pending are delivered to it, never to old players', async () => {
		const api = installMockApi();
		const {rerender} = render(
			<KinescopePlayer
				videoId="v1"
				title="T1"
				subtitle="S1"
				poster={poster('p1')}
				chapters={chapters('c1')}
				vtt={vtt('en')}
				bookmarks={bookmarks('b1')}
				callToAction={cta('cta1')}
				drmAuthToken="drm1"
			/>,
		);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));

		/* Start a source switch; create #2 is pending and snapshotted the old values. */
		rerender(
			<KinescopePlayer
				videoId="v2"
				title="T1"
				subtitle="S1"
				poster={poster('p1')}
				chapters={chapters('c1')}
				vtt={vtt('en')}
				bookmarks={bookmarks('b1')}
				callToAction={cta('cta1')}
				drmAuthToken="drm1"
			/>,
		);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));

		/* Every incremental parameter changes while create #2 has not succeeded yet. */
		rerender(
			<KinescopePlayer
				videoId="v2"
				title="T2"
				subtitle="S2"
				poster={poster('p2')}
				chapters={chapters('c2')}
				vtt={vtt('de')}
				bookmarks={bookmarks('b2')}
				callToAction={cta('cta2')}
				drmAuthToken="drm2"
			/>,
		);
		await flush();

		api.pending[1].resolve();
		await flush(5);

		const live = api.pending[1].player;
		expect(api.pending[0].player.setPlaylistItemOptions).not.toHaveBeenCalled();
		expect(live.setPlaylistItemOptions).toHaveBeenCalled();

		const patch = lastPlaylistPatch(live)!;
		expect(patch.title).toBe('T2');
		expect(patch.subtitle).toBe('S2');
		expect(patch.poster).toEqual({src: 'p2'});
		expect(patch.chapters).toEqual([{position: 0, title: 'c2-intro'}]);
		expect(patch.vtt).toEqual([{label: 'de', src: 'https://example.com/de.vtt', srcLang: 'de'}]);
		expect(patch.bookmarks).toEqual([{id: 'b2', time: 1, title: 'bookmark'}]);
		expect(patch.cta).toEqual([
			{id: 'cta-1', title: 'cta2', button: {text: 'Action'}, trigger: {timePoints: [5]}},
		]);
		expect(patch.drm).toEqual({auth: {token: 'drm2'}});
	});

	it('rapid parameter changes while pending are coalesced to the latest values in order', async () => {
		const api = installMockApi();
		const {rerender} = render(<KinescopePlayer videoId="v1" title="a" poster={poster('a')} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));

		rerender(<KinescopePlayer videoId="v2" title="a" poster={poster('a')} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));

		rerender(<KinescopePlayer videoId="v2" title="b" poster={poster('b')} />);
		rerender(<KinescopePlayer videoId="v2" title="c" poster={poster('c')} />);
		rerender(<KinescopePlayer videoId="v2" title="d" poster={poster('d')} />);
		await flush();

		api.pending[1].resolve();
		await flush(5);

		const live = api.pending[1].player;
		expect(api.pending[0].player.setPlaylistItemOptions).not.toHaveBeenCalled();
		const patch = lastPlaylistPatch(live)!;
		expect(patch.title).toBe('d');
		expect(patch.poster).toEqual({src: 'd'});
	});

	it('parameter changes after the player is live are delivered to the current player', async () => {
		const api = installMockApi();
		const {rerender} = render(<KinescopePlayer videoId="v1" title="T1" />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
		api.pending[0].resolve();
		await flush();

		rerender(<KinescopePlayer videoId="v1" title="T2" />);
		await flush();
		expect(lastPlaylistPatch(api.pending[0].player)).toMatchObject({title: 'T2'});

		rerender(<KinescopePlayer videoId="v1" title="T3" />);
		await flush();
		const calls = api.pending[0].player.setPlaylistItemOptions.mock.calls;
		expect(calls).toHaveLength(2);
		expect(calls[1][0]).toMatchObject({title: 'T3'});
	});

	it('a muted change in the same commit as a source switch is born muted on the new player and never calls the old one', async () => {
		const api = installMockApi();
		const {rerender} = render(<KinescopePlayer videoId="v1" muted={false} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
		api.pending[0].resolve();
		await flush();
		expect(api.pending[0].player.mute).not.toHaveBeenCalled();

		rerender(<KinescopePlayer videoId="v2" muted={true} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));
		api.pending[1].resolve();
		await flush(5);

		expect(api.create.mock.calls[1][1].behavior.muted).toBe(true);
		expect(api.pending[0].player.mute).not.toHaveBeenCalled();
		expect(api.pending[1].player.mute).not.toHaveBeenCalled();
		expect(api.pending[1].player.unmute).not.toHaveBeenCalled();
	});

	it('a coalesced patch from an older creation window is discarded at the next switch and cannot overwrite newer create options', async () => {
		const api = installMockApi();
		const {rerender} = render(<KinescopePlayer videoId="v0" title="t0" />);
		await flush(2);
		expect(api.create).toHaveBeenCalledTimes(1);

		let video = 'v0';
		let title = 't0';
		for (let i = 1; i <= 19; i++) {
			if (i % 2 === 1) {
				/* title-only change while creations are pending */
				title = `t${i}`;
				rerender(<KinescopePlayer videoId={video} title={title} />);
			} else {
				video = `v${i}`;
				title = `t${i}`;
				rerender(<KinescopePlayer videoId={video} title={title} />);
			}
			await flush(2);
		}
		/* The last commit is a switch born with the newest title; no later title change. */
		rerender(<KinescopePlayer videoId="v20" title="t20" />);
		await flush(2);

		const lastIndex = api.pending.length - 1;
		expect(lastIndex).toBe(10);
		api.pending[lastIndex].resolve();
		await flush(10);

		const live = api.pending[lastIndex].player;
		const titleWrites = live.setPlaylistItemOptions.mock.calls
			.map((call: unknown[]) => (call[0] as {title?: string}).title)
			.filter((t): t is string => t !== undefined);
		/* The stale t19 slice must never be applied after the player was born with t20. */
		expect(titleWrites).not.toContain('t19');
		const effective =
			titleWrites[titleWrites.length - 1] ?? api.pending[lastIndex].options.playlist[0].title;
		expect(effective).toBe('t20');
	}, 15000);
});

describe('A1/A6: rapid switching stability', () => {
	it('10 consecutive video switches settle to exactly one latest player; stale players are destroyed; onInit fires once', async () => {
		const api = installMockApi();
		const onInit = vi.fn();
		const onInitError = vi.fn();
		const {rerender, container, unmount} = render(
			<KinescopePlayer videoId="v0" onInit={onInit} onInitError={onInitError} />,
		);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));

		for (let i = 1; i <= 10; i++) {
			rerender(<KinescopePlayer videoId={`v${i}`} onInit={onInit} onInitError={onInitError} />);
			await waitFor(() => expect(api.create).toHaveBeenCalledTimes(i + 1));
		}
		expect(api.create).toHaveBeenCalledTimes(11);
		expect(api.create.mock.calls[10][1].url).toBe('https://kinescope.io/embed/v10');

		/* Settle the latest creation first, then end stale creations with mixed success/failure. */
		api.pending[10].resolve();
		await flush();
		api.pending[0].reject(new Error('Container "p0" for the player is not found.'));
		for (let i = 1; i <= 9; i++) {
			api.pending[i].resolve();
		}
		await flush(6);

		const iframes = container.querySelectorAll('iframe');
		expect(iframes).toHaveLength(1);
		expect(iframes[0].id).toBe(api.pending[10].id);
		expect(container.querySelectorAll('[id^="__kinescope_player_"]')).toHaveLength(1);

		expect(onInitError).not.toHaveBeenCalled();
		expect(onInit).toHaveBeenCalledTimes(1);
		expect(onInit).toHaveBeenCalledWith({playerId: api.pending[10].id});

		/* Every stale creation that produced a player is destroyed exactly once. */
		for (let i = 1; i <= 9; i++) {
			expect(api.pending[i].player.destroy).toHaveBeenCalledTimes(1);
		}
		expect(api.pending[10].player.destroy).not.toHaveBeenCalled();

		/* Unmount destroys the surviving player exactly once. */
		unmount();
		await flush(5);
		expect(api.pending[10].player.destroy).toHaveBeenCalledTimes(1);
		for (let i = 0; i <= 10; i++) {
			expect(api.pending[i].player.destroy).toHaveBeenCalledTimes(i === 0 ? 0 : 1);
		}
	});

	it('switching with deferred resolutions repeatedly never grows the container count', async () => {
		const api = installMockApi();
		const {rerender, container} = render(<KinescopePlayer videoId="v0" />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));

		for (let round = 0; round < 5; round++) {
			const base = api.pending.length;
			rerender(<KinescopePlayer videoId={`r${round}-a`} />);
			await waitFor(() => expect(api.create).toHaveBeenCalledTimes(base + 1));
			rerender(<KinescopePlayer videoId={`r${round}-b`} />);
			await waitFor(() => expect(api.create).toHaveBeenCalledTimes(base + 2));

			/* Resolve the newest, drop the older ones as stale. */
			api.pending[base + 1].resolve();
			api.pending[base].resolve();
			await flush(4);

			expect(container.querySelectorAll('iframe')).toHaveLength(1);
		}
	});

	it('title/poster changed together with the video switch are part of the new create options and never reach the old player', async () => {
		const api = installMockApi();
		const {rerender} = render(<KinescopePlayer videoId="v1" title="T1" poster={poster('p1')} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
		api.pending[0].resolve();
		await flush();

		rerender(<KinescopePlayer videoId="v2" title="T2" poster={poster('p2')} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));
		expect(api.create.mock.calls[1][1].playlist[0]).toMatchObject({
			title: 'T2',
			poster: {src: 'p2'},
		});

		api.pending[1].resolve();
		await flush(5);
		expect(api.pending[0].player.setPlaylistItemOptions).not.toHaveBeenCalled();
		expect(api.pending[1].player.setPlaylistItemOptions).not.toHaveBeenCalled();
	});
});

describe('Event generation guards', () => {
	const handlerOf = (player: MockPlayer, type: string) =>
		player.on.mock.calls.find((call: unknown[]) => call[0] === type)?.[1] as
			((event: {data: unknown}) => void) | undefined;

	it('events from a superseded player do not reach callbacks; the current player does', async () => {
		const api = installMockApi();
		const onPlay = vi.fn();
		const onPause = vi.fn();
		const {rerender} = render(<KinescopePlayer videoId="v1" onPlay={onPlay} onPause={onPause} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
		api.pending[0].resolve();
		await flush();
		const oldPlayer = api.pending[0].player;

		rerender(<KinescopePlayer videoId="v2" onPlay={onPlay} onPause={onPause} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));
		api.pending[1].resolve();
		await flush(5);
		const newPlayer = api.pending[1].player;

		handlerOf(oldPlayer, 'Play')?.({data: {suspended: false, replay: false}});
		handlerOf(oldPlayer, 'Pause')?.({data: {ended: false, suspended: false}});
		expect(onPlay).not.toHaveBeenCalled();
		expect(onPause).not.toHaveBeenCalled();

		handlerOf(newPlayer, 'Play')?.({data: {suspended: false, replay: false}});
		expect(onPlay).toHaveBeenCalledTimes(1);
		expect(onPlay).toHaveBeenCalledWith({suspended: false, replay: false});
	});

	it('the terminal Destroy event of a superseded player still reaches onDestroy', async () => {
		const api = installMockApi();
		const onDestroy = vi.fn();
		const {rerender} = render(<KinescopePlayer videoId="v1" onDestroy={onDestroy} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
		api.pending[0].resolve();
		await flush();
		const oldPlayer = api.pending[0].player;

		rerender(<KinescopePlayer videoId="v2" onDestroy={onDestroy} />);
		await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));
		api.pending[1].resolve();
		await flush(5);

		const destroyHandler = handlerOf(oldPlayer, 'Destroy');
		expect(destroyHandler).toBeDefined();
		destroyHandler?.({data: undefined});
		expect(onDestroy).toHaveBeenCalledTimes(1);
	});
});
