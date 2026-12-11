import React, { useEffect, useState, useRef, ReactNode, useImperativeHandle } from 'react';
import { useAudioContext } from '../../context/AudioContext';
import { ModStreamRef } from '../../types/ModStream';
import { useControlledState } from '../../hooks/useControlledState';
import { MediaElementDeckController } from './mediaElementDeck';

export interface StreamingAudioDeckHandle {
  play: () => void;
  pause: () => void;
  stop: () => void;
  seek: (time: number) => void;
  getState: () => {
    url: string;
    gain: number;
    loop: boolean;
    isPlaying: boolean;
    currentTime: number;
    duration: number;
    error: string | null;
  };
}

export interface StreamingAudioDeckRenderProps {
  url: string;
  setUrl: (url: string) => void;
  gain: number;
  setGain: (value: number) => void;
  loop: boolean;
  setLoop: (value: boolean) => void;
  isPlaying: boolean;
  play: () => void;
  pause: () => void;
  stop: () => void;
  currentTime: number;
  duration: number;
  seek: (time: number) => void;
  isActive: boolean;
  error: string | null;
}

export interface StreamingAudioDeckProps {
  output: ModStreamRef;
  label?: string;
  // Controlled props
  url?: string;
  onUrlChange?: (url: string) => void;
  gain?: number;
  onGainChange?: (gain: number) => void;
  loop?: boolean;
  onLoopChange?: (loop: boolean) => void;
  // Event callbacks
  onPlayingChange?: (isPlaying: boolean) => void;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onError?: (error: string | null) => void;
  onEnd?: () => void;
  // Render props
  children?: (props: StreamingAudioDeckRenderProps) => ReactNode;
}

export const StreamingAudioDeck = React.forwardRef<StreamingAudioDeckHandle, StreamingAudioDeckProps>(({
  output,
  label = 'streaming-audio-deck',
  url: controlledUrl,
  onUrlChange,
  gain: controlledGain,
  onGainChange,
  loop: controlledLoop,
  onLoopChange,
  onPlayingChange,
  onTimeUpdate,
  onError,
  onEnd,
  children,
}, ref) => {
  const audioContext = useAudioContext();
  const [url, setUrl] = useControlledState(controlledUrl, '', onUrlChange);
  const [gain, setGain] = useControlledState(controlledGain, 1.0, onGainChange);
  const [loop, setLoop] = useControlledState(controlledLoop, false, onLoopChange);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);

  // Single controller for this deck's lifetime; the stable gain node is the
  // published output routing point (same contract as MP3Deck) so switching
  // streams never invalidates downstream graph connections.
  const controllerRef = useRef<MediaElementDeckController | null>(null);
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;

  // Create output gain once
  useEffect(() => {
    if (!audioContext) return;

    const controller = new MediaElementDeckController(audioContext, {
      onPlayingChange: setIsPlaying,
      // StreamingAudioDeck's render-props contract has no ready flag.
      onReadyChange: () => undefined,
      onTimeUpdate: (time, dur) => {
        setCurrentTime(time);
        setDuration(dur);
      },
      onError: setError,
      onEnded: () => onEndRef.current?.(),
    });
    controllerRef.current = controller;
    controller.setGain(gain);
    controller.setLoop(loop);

    // Set output ref with the stable gain node (source nodes are swapped
    // internally on every URL change and connect into this gain).
    output.current = {
      audioNode: controller.gainNode,
      gain: controller.gainNode,
      context: audioContext,
      metadata: {
        label,
        sourceType: 'stream',
      },
    };

    // Cleanup on unmount / context or label change
    return () => {
      controller.dispose();
      controllerRef.current = null;
      output.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioContext, label]);

  // Handle URL changes. `isPlaying` at the time the URL change is committed
  // tells us whether playback should continue on the new stream. The
  // generation-safe controller guarantees a stale async setup/play can never
  // touch the previous or a newer source.
  useEffect(() => {
    const controller = controllerRef.current;
    if (!audioContext || !controller) return;

    if (!url) {
      controller.releaseActive();
      return;
    }

    const shouldAutoPlay = isPlaying;

    controller.load(url, {
      crossOrigin: 'anonymous',
      preload: 'auto',
    });

    if (shouldAutoPlay) {
      // Automatic continuation after a switch: a rejection (e.g. autoplay
      // policy) must not leave a persistent load/play error in the UI.
      void controller.play({ reportError: false });
    }

    // Cleanup when URL changes or the component unmounts.
    return () => {
      controller.releaseActive();
    };
    // isPlaying is intentionally read only as the switch-time intent; including
    // it would reload the stream on every play/pause event.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioContext, url]);

  // Update gain when it changes
  useEffect(() => {
    controllerRef.current?.setGain(gain);
  }, [gain]);

  // Update loop when it changes
  useEffect(() => {
    controllerRef.current?.setLoop(loop);
  }, [loop]);

  // Playback controls - always act on the current generation only.
  const play = () => {
    void controllerRef.current?.play();
  };

  const pause = () => {
    controllerRef.current?.pause();
  };

  const stop = () => {
    controllerRef.current?.stop();
  };

  const seek = (time: number) => {
    controllerRef.current?.seek(time);
  };

  // Expose imperative handle
  useImperativeHandle(ref, () => ({
    play,
    pause,
    stop,
    seek,
    getState: () => ({ url, gain, loop, isPlaying, currentTime, duration, error }),
  }), [url, gain, loop, isPlaying, currentTime, duration, error]);

  // Event callback effects
  useEffect(() => {
    onPlayingChange?.(isPlaying);
  }, [isPlaying, onPlayingChange]);

  useEffect(() => {
    onTimeUpdate?.(currentTime, duration);
  }, [currentTime, duration, onTimeUpdate]);

  useEffect(() => {
    onError?.(error);
  }, [error, onError]);

  if (error) {
    console.warn(`StreamingAudioDeck error: ${error}`);
  }

  // Render children with state
  if (children) {
    return <>{children({
      url,
      setUrl,
      gain,
      setGain,
      loop,
      setLoop,
      isPlaying,
      play,
      pause,
      stop,
      currentTime,
      duration,
      seek,
      isActive: !!output.current,
      error,
    })}</>;
  }

  return null;
});

StreamingAudioDeck.displayName = 'StreamingAudioDeck';
