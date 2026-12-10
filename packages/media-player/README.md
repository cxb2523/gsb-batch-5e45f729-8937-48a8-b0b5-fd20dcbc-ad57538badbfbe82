# @cxing/media-player

High-level CD+G runtime for loading, playback orchestration, audio sync, rendering dispatch, and optional stage video playback.

This is the recommended package for most consuming applications.

## Install

```bash
pnpm add @cxing/media-player
```

## Minimal Usage

```ts
import { createPlayer } from '@cxing/media-player';

const player = createPlayer({
  options: {
    canvas,
    audio,
    video,
    debug: false,
  },
});

await player.load({
  input: { kind: 'file', file: selectedFile },
});

await player.play();
```

## State + Events

```ts
player.addEventListener('statechange', () => {
  const state = player.getState();
  console.log(state.status, state.currentTimeMs, state.durationMs);
});
```

Player states:

- `idle`
- `loading`
- `ready`
- `playing`
- `paused`
- `error`

## Runtime Controls

```ts
player.pause();
player.stop();
player.seek({ percentage: 50 });
player.setVolume({ value: 0.8 });
player.setTempo({ value: 1.1 });
player.setPitchSemitones({ value: -2 });
```

## Notes

- `setTempo` is the preferred singer-facing speed API.
- `setPlaybackRate` remains available as a compatibility alias.
- Audio-only tracks are supported; playback state and transport remain functional without a graphics stream.
- Video tracks are supported when you provide a `video` element in `options`.
- CDG render and sync operations are conditional on graphics availability.
- Best cross-browser video compatibility comes from MP4 files encoded as H.264 video with AAC audio.
- A container can look supported and still fail decode; the player performs extra runtime checks for video metadata and decoded dimensions.
- Always call `dispose()` on teardown.

## Track Switching And Cleanup

`load()` follows "newest request wins" semantics, so quickly switching songs
never leaves a stale track playing or rendered:

- Starting a new `load()` immediately stops and detaches the previous song:
  its audio, stage video, graphics frame, and progress are cleared before the
  new payload is prepared.
- The previous song's temporary object URL and idle media sources are revoked,
  and the other media element (audio vs. video) is deactivated with its source
  removed.
- Any in-flight load that is superseded by a newer one rejects with an
  `AbortError` and is ignored: it cannot overwrite the winner's state, render
  frames, or re-create resources.
- If a load fails (unsupported codec, undecodable video, aborted signal), the
  player returns to a retryable `error` state with no dangling URL or half-bound
  media, so another `load()` can succeed immediately.
- `dispose()` aborts any in-flight load; a late-resolving loader can no longer
  mutate state, the DOM, or allocate new resources.

Use `isLoadAbortError` to distinguish superseded/aborted loads from real
failures when updating UI:

```ts
import { isLoadAbortError } from '@cxing/media-player';

try {
  await player.load({ input: { kind: 'file', file } });
} catch (errorValue) {
  if (isLoadAbortError({ errorValue })) {
    // A newer selection took over; keep the current UI as-is.
    return;
  }
  showLoadFailure(errorValue);
}
```

Passing `loaderOptions.signal` is also supported; aborting it stops the load,
releases resources, and rejects with the same abort shape.

## Public Constants And Functions

Only the utility functions below are exported from `@cxing/media-player`.

### Utility Functions

- `asMilliseconds({ seconds })`
- `canElementPlayMimeType({ media, mimeType })`
- `isLoadAbortError({ errorValue })`

## Docs

- Player contract: https://cutterscrossing.com/?path=/docs/documentation-api-player-contract--docs
- Controls contract: https://cutterscrossing.com/?path=/docs/documentation-api-controls-contract--docs
