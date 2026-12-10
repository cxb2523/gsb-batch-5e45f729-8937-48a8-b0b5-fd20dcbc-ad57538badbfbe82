/**
 * A connection-tracking mock of the WebAudio API.
 *
 * Unlike the plain object mocks in mocks.ts, these classes emulate the
 * connect()/disconnect() graph semantics of real AudioNodes so that tests
 * can verify the exact wiring of the audio graph (which connections exist,
 * how often they were made and whether they accumulate over time).
 *
 * Importing this module also registers the mock constructors as globals
 * (e.g. GainNode) so that instanceof-checks against WebAudio interfaces
 * inside the code under test resolve to the mock classes, and flags the
 * environment as WebAudio-capable for the feature detection in webaudio-helper.
 */
import { vi } from "vitest";

export type MockConnection = {
    from: MockAudioNode;
    to: unknown;
    output: number;
    input: number;
};

export class MockAudioParam {
    value = 0;
    cancelScheduledValues = vi.fn(() => this );
    setValueAtTime = vi.fn(( value: number ) => { this.value = value; return this; });
    linearRampToValueAtTime = vi.fn(( value: number ) => { this.value = value; return this; });
    exponentialRampToValueAtTime = vi.fn(( value: number ) => { this.value = value; return this; });
    setTargetAtTime = vi.fn(( value: number ) => { this.value = value; return this; });
}

export class MockAudioNode {
    __ctx: MockAudioContext;

    constructor( ctx: MockAudioContext ) {
        this.__ctx = ctx;
    }

    connect( dest: unknown, output = 0, input = 0 ): unknown {
        this.__ctx.__connections.push({ from: this, to: dest, output, input });
        return dest;
    }

    disconnect( dest?: unknown ): void {
        const connections = this.__ctx.__connections;
        for ( let i = connections.length - 1; i >= 0; --i ) {
            if ( connections[ i ].from === this && ( dest === undefined || connections[ i ].to === dest )) {
                connections.splice( i, 1 );
            }
        }
    }
}

export class MockGainNode extends MockAudioNode {
    gain = new MockAudioParam();
}

export class MockBiquadFilterNode extends MockAudioNode {
    type: BiquadFilterType = "lowpass";
    frequency = new MockAudioParam();
    Q = new MockAudioParam();
    gain = new MockAudioParam();
    detune = new MockAudioParam();
}

export class MockOscillatorNode extends MockAudioNode {
    type: OscillatorType = "sine";
    frequency = new MockAudioParam();
    onended: (() => void ) | null = null;
    start = vi.fn();
    stop = vi.fn();
    noteOn = vi.fn();
    noteOff = vi.fn();
}

export class MockAudioBufferSourceNode extends MockAudioNode {
    buffer: unknown = null;
    loop = false;
    playbackRate = new MockAudioParam();
    onended: (() => void ) | null = null;
    start = vi.fn();
    stop = vi.fn();
    noteOn = vi.fn();
    noteOff = vi.fn();
}

export class MockStereoPannerNode extends MockAudioNode {
    pan = new MockAudioParam();
}

export class MockChannelSplitterNode extends MockAudioNode {}
export class MockChannelMergerNode extends MockAudioNode {}

export class MockDelayNode extends MockAudioNode {
    delayTime = new MockAudioParam();
}

export class MockWaveShaperNode extends MockAudioNode {
    curve: Float32Array | null = null;
}

export class MockAnalyserNode extends MockAudioNode {
    fftSize = 2048;
}

export class MockAudioContext {
    currentTime = 0;
    sampleRate = 44100;
    destination = new MockAudioNode( this );
    __connections: MockConnection[] = [];

    createGain(): MockGainNode { return new MockGainNode( this ); }
    // legacy non-standards method (see webaudio-helper feature detection)
    createGainNode(): MockGainNode { return new MockGainNode( this ); }
    createBiquadFilter(): MockBiquadFilterNode { return new MockBiquadFilterNode( this ); }
    createOscillator(): MockOscillatorNode { return new MockOscillatorNode( this ); }
    createBufferSource(): MockAudioBufferSourceNode { return new MockAudioBufferSourceNode( this ); }
    createStereoPanner(): MockStereoPannerNode { return new MockStereoPannerNode( this ); }
    createChannelSplitter(): MockChannelSplitterNode { return new MockChannelSplitterNode( this ); }
    createChannelMerger(): MockChannelMergerNode { return new MockChannelMergerNode( this ); }
    createDelay(): MockDelayNode { return new MockDelayNode( this ); }
    createWaveShaper(): MockWaveShaperNode { return new MockWaveShaperNode( this ); }
    createAnalyser(): MockAnalyserNode { return new MockAnalyserNode( this ); }
}

// register the mock constructors as globals so instanceof-checks against WebAudio
// interfaces inside the code under test (e.g. "mod.input instanceof GainNode")
// resolve to the mock classes
( globalThis as any ).GainNode = MockGainNode;

// flag the environment as WebAudio-capable for the feature detection in webaudio-helper
if ( typeof window !== "undefined" && !( "AudioContext" in window )) {
    ( window as any ).AudioContext = MockAudioContext;
}
