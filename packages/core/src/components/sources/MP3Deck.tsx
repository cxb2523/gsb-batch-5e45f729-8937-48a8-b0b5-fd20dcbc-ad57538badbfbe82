import React, { useEffect, useState, useRef, ReactNode, useImperativeHandle } from 'react';
import { useAudioContext } from '../../context/AudioContext';
import { ModStreamRef } from '../../types/ModStream';
import { useControlledState } from '../../hooks/useControlledState';
import { MediaElementDeckController } from './mediaElementDeck';

export interface MP3DeckHandle {
  play: () => void;
  pause: () => void;
  stop: () => void;
  seek: (time: number) => void;
  loadFile: (file: File) => void;
  getState: () => {
    src: string;
    gain: number;
    loop: boolean;
    isPlaying: boolean;
    isReady: boolean;
    currentTime: number;
    duration: number;
    error: string | null;
  };
}

export interface MP3DeckRenderProps {
  src: string;
  setSrc: (src: string) => void;
  loadFile: (file: File) => void;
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
  isReady: boolean;
  error: string | null;
}

export interface MP3DeckProps {
  output: ModStreamRef;
  label?: string;
  // Controlled props
  src?: string;
  onSrcChange?: (src: string) => void;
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
  children?: (props: MP3DeckRenderProps) => ReactNode;
}

export const MP3Deck = React.forwardRef<MP3DeckHandle, MP3DeckProps>(({
  output,
  label = 'mp3-deck',
  src: controlledSrc,
  onSrcChange,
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
  const [src, setSrc] = useControlledState(controlledSrc, '', onSrcChange);
  const [gain, setGain] = useControlledState(controlledGain, 1.0, onGainChange);
  const [loop, setLoop] = useControlledState(controlledLoop, false, onLoopChange);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [isReady, setIsReady] = useState(false);

  // Single controller for this deck's lifetime; owns the stable gain node and
  // every per-source element/source-node generation.
  const controllerRef = useRef<MediaElementDeckController | null>(null);
  // Blob URLs created through loadFile() that this component owns and must
  // revoke exactly once when their generation ends or the component unmounts.
  const ownedBlobUrlsRef = useRef<Set<string>>(new Set());
  // Latest onEnd prop for the controller's event handler without reloading
  // the source effect when the parent passes an inline callback.
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;

  // Create the stable output gain once and publish it on the output ref.
  // Source switches only swap the MediaElementSource connected into this gain,
  // so downstream Monitor/effects keep their graph connections.
  useEffect(() => {
    if (!audioContext) return;

    const controller = new MediaElementDeckController(audioContext, {
      onPlayingChange: setIsPlaying,
      onReadyChange: setIsReady,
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

    output.current = {
      audioNode: controller.gainNode,
      gain: controller.gainNode,
      context: audioContext,
      metadata: {
        label,
        sourceType: 'mp3',
      },
    };

    return () => {
      // Defensive sweep: revoke any owned blob URL still tracked (the source
      // effect cleanup normally revokes the active one first).
      ownedBlobUrlsRef.current.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Revocation is best-effort.
        }
      });
      ownedBlobUrlsRef.current.clear();

      controller.dispose();
      controllerRef.current = null;
      output.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioContext, label]);

  // Load / switch source whenever src changes. The cleanup releases the
  // generation owned by this effect run; the controller also guards every
  // asynchronous callback against stale generations.
  useEffect(() => {
    const controller = controllerRef.current;
    if (!audioContext || !controller) return;

    if (src) {
      controller.load(src, {
        // Blob URLs are same-origin local files; remote URLs need CORS so the
        // MediaElementSource graph does not taint the audio output.
        crossOrigin: src.startsWith('blob:') ? null : 'anonymous',
        preload: 'auto',
      });
    } else {
      controller.releaseActive();
    }

    return () => {
      controller.releaseActive();
      if (src.startsWith('blob:') && ownedBlobUrlsRef.current.delete(src)) {
        try {
          URL.revokeObjectURL(src);
        } catch {
          // Revocation is best-effort.
        }
      }
    };
  }, [audioContext, src]);

  // Keep loop/gain in sync with props/state on the current generation.
  useEffect(() => {
    controllerRef.current?.setLoop(loop);
  }, [loop]);

  useEffect(() => {
    controllerRef.current?.setGain(gain);
  }, [gain]);

  // Load file from a File object: create an owned blob URL and switch src.
  // Revocation of the previous URL happens through the previous source
  // effect's cleanup (or the unmount sweep), never via fragile ref comparison.
  const loadFile = (file: File) => {
    const url = URL.createObjectURL(file);
    ownedBlobUrlsRef.current.add(url);
    setSrc(url);
  };

  // Playback controls always delegate to the controller's CURRENT generation,
  // so rapid source switches cannot route a command to an old element.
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
    loadFile,
    getState: () => ({
      src,
      gain,
      loop,
      isPlaying,
      isReady,
      currentTime,
      duration,
      error,
    }),
  }), [src, gain, loop, isPlaying, isReady, currentTime, duration, error]);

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
    console.warn(`MP3Deck error: ${error}`);
  }

  // Render children with state
  if (children) {
    return <>{children({
      src,
      setSrc,
      loadFile,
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
      isReady,
      error,
    })}</>;
  }

  return null;
});

MP3Deck.displayName = 'MP3Deck';
