/**
 * Regression suite for source switching between local files (blob: URLs) and
 * network streams (http(s): URLs) in MP3Deck / StreamingAudioDeck.
 *
 * Encodes acceptance checks A1-A6 from the task:
 *  A1 switch stops the old source, new source starts at 0, no stale write-back
 *  A2 rapid alternating switches leave only the last source live
 *  A3 load failure reports an error and the next valid source still plays
 *  A4 dozens of switches + unmount balance audio nodes / blob URLs
 *  A5 play/pause/stop/seek/loop act only on the current source
 *  A6 (the rest of the repo suite) keeps passing
 */

import React from 'react';
import {
  render,
  waitFor,
  act,
  fireEvent,
  screen,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AudioProvider } from '../../context/AudioContext';
import {
  MP3Deck,
  MP3DeckHandle,
  MP3DeckRenderProps,
} from '../../components/sources/MP3Deck';
import {
  StreamingAudioDeck,
  StreamingAudioDeckRenderProps,
} from '../../components/sources/StreamingAudioDeck';
import { createMockStreamRef } from '../test-utils';
import type { ModStreamRef } from '../../types/ModStream';

jest.setTimeout(30000);

/* ------------------------------------------------------------------ */
/* Tracking HTMLAudioElement mock                                      */
/* ------------------------------------------------------------------ */

class TrackedAudio {
  static instances: TrackedAudio[] = [];
  static reset() {
    TrackedAudio.instances.length = 0;
  }

  src = '';
  currentTime = 0;
  duration = 120;
  paused = true;
  loop = false;
  volume = 1;
  playbackRate = 1;
  crossOrigin: string | null = null;
  preload = '';
  readyState = 0;
  error: { code: number; message: string } | null = null;

  playCalls = 0;
  pauseCalls = 0;
  loadCalls = 0;
  removeAttrCalls: string[] = [];

  private listeners = new Map<string, Set<EventListener>>();

  constructor() {
    TrackedAudio.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }

  removeAttribute(name: string) {
    this.removeAttrCalls.push(name);
    if (name === 'src') this.src = '';
  }

  setAttribute() {}
  getAttribute() {
    return null;
  }

  play(): Promise<void> {
    this.playCalls += 1;
    this.paused = false;
    this.emit('play');
    return Promise.resolve();
  }

  pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
    this.emit('pause');
  }

  load(): void {
    this.loadCalls += 1;
  }

  emit(type: string, init: Record<string, unknown> = {}): void {
    const event = { type, ...init } as unknown as Event;
    const set = this.listeners.get(type);
    if (set) {
      [...set].forEach((handler) => handler.call(this, event));
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  markReady(): void {
    this.readyState = 4;
    this.duration = 120;
    this.emit('loadedmetadata');
    this.emit('canplaythrough');
  }

  sendTimeUpdate(time: number): void {
    this.currentTime = time;
    this.emit('timeupdate');
  }

  fail(code = 4): void {
    this.error = { code, message: `MediaError ${code}` };
    this.readyState = 0;
    this.emit('error');
  }
}

(global as unknown as { Audio: typeof TrackedAudio }).Audio = TrackedAudio;

/* ------------------------------------------------------------------ */
/* Blob URL + media-element-source accounting                          */
/* ------------------------------------------------------------------ */

const createObjectURLCalls: string[] = [];
const revokeObjectURLCalls: string[] = [];
const liveBlobUrls = new Set<string>();
let blobSeq = 0;

URL.createObjectURL = jest.fn((_blob?: Blob | MediaSource) => {
  const url = `blob:tracked-${blobSeq += 1}`;
  createObjectURLCalls.push(url);
  liveBlobUrls.add(url);
  return url;
}) as unknown as typeof URL.createObjectURL;

URL.revokeObjectURL = jest.fn((url: string) => {
  revokeObjectURLCalls.push(url);
  liveBlobUrls.delete(url);
}) as unknown as typeof URL.revokeObjectURL;

let mediaSourceNodes: Array<{
  connect: jest.Mock;
  disconnect: jest.Mock;
  mediaElement: TrackedAudio;
}> = [];

beforeEach(() => {
  TrackedAudio.reset();
  createObjectURLCalls.length = 0;
  revokeObjectURLCalls.length = 0;
  liveBlobUrls.clear();
  mediaSourceNodes = [];
  blobSeq = 0;
  httpSeq = 0;
  jest.clearAllMocks();
  jest.spyOn(
    (global as unknown as { AudioContext: typeof AudioContext }).AudioContext
      .prototype,
    'createMediaElementSource'
  ).mockImplementation(function (this: AudioContext, element: HTMLMediaElement) {
    const node = {
      connect: jest.fn(),
      disconnect: jest.fn(),
      mediaElement: element as unknown as TrackedAudio,
    };
    mediaSourceNodes.push(node);
    return node as unknown as MediaElementAudioSourceNode;
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* Harnesses                                                           */
/* ------------------------------------------------------------------ */

interface MP3HarnessProps {
  output: ModStreamRef;
  apiRef: React.MutableRefObject<MP3DeckRenderProps | null>;
  deckRef?: React.Ref<MP3DeckHandle>;
}

let httpSeq = 0;

function MP3Harness({ output, apiRef, deckRef }: MP3HarnessProps) {
  return (
    <AudioProvider>
      <MP3Deck ref={deckRef} output={output}>
        {(api) => {
          apiRef.current = api;
          return (
            <div>
              <div data-testid="src">{api.src || 'empty'}</div>
              <div data-testid="playing">{api.isPlaying ? 'playing' : 'paused'}</div>
              <div data-testid="ready">{api.isReady ? 'ready' : 'loading'}</div>
              <div data-testid="time">{api.currentTime}</div>
              <div data-testid="duration">{api.duration}</div>
              <div data-testid="error">{api.error ?? 'none'}</div>
              <button
                type="button"
                data-testid="btn-local"
                onClick={() =>
                  api.loadFile(
                    new File([`audio-bytes-${httpSeq}`], `local-${httpSeq}.mp3`, {
                      type: 'audio/mp3',
                    })
                  )
                }
              >
                load local
              </button>
              <button
                type="button"
                data-testid="btn-http"
                onClick={() =>
                  api.setSrc(`https://example.com/stream-${httpSeq += 1}.mp3`)
                }
              >
                set http
              </button>
              <button type="button" data-testid="btn-play" onClick={api.play}>
                play
              </button>
              <button type="button" data-testid="btn-pause" onClick={api.pause}>
                pause
              </button>
              <button type="button" data-testid="btn-stop" onClick={api.stop}>
                stop
              </button>
              <button type="button" data-testid="btn-seek" onClick={() => api.seek(12)}>
                seek
              </button>
              <button
                type="button"
                data-testid="btn-loop"
                onClick={() => api.setLoop(!api.loop)}
              >
                loop
              </button>
            </div>
          );
        }}
      </MP3Deck>
    </AudioProvider>
  );
}

interface StreamingHarnessProps {
  output: ModStreamRef;
  apiRef: React.MutableRefObject<StreamingAudioDeckRenderProps | null>;
}

function StreamingHarness({ output, apiRef }: StreamingHarnessProps) {
  return (
    <AudioProvider>
      <StreamingAudioDeck output={output}>
        {(api) => {
          apiRef.current = api;
          return (
            <div>
              <div data-testid="url">{api.url || 'empty'}</div>
              <div data-testid="s-playing">{api.isPlaying ? 'playing' : 'paused'}</div>
              <div data-testid="s-time">{api.currentTime}</div>
              <div data-testid="s-error">{api.error ?? 'none'}</div>
              <button
                type="button"
                data-testid="s-btn-url"
                onClick={() =>
                  api.setUrl(`https://stream.example.com/live-${httpSeq += 1}.m3u8`)
                }
              >
                set url
              </button>
              <button type="button" data-testid="s-btn-play" onClick={api.play}>
                play
              </button>
              <button type="button" data-testid="s-btn-pause" onClick={api.pause}>
                pause
              </button>
              <button type="button" data-testid="s-btn-stop" onClick={api.stop}>
                stop
              </button>
              <button type="button" data-testid="s-btn-seek" onClick={() => api.seek(7)}>
                seek
              </button>
              <button
                type="button"
                data-testid="s-btn-loop"
                onClick={() => api.setLoop(!api.loop)}
              >
                loop
              </button>
            </div>
          );
        }}
      </StreamingAudioDeck>
    </AudioProvider>
  );
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/* ------------------------------------------------------------------ */
/* MP3Deck: local blob <-> network http switching                      */
/* ------------------------------------------------------------------ */

describe('MP3Deck source-switch lifecycle (A1-A6)', () => {
  it('A1+A5: switching sources stops/detaches the old one, resets to 0, and controls target the current source', async () => {
    const output = createMockStreamRef();
    const apiRef = { current: null } as React.MutableRefObject<MP3DeckRenderProps | null>;
    const deckRef = React.createRef<MP3DeckHandle>();

    render(<MP3Harness output={output} apiRef={apiRef} deckRef={deckRef} />);

    await waitFor(() => expect(output.current).not.toBeNull());

    // Load a local file (blob: URL) and make it ready + playing at t=42.
    fireEvent.click(screen.getByTestId('btn-local'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(1));
    const sourceA = TrackedAudio.instances[0];
    expect(screen.getByTestId('src').textContent).toContain('blob:');

    await act(async () => sourceA.markReady());
    await waitFor(() => expect(screen.getByTestId('ready')).toHaveTextContent('ready'));

    fireEvent.click(screen.getByTestId('btn-play'));
    await waitFor(() => expect(screen.getByTestId('playing')).toHaveTextContent('playing'));
    expect(sourceA.playCalls).toBe(1);

    act(() => sourceA.sendTimeUpdate(42));
    await waitFor(() => expect(screen.getByTestId('time')).toHaveTextContent('42'));

    // Switch to a network stream.
    fireEvent.click(screen.getByTestId('btn-http'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(2));
    const sourceB = TrackedAudio.instances[1];
    expect(sourceB).not.toBe(sourceA);
    expect(screen.getByTestId('src').textContent).toContain('https://example.com');

    // Old source is immediately stopped and its src released.
    expect(sourceA.pauseCalls).toBeGreaterThan(0);
    expect(sourceA.src).toBe('');

    // New source starts from zero with a clean UI.
    expect(sourceB.currentTime).toBe(0);
    expect(screen.getByTestId('time').textContent).toBe('0');
    expect(screen.getByTestId('playing')).toHaveTextContent('paused');
    expect(screen.getByTestId('ready')).toHaveTextContent('loading');
    expect(deckRef.current?.getState().currentTime).toBe(0);
    expect(deckRef.current?.getState().src).toContain('https://example.com');

    // Seek / stop / loop act only on the current source B.
    fireEvent.click(screen.getByTestId('btn-seek'));
    expect(sourceB.currentTime).toBe(12);
    expect(sourceA.currentTime).toBe(42);
    await act(async () => sourceB.sendTimeUpdate(12));
    await waitFor(() => expect(screen.getByTestId('time')).toHaveTextContent('12'));

    const aPauseCallsAtStop = sourceA.pauseCalls;
    fireEvent.click(screen.getByTestId('btn-stop'));
    expect(sourceB.pauseCalls).toBeGreaterThan(0);
    expect(sourceB.currentTime).toBe(0);
    expect(sourceA.pauseCalls).toBe(aPauseCallsAtStop);
    expect(sourceA.currentTime).toBe(42);

    fireEvent.click(screen.getByTestId('btn-loop'));
    expect(sourceB.loop).toBe(true);
    expect(sourceA.loop).toBe(false);

    // Play/pause drive B only and the UI tracks B's events.
    fireEvent.click(screen.getByTestId('btn-play'));
    await waitFor(() => expect(screen.getByTestId('playing')).toHaveTextContent('playing'));
    expect(sourceB.playCalls).toBe(1);
    expect(sourceA.playCalls).toBe(1); // never woken again

    fireEvent.click(screen.getByTestId('btn-pause'));
    await waitFor(() => expect(screen.getByTestId('playing')).toHaveTextContent('paused'));
    expect(sourceB.paused).toBe(true);

    // Late events from the detached old element must not write back state.
    // (sendTimeUpdate mutates the double's position, so run this last.)
    act(() => {
      sourceA.sendTimeUpdate(99);
      sourceA.emit('canplaythrough');
      sourceA.emit('play');
    });
    await flushEffects();

    expect(screen.getByTestId('time').textContent).toBe('0');
    expect(screen.getByTestId('ready')).toHaveTextContent('loading');
    expect(screen.getByTestId('playing')).toHaveTextContent('paused');
  }, 30000);

  it('A2+A4: 30 rapid alternating switches keep only the last source live and balance all resources on unmount', async () => {
    const user = userEvent.setup();
    const output = createMockStreamRef();
    const apiRef = { current: null } as React.MutableRefObject<MP3DeckRenderProps | null>;

    const { unmount } = render(<MP3Harness output={output} apiRef={apiRef} />);
    await waitFor(() => expect(output.current).not.toBeNull());

    const SWITCHES = 30;
    for (let i = 0; i < SWITCHES; i += 1) {
      await user.click(screen.getByTestId(i % 2 === 0 ? 'btn-local' : 'btn-http'));
      if (i % 4 === 0) await user.click(screen.getByTestId('btn-play'));
      if (i % 4 === 2) await user.click(screen.getByTestId('btn-pause'));
      await waitFor(() => expect(TrackedAudio.instances).toHaveLength(i + 1));
    }

    const last = TrackedAudio.instances[SWITCHES - 1];
    await act(async () => last.markReady());
    await user.click(screen.getByTestId('btn-play'));
    await waitFor(() => expect(screen.getByTestId('playing')).toHaveTextContent('playing'));

    // Exactly one audio element + one media-element source node per switch.
    expect(TrackedAudio.instances).toHaveLength(SWITCHES);
    expect(mediaSourceNodes).toHaveLength(SWITCHES);

    // Every superseded source is stopped and its listeners removed.
    TrackedAudio.instances.slice(0, -1).forEach((instance) => {
      expect(instance.paused).toBe(true);
      expect(instance.listenerCount('play')).toBe(0);
      expect(instance.listenerCount('pause')).toBe(0);
      expect(instance.listenerCount('timeupdate')).toBe(0);
      expect(instance.listenerCount('canplaythrough')).toBe(0);
      expect(instance.listenerCount('error')).toBe(0);
    });
    expect(last.paused).toBe(false);

    // Exactly one source node is still connected before unmount (the last).
    const liveNodes = mediaSourceNodes.filter(
      (node) => node.disconnect.mock.calls.length === 0
    );
    expect(liveNodes).toHaveLength(1);
    expect(liveNodes[0].mediaElement).toBe(last);

    // 15 local blob sources (even indices) each created once and revoked once.
    expect(createObjectURLCalls).toHaveLength(15);
    expect(revokeObjectURLCalls).toHaveLength(15);
    expect(liveBlobUrls.size).toBe(0);

    // A burst of stale events from every old instance cannot change the UI.
    act(() => {
      TrackedAudio.instances.slice(0, -1).forEach((instance) => {
        instance.currentTime = 777;
        instance.emit('timeupdate');
        instance.emit('play');
        instance.emit('canplaythrough');
      });
    });
    await flushEffects();
    expect(screen.getByTestId('playing')).toHaveTextContent('playing');
    expect(screen.getByTestId('ready')).toHaveTextContent('ready');
    expect(screen.getByTestId('time').textContent).toBe('0');

    // Unmount releases everything.
    unmount();
    await flushEffects();

    mediaSourceNodes.forEach((node) => {
      expect(node.disconnect).toHaveBeenCalledTimes(1);
    });
    expect(revokeObjectURLCalls).toHaveLength(createObjectURLCalls.length);
    expect(liveBlobUrls.size).toBe(0);
    expect(output.current).toBeNull();
  }, 60000);

  it('A3: a failed source shows a clear error, leaves no playable old source, and the next valid source plays', async () => {
    const output = createMockStreamRef();
    const apiRef = { current: null } as React.MutableRefObject<MP3DeckRenderProps | null>;

    render(<MP3Harness output={output} apiRef={apiRef} />);
    await waitFor(() => expect(output.current).not.toBeNull());

    // Valid source A is playing.
    fireEvent.click(screen.getByTestId('btn-http'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(1));
    const sourceA = TrackedAudio.instances[0];
    await act(async () => sourceA.markReady());
    fireEvent.click(screen.getByTestId('btn-play'));
    await waitFor(() => expect(screen.getByTestId('playing')).toHaveTextContent('playing'));

    // Switch to a failing source B.
    fireEvent.click(screen.getByTestId('btn-http'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(2));
    const sourceB = TrackedAudio.instances[1];
    expect(screen.getByTestId('src').textContent).toContain('stream-2');

    await act(async () => sourceB.fail(4));
    await waitFor(() => expect(screen.getByTestId('error').textContent).not.toBe('none'));
    const errorText = screen.getByTestId('error').textContent ?? '';
    expect(/fail|error|失败|错误/i.test(errorText)).toBe(true);
    expect(screen.getByTestId('ready')).toHaveTextContent('loading');

    // Old A is stopped/detached and cannot be revived by its late events.
    expect(sourceA.paused).toBe(true);
    act(() => {
      sourceA.emit('play');
      sourceA.emit('timeupdate');
    });
    await flushEffects();
    expect(screen.getByTestId('playing')).toHaveTextContent('paused');

    // B is replaced by a valid source C which loads and plays normally.
    fireEvent.click(screen.getByTestId('btn-local'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(3));
    const sourceC = TrackedAudio.instances[2];
    expect(sourceC).not.toBe(sourceB);
    expect(screen.getByTestId('error')).toHaveTextContent('none');

    await act(async () => sourceC.markReady());
    await waitFor(() => expect(screen.getByTestId('ready')).toHaveTextContent('ready'));
    fireEvent.click(screen.getByTestId('btn-play'));
    await waitFor(() => expect(screen.getByTestId('playing')).toHaveTextContent('playing'));
    expect(sourceC.playCalls).toBe(1);
    expect(sourceC.paused).toBe(false);

    // The failed B was torn down by the switch to C.
    expect(sourceB.pauseCalls).toBeGreaterThan(0);
    expect(sourceB.listenerCount('error')).toBe(0);
  }, 30000);

  it('A4: unmount after a final local file revokes its blob URL and disconnects the gain node', async () => {
    const output = createMockStreamRef();
    const apiRef = { current: null } as React.MutableRefObject<MP3DeckRenderProps | null>;

    const { unmount } = render(<MP3Harness output={output} apiRef={apiRef} />);
    await waitFor(() => expect(output.current).not.toBeNull());

    fireEvent.click(screen.getByTestId('btn-local'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(1));
    expect(createObjectURLCalls).toHaveLength(1);
    expect(liveBlobUrls.size).toBe(1);

    const gain = output.current?.gain;
    unmount();
    await flushEffects();

    expect(revokeObjectURLCalls).toHaveLength(1);
    expect(liveBlobUrls.size).toBe(0);
    expect(gain?.disconnect).toHaveBeenCalled();
    expect(output.current).toBeNull();
  }, 30000);

  it('A1/A5 controlled pattern: rerender with a new src and imperative ref controls only the current source', async () => {
    const output = createMockStreamRef();
    const deckRef = React.createRef<MP3DeckHandle>();
    const onError = jest.fn();

    const ControlledHarness = ({ src }: { src: string }) => (
      <AudioProvider>
        <MP3Deck ref={deckRef} output={output} src={src} onError={onError} />
      </AudioProvider>
    );

    const { rerender, unmount } = render(
      <ControlledHarness src="https://a.example.com/one.mp3" />
    );

    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(1));
    const sourceA = TrackedAudio.instances[0];
    await act(async () => sourceA.markReady());

    await act(async () => {
      deckRef.current?.play();
    });
    await waitFor(() => expect(sourceA.playCalls).toBe(1));

    // Parent switches the controlled src (local blob-shaped URL here).
    rerender(<ControlledHarness src="blob:controlled-two" />);
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(2));
    const sourceB = TrackedAudio.instances[1];

    expect(sourceA.pauseCalls).toBeGreaterThan(0);
    expect(sourceA.listenerCount('play')).toBe(0);
    expect(sourceA.listenerCount('timeupdate')).toBe(0);
    expect(deckRef.current?.getState().src).toBe('blob:controlled-two');
    expect(deckRef.current?.getState().isPlaying).toBe(false);
    expect(deckRef.current?.getState().currentTime).toBe(0);

    // Imperative controls reach only B.
    deckRef.current?.seek(5);
    expect(sourceB.currentTime).toBe(5);
    expect(sourceA.currentTime).toBe(0);

    const aPauseCallsBeforePause = sourceA.pauseCalls;
    deckRef.current?.pause();
    expect(sourceB.pauseCalls).toBeGreaterThan(0);
    expect(sourceA.pauseCalls).toBe(aPauseCallsBeforePause);

    // Error callback propagation for the current source.
    await act(async () => sourceB.fail(4));
    await waitFor(() => {
      const lastError = onError.mock.calls[onError.mock.calls.length - 1]?.[0];
      expect(lastError).toMatch(/not supported|failed|error/i);
    });

    unmount();
    await flushEffects();
    mediaSourceNodes.forEach((node) => expect(node.disconnect).toHaveBeenCalledTimes(1));
    expect(output.current).toBeNull();
  }, 30000);
});

/* ------------------------------------------------------------------ */
/* StreamingAudioDeck: same lifecycle guarantees for network streams    */
/* ------------------------------------------------------------------ */

describe('StreamingAudioDeck source-switch lifecycle (A1-A5)', () => {
  it('stops/detaches previous streams, ignores stale events, and controls the current stream', async () => {
    const output = createMockStreamRef();
    const apiRef = { current: null } as React.MutableRefObject<
      StreamingAudioDeckRenderProps | null
    >;

    render(<StreamingHarness output={output} apiRef={apiRef} />);
    await waitFor(() => expect(output.current).not.toBeNull());

    fireEvent.click(screen.getByTestId('s-btn-url'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(1));
    const streamA = TrackedAudio.instances[0];
    await act(async () => streamA.markReady());
    fireEvent.click(screen.getByTestId('s-btn-play'));
    await waitFor(() => expect(screen.getByTestId('s-playing')).toHaveTextContent('playing'));
    act(() => streamA.sendTimeUpdate(30));
    await waitFor(() => expect(screen.getByTestId('s-time')).toHaveTextContent('30'));

    fireEvent.click(screen.getByTestId('s-btn-url'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(2));
    const streamB = TrackedAudio.instances[1];

    // StreamingAudioDeck preserves "was playing" intent and autoplays the new URL.
    expect(streamA.pauseCalls).toBeGreaterThan(0);
    expect(streamB.currentTime).toBe(0);
    await waitFor(() => expect(screen.getByTestId('s-playing')).toHaveTextContent('playing'));
    expect(streamB.playCalls).toBeGreaterThan(0);
    expect(output.current?.metadata.sourceType).toBe('stream');
    // Stable routing contract: downstream keeps using the stable gain node.
    expect(output.current?.audioNode).toBe(output.current?.gain);

    fireEvent.click(screen.getByTestId('s-btn-seek'));
    expect(streamB.currentTime).toBe(7);
    expect(streamA.currentTime).toBe(30);
    await waitFor(() => expect(screen.getByTestId('s-time')).toHaveTextContent('7'));

    fireEvent.click(screen.getByTestId('s-btn-loop'));
    expect(streamB.loop).toBe(true);
    expect(streamA.loop).toBe(false);

    fireEvent.click(screen.getByTestId('s-btn-stop'));
    expect(streamB.currentTime).toBe(0);
    expect(streamB.pauseCalls).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByTestId('s-playing')).toHaveTextContent('paused'));
    await waitFor(() => expect(screen.getByTestId('s-time')).toHaveTextContent('0'));

    // Stale events from the detached A must not corrupt B's paused/zero UI.
    // (sendTimeUpdate mutates the double's position, so run this last.)
    act(() => {
      streamA.sendTimeUpdate(999);
      streamA.emit('play');
    });
    await flushEffects();
    expect(screen.getByTestId('s-time').textContent).toBe('0');
    expect(screen.getByTestId('s-playing')).toHaveTextContent('paused');

    // Failure then recovery.
    await act(async () => streamB.fail(2));
    await waitFor(() => expect(screen.getByTestId('s-error').textContent).not.toBe('none'));

    fireEvent.click(screen.getByTestId('s-btn-url'));
    await waitFor(() => expect(TrackedAudio.instances).toHaveLength(3));
    const streamC = TrackedAudio.instances[2];
    expect(screen.getByTestId('s-error')).toHaveTextContent('none');
    await act(async () => streamC.markReady());
    fireEvent.click(screen.getByTestId('s-btn-play'));
    await waitFor(() => expect(screen.getByTestId('s-playing')).toHaveTextContent('playing'));
    expect(streamC.playCalls).toBe(1);
  }, 30000);

  it('rapid switching + unmount balances nodes for streaming deck', async () => {
    const user = userEvent.setup();
    const output = createMockStreamRef();
    const apiRef = { current: null } as React.MutableRefObject<
      StreamingAudioDeckRenderProps | null
    >;

    const { unmount } = render(<StreamingHarness output={output} apiRef={apiRef} />);
    await waitFor(() => expect(output.current).not.toBeNull());

    for (let i = 0; i < 20; i += 1) {
      await user.click(screen.getByTestId('s-btn-url'));
      if (i % 3 === 0) await user.click(screen.getByTestId('s-btn-play'));
      await waitFor(() => expect(TrackedAudio.instances).toHaveLength(i + 1));
    }

    expect(TrackedAudio.instances).toHaveLength(20);
    TrackedAudio.instances.slice(0, -1).forEach((instance) => {
      expect(instance.paused).toBe(true);
      expect(instance.listenerCount('play')).toBe(0);
    });

    unmount();
    await flushEffects();
    mediaSourceNodes.forEach((node) => expect(node.disconnect).toHaveBeenCalledTimes(1));
    expect(output.current).toBeNull();
  }, 60000);
});
