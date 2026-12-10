import { SSTVDecoder, DecoderState } from '../decoder';
import { SSTV_MODES } from '../constants';

describe('SSTVDecoder session isolation', () => {
  const sampleRate = 48000;

  test('starts in IDLE with zeroed progress and a fully black image', () => {
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
    const stats = decoder.getStats();

    expect(stats.state).toBe(DecoderState.IDLE);
    expect(stats.currentLine).toBe(0);
    expect(stats.progress).toBe(0);

    const image = decoder.getImageData();
    expect(image).toHaveLength(320 * 240 * 4);
    for (let i = 0; i < image.length; i += 4) {
      expect(image[i]).toBe(0);
      expect(image[i + 1]).toBe(0);
      expect(image[i + 2]).toBe(0);
      expect(image[i + 3]).toBe(255);
    }
  });

  test('start() enters DECODING_IMAGE with zeroed progress', () => {
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
    decoder.start();

    const stats = decoder.getStats();
    expect(stats.state).toBe(DecoderState.DECODING_IMAGE);
    expect(stats.currentLine).toBe(0);
    expect(stats.progress).toBe(0);
  });

  test('reset() clears every pixel back to black', () => {
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
    const image = decoder.getImageData();

    // Simulate pixels written by a previous session
    for (let i = 0; i < image.length; i += 4) {
      image[i] = 200;
      image[i + 1] = 100;
      image[i + 2] = 50;
      image[i + 3] = 255;
    }

    decoder.reset();

    for (let i = 0; i < image.length; i += 4) {
      expect(image[i]).toBe(0);
      expect(image[i + 1]).toBe(0);
      expect(image[i + 2]).toBe(0);
      expect(image[i + 3]).toBe(255);
    }
  });

  test('reset() zeroes progress and signal strength', () => {
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
    decoder.start();

    // Feed signal-level audio so signalStrength becomes non-zero
    const block = new Float32Array(4096);
    for (let i = 0; i < block.length; i++) {
      block[i] = 0.5 * Math.sin((2 * Math.PI * 1500 * i) / sampleRate);
    }
    decoder.processSamples(block);
    expect(decoder.getStats().signalStrength).toBeGreaterThan(0);

    decoder.reset();

    const stats = decoder.getStats();
    expect(stats.currentLine).toBe(0);
    expect(stats.progress).toBe(0);
    expect(stats.signalStrength).toBe(0);
    expect(stats.frequency).toBe(1900);
  });

  test('reset() clears circular demodulated buffer so stale samples cannot leak', () => {
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36') as any;
    decoder.start();

    // Fill the circular buffers with distinctive non-zero data
    const block = new Float32Array(8192).fill(0.75);
    decoder.processSamples(block);

    decoder.reset();

    const audioBuffer: Float32Array = decoder.audioBuffer;
    const demodulatedBuffer: Float32Array = decoder.demodulatedBuffer;
    expect(audioBuffer.every((v: number) => v === 0)).toBe(true);
    expect(demodulatedBuffer.every((v: number) => v === 0)).toBe(true);
    expect(decoder.bufferWritePos).toBe(0);
    expect(decoder.lastSyncPos).toBe(-1);
    expect(decoder.lastSyncWidth).toBeNull();
  });

  test('repeated start() after reset does not accumulate progress', () => {
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');

    for (let session = 0; session < 5; session++) {
      decoder.start();
      expect(decoder.getStats().currentLine).toBe(0);
      expect(decoder.getStats().progress).toBe(0);
      expect(decoder.getStats().state).toBe(DecoderState.DECODING_IMAGE);
      decoder.stop();
      decoder.reset();
    }
  });

  test('stop() leaves decoder IDLE and processSamples() then only updates strength', () => {
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36');
    decoder.start();
    decoder.stop();

    expect(decoder.getStats().state).toBe(DecoderState.IDLE);

    // Feeding audio while stopped must not move the line counter
    const block = new Float32Array(4096);
    for (let i = 0; i < block.length; i++) {
      block[i] = Math.sin((2 * Math.PI * 1200 * i) / sampleRate);
    }
    decoder.processSamples(block);
    expect(decoder.getStats().currentLine).toBe(0);
  });

  test('each mode reports its own dimensions', () => {
    (Object.keys(SSTV_MODES) as (keyof typeof SSTV_MODES)[]).forEach((modeName) => {
      const decoder = new SSTVDecoder(sampleRate, modeName);
      const mode = SSTV_MODES[modeName];
      expect(decoder.getDimensions()).toEqual({
        width: mode.width,
        height: mode.height,
      });
      expect(decoder.getImageData()).toHaveLength(mode.width * mode.height * 4);
    });
  });

  test('new mode decoder instance does not share image buffer with previous', () => {
    const robot = new SSTVDecoder(sampleRate, 'ROBOT36');
    robot.start();
    const robotImage = robot.getImageData();
    robotImage[0] = 123;

    const pd120 = new SSTVDecoder(sampleRate, 'PD120');
    const pdImage = pd120.getImageData();

    expect(pdImage).not.toBe(robotImage);
    expect(pdImage[0]).toBe(0);
    expect(pd120.getStats().currentLine).toBe(0);
  });

  test('audio blocks of varying size reuse the demod scratch buffer (no throw, bounded allocations)', () => {
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36') as any;
    decoder.start();

    const sizes = [4096, 2048, 4096, 1024, 4096];
    for (const size of sizes) {
      const block = new Float32Array(size);
      for (let i = 0; i < size; i++) {
        block[i] = 0.25 * Math.sin((2 * Math.PI * 1700 * i) / sampleRate);
      }
      expect(() => decoder.processSamples(block)).not.toThrow();
    }

    // Scratch buffer settles on the largest block size and is reused
    expect(decoder.demodScratch.length).toBe(4096);
  });

  test('new session after start() cannot read any sample produced before the reset', () => {
    // Regression: previously the demodulated circular buffer survived reset,
    // so the first line of the new session could be decoded from pre-reset
    // samples (cross-session line/color artifacts).
    const decoder = new SSTVDecoder(sampleRate, 'ROBOT36') as any;
    decoder.start();

    // Session 1: several blocks of distinctive audio
    for (let b = 0; b < 4; b++) {
      const block = new Float32Array(4096);
      for (let i = 0; i < block.length; i++) {
        block[i] = 0.4 * Math.sin((2 * Math.PI * (1200 + b * 100) * i) / sampleRate);
      }
      decoder.processSamples(block);
    }
    const writePosBefore = decoder.bufferWritePos;
    expect(writePosBefore).toBe(4 * 4096);

    // End session 1 and begin session 2
    decoder.stop();
    decoder.reset();
    decoder.start();

    expect(decoder.bufferWritePos).toBe(0);
    expect(decoder.lastSyncPos).toBe(-1);
    expect(decoder.getStats().currentLine).toBe(0);

    // Every sample the new session can read must be zero until it writes its
    // own audio — no residue from session 1 anywhere in the ring buffers.
    const ringSize: number = decoder.bufferSize;
    for (let pos = 0; pos < ringSize; pos++) {
      expect(decoder.audioBuffer[pos]).toBe(0);
      expect(decoder.demodulatedBuffer[pos]).toBe(0);
    }

    // And the first real block of session 2 is stored starting at position 0
    const freshBlock = new Float32Array(1024).fill(0.3);
    decoder.processSamples(freshBlock);
    expect(decoder.bufferWritePos).toBe(1024);
  });
});
