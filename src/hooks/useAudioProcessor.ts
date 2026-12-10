import { useEffect, useRef, useState } from 'react';
import { SSTVDecoder, DecoderStats } from '@/lib/sstv/decoder';
import { SSTV_MODES } from '@/lib/sstv/constants';

export type SSTVMode = keyof typeof SSTV_MODES;

export interface AudioProcessorState {
  isRecording: boolean;
  isSupported: boolean;
  error: string | null;
  stats: DecoderStats | null;
}

export function useAudioProcessor(mode: SSTVMode = 'ROBOT36') {
  const [state, setState] = useState<AudioProcessorState>({
    isRecording: false,
    isSupported: false,
    error: null,
    stats: null,
  });

  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const decoderRef = useRef<SSTVDecoder | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const processorNodeRef = useRef<ScriptProcessorNode | null>(null);

  // Latest requested mode, readable from any callback without stale closures
  const modeRef = useRef<SSTVMode>(mode);
  // Mirror of state.isRecording for the same reason
  const isRecordingRef = useRef(false);
  // Bumped every time the audio graph is torn down. An async start() captures
  // the token; if a stop/mode-switch happened before getUserMedia resolved,
  // the captured token is stale and the orphaned graph is discarded instead
  // of writing samples into a session that no longer exists.
  const setupTokenRef = useRef(0);
  // Reusable analyser scratch buffers (allocated once, grown on demand)
  const freqDataScratchRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const timeDataScratchRef = useRef<Float32Array<ArrayBuffer> | null>(null);

  // Check browser support on mount
  useEffect(() => {
    const hasAudioContext = typeof window !== 'undefined' && 'AudioContext' in window;
    const hasMediaDevices = typeof navigator !== 'undefined' &&
                            navigator.mediaDevices &&
                            typeof navigator.mediaDevices.getUserMedia === 'function';

    setState(prev => ({
      ...prev,
      isSupported: hasAudioContext && hasMediaDevices
    }));
  }, []);

  /**
   * Tear down the complete audio graph. Bumps the setup token so any
   * in-flight (not yet resolved) start() cannot attach a stale graph.
   */
  const teardownAudioGraph = () => {
    setupTokenRef.current++;

    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }

    if (processorNodeRef.current) {
      try {
        processorNodeRef.current.disconnect();
      } catch {
        // Node may already be disconnected; ignore
      }
      processorNodeRef.current = null;
    }

    if (analyserRef.current) {
      try {
        analyserRef.current.disconnect();
      } catch {
        // Node may already be disconnected; ignore
      }
      analyserRef.current = null;
    }

    if (animationFrameRef.current !== null) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }

    if (audioContextRef.current) {
      const ctx = audioContextRef.current;
      audioContextRef.current = null;
      // close() is async; swallow rejections (e.g. already closed context)
      ctx.close().catch(() => undefined);
    }
  };

  /**
   * Create a fresh decoder for the given mode. Replacing (not reusing) the
   * decoder guarantees that progress, pixels, circular audio buffers and
   * sync/line-decoder state from the previous session cannot leak into the
   * new one. The old decoder becomes garbage immediately, so memory does not
   * grow with the number of mode switches / restarts.
   */
  const createDecoder = (modeName: SSTVMode, startDecoding: boolean): SSTVDecoder => {
    const sampleRate = audioContextRef.current?.sampleRate ?? undefined;
    const decoder = new SSTVDecoder(sampleRate, modeName);

    if (startDecoding) {
      decoder.start();
    }
    decoderRef.current = decoder;
    return decoder;
  };

  /**
   * Publish zeroed stats for a brand-new session so the progress bar and
   * line counter reset immediately, even before the first audio block.
   */
  const publishFreshSessionStats = (decoder: SSTVDecoder) => {
    const stats = decoder.getStats();
    setState(prev => ({ ...prev, stats }));
  };

  const startRecording = async () => {
    // Ignore repeated starts while a session is active or being set up
    if (isRecordingRef.current) {
      return;
    }

    const hasAudioContext = typeof window !== 'undefined' && 'AudioContext' in window;
    const hasMediaDevices = typeof navigator !== 'undefined' &&
                            navigator.mediaDevices &&
                            typeof navigator.mediaDevices.getUserMedia === 'function';

    if (!hasAudioContext || !hasMediaDevices) {
      setState(prev => ({ ...prev, error: 'Web Audio API not supported in this browser' }));
      return;
    }

    isRecordingRef.current = true;
    const setupToken = setupTokenRef.current;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });

      // Orphan guard: stop/reset/mode-switch happened while awaiting the
      // microphone permission. Release the stream and abandon this graph so
      // its callbacks can never feed the current session with stale samples.
      if (setupToken !== setupTokenRef.current || !isRecordingRef.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }

      streamRef.current = stream;

      const audioContext = new AudioContext();
      audioContextRef.current = audioContext;

      console.log(`AudioContext created with sample rate: ${audioContext.sampleRate} Hz`);

      const source = audioContext.createMediaStreamSource(stream);

      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 2048;
      analyserRef.current = analyser;
      source.connect(analyser);

      // Every callback validates the token before touching the decoder: any
      // graph that survives teardown (e.g. platform event already queued) is
      // rendered harmless by this check.
      const graphIsCurrent = () =>
        setupToken === setupTokenRef.current &&
        audioContextRef.current === audioContext;

      let useScriptProcessor = false;
      try {
        if (typeof audioContext.createScriptProcessor === 'function') {
          const processor = audioContext.createScriptProcessor(4096, 1, 1);
          processorNodeRef.current = processor;

          processor.onaudioprocess = (event) => {
            if (!graphIsCurrent() || !decoderRef.current) {
              return;
            }
            const inputData = event.inputBuffer.getChannelData(0);
            decoderRef.current.processSamples(inputData);

            const stats = decoderRef.current.getStats();
            const snr = calculateSNR();
            setState(prev => ({ ...prev, stats: { ...stats, snr } }));
          };

          analyser.connect(processor);
          processor.connect(audioContext.destination);
          useScriptProcessor = true;
          console.log('Using ScriptProcessorNode for audio processing');
        }
      } catch (e) {
        console.warn('ScriptProcessorNode not available, using polling fallback');
      }

      if (!useScriptProcessor) {
        const silentGain = audioContext.createGain();
        silentGain.gain.value = 0.001;
        analyser.connect(silentGain);
        silentGain.connect(audioContext.destination);

        const pollAudio = () => {
          if (!graphIsCurrent() || !analyserRef.current || !decoderRef.current) {
            return;
          }

          const bufferLength = analyser.fftSize;
          if (!timeDataScratchRef.current || timeDataScratchRef.current.length !== bufferLength) {
            timeDataScratchRef.current = new Float32Array(bufferLength);
          }
          const dataArray = timeDataScratchRef.current;
          analyser.getFloatTimeDomainData(dataArray);

          decoderRef.current.processSamples(dataArray);

          const stats = decoderRef.current.getStats();
          const snr = calculateSNR();
          setState(prev => ({ ...prev, stats: { ...stats, snr } }));

          animationFrameRef.current = requestAnimationFrame(pollAudio);
        };

        console.log('Using requestAnimationFrame polling for audio processing (Safari-compatible)');
        animationFrameRef.current = requestAnimationFrame(pollAudio);
      }

      // Re-check token after synchronous graph construction (defensive)
      if (setupToken !== setupTokenRef.current || !isRecordingRef.current) {
        teardownAudioGraph();
        return;
      }

      // A brand-new decoder session bound to the currently selected mode
      const decoder = createDecoder(modeRef.current, true);
      publishFreshSessionStats(decoder);

      setState(prev => ({
        ...prev,
        isRecording: true,
        error: null,
      }));
    } catch (err) {
      if (setupToken === setupTokenRef.current) {
        isRecordingRef.current = false;
        const error = err instanceof Error ? err.message : 'Failed to access microphone';
        setState(prev => ({
          ...prev,
          error,
          isRecording: false,
        }));
      }
    }
  };

  const stopRecording = () => {
    if (!isRecordingRef.current && !audioContextRef.current) {
      return;
    }

    teardownAudioGraph();

    // Stop the decoder but retain it so the last decoded image stays visible.
    // The next start() replaces it with a fresh session, so no old lines can
    // ever be written after restarting.
    if (decoderRef.current) {
      decoderRef.current.stop();
    }

    isRecordingRef.current = false;
    setState(prev => ({
      ...prev,
      isRecording: false,
      // Keep stats so the decoded image remains visible
    }));
  };

  const resetDecoder = () => {
    // Reset always begins a brand-new session bound to the current mode.
    if (isRecordingRef.current && audioContextRef.current) {
      // Hot-swap the decoder; the audio graph keeps running and every queued
      // audio callback picks up the new decoder on its next invocation.
      const decoder = createDecoder(modeRef.current, true);
      publishFreshSessionStats(decoder);
    } else if (decoderRef.current) {
      // Idle reset: full state clear on the retained decoder
      decoderRef.current.reset();
      setState(prev => ({ ...prev, stats: null }));
    } else {
      setState(prev => ({ ...prev, stats: null }));
    }
  };

  /**
   * Switch the active SSTV mode. This always ends the current decode
   * session and starts a fresh one bound to the new mode:
   *  - while recording: the decoder is replaced in place; the microphone and
   *    audio graph stay alive, so recovery is effectively instant
   *  - while idle: the old decoder (image, progress, dimensions) is discarded
   *    immediately so nothing from the previous mode can be displayed
   */
  const switchMode = (newMode: SSTVMode) => {
    if (newMode === modeRef.current) {
      return;
    }
    modeRef.current = newMode;

    if (isRecordingRef.current && audioContextRef.current) {
      // Live session: replace the decoder in place; the audio graph stays
      // alive and queued callbacks pick up the new decoder immediately.
      const decoder = createDecoder(newMode, true);
      publishFreshSessionStats(decoder);
    } else {
      // No live graph. This also covers a start() whose microphone request
      // is still in flight: bumping the token and clearing the recording flag
      // makes its orphan guard reject the late graph when it resolves.
      if (isRecordingRef.current || audioContextRef.current) {
        teardownAudioGraph();
        isRecordingRef.current = false;
      }
      // Drop the old-mode decoder entirely; dimensions/stats now reflect the
      // new mode via getDimensions()/SSTV_MODES fallback
      if (decoderRef.current) {
        decoderRef.current.stop();
      }
      decoderRef.current = null;
      setState(prev => ({ ...prev, stats: null, isRecording: false }));
    }
  };

  // Keep the hook's active mode in sync with the prop even if the caller
  // changes it directly rather than through switchMode()
  useEffect(() => {
    if (mode !== modeRef.current) {
      switchMode(mode);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const getImageData = (): Uint8ClampedArray | null => {
    return decoderRef.current ? decoderRef.current.getImageData() : null;
  };

  const getDimensions = () => {
    if (decoderRef.current) {
      return decoderRef.current.getDimensions();
    }
    // Fall back to the currently selected mode before any session exists
    const modeConfig = SSTV_MODES[modeRef.current];
    return { width: modeConfig.width, height: modeConfig.height };
  };

  const getAnalyser = (): AnalyserNode | null => {
    return analyserRef.current;
  };

  /**
   * Calculate Signal-to-Noise Ratio (SNR) in dB
   * Uses AnalyserNode to measure signal power in SSTV band vs noise floor
   */
  const calculateSNR = (): number | null => {
    const analyser = analyserRef.current;
    const audioContext = audioContextRef.current;
    if (!analyser || !audioContext) return null;

    const bufferLength = analyser.frequencyBinCount;
    if (!freqDataScratchRef.current || freqDataScratchRef.current.length !== bufferLength) {
      freqDataScratchRef.current = new Uint8Array(bufferLength);
    }
    const dataArray = freqDataScratchRef.current;
    analyser.getByteFrequencyData(dataArray);

    const nyquist = audioContext.sampleRate / 2;

    // SSTV signal band: 1200-2300 Hz (sync to white)
    const signalBandStart = 1200;
    const signalBandEnd = 2300;

    // Noise bands (outside SSTV signal)
    const noiseBandLow1 = 300;
    const noiseBandLow2 = 1000;
    const noiseBandHigh1 = 2500;
    const noiseBandHigh2 = 4000;

    const freqToBin = (freq: number) => Math.floor((freq / nyquist) * bufferLength);

    const signalBinStart = freqToBin(signalBandStart);
    const signalBinEnd = freqToBin(signalBandEnd);
    const noiseBinLow1 = freqToBin(noiseBandLow1);
    const noiseBinLow2 = freqToBin(noiseBandLow2);
    const noiseBinHigh1 = freqToBin(noiseBandHigh1);
    const noiseBinHigh2 = freqToBin(noiseBandHigh2);

    let signalPower = 0;
    let signalCount = 0;
    for (let i = signalBinStart; i <= signalBinEnd; i++) {
      signalPower += dataArray[i] * dataArray[i];
      signalCount++;
    }
    signalPower = signalPower / signalCount;

    let noisePower = 0;
    let noiseCount = 0;
    for (let i = noiseBinLow1; i <= noiseBinLow2; i++) {
      noisePower += dataArray[i] * dataArray[i];
      noiseCount++;
    }
    for (let i = noiseBinHigh1; i <= noiseBinHigh2; i++) {
      noisePower += dataArray[i] * dataArray[i];
      noiseCount++;
    }
    noisePower = noisePower / noiseCount;

    if (noisePower < 1) noisePower = 1;
    if (signalPower < 1) signalPower = 1;

    return 10 * Math.log10(signalPower / noisePower);
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      teardownAudioGraph();
      isRecordingRef.current = false;
      if (decoderRef.current) {
        decoderRef.current.stop();
        decoderRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    state,
    startRecording,
    stopRecording,
    resetDecoder,
    switchMode,
    getImageData,
    getDimensions,
    getAnalyser,
  };
}
