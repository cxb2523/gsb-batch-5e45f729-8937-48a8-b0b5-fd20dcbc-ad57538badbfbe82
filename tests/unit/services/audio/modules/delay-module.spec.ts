import { describe, it, expect, beforeEach } from "vitest";
import { MockAudioContext, MockDelayNode } from "../../../mocks/audio-context";
import Delay from "@/services/audio/modules/delay-module";

describe( "Delay module", () => {
    let ctx: MockAudioContext;
    let delay: Delay;

    const leftDelay  = (): MockDelayNode => ( delay as any )._leftDelay;
    const rightDelay = (): MockDelayNode => ( delay as any )._rightDelay;

    beforeEach(() => {
        ctx   = new MockAudioContext();
        delay = new Delay( ctx as unknown as BaseAudioContext, {
            type: 0, delay: 0.5, feedback: 0.42, offset: -0.027, cutoff: 1200, dry: 1,
        });
    });

    it( "should expose input and output gain nodes to integrate into an effect chain", () => {
        expect( delay.input ).toBeDefined();
        expect( delay.output ).toBeDefined();
    });

    it( "should connect and disconnect its output to integrate into an effect chain", () => {
        const destination = ctx.createGain();

        delay.connect( destination as unknown as AudioNode );
        expect( ctx.__connections.filter( c => c.from === ( delay.output as unknown ) && c.to === destination ).length ).toBe( 1 );

        delay.disconnect();
        expect( ctx.__connections.filter( c => c.from === ( delay.output as unknown )).length ).toBe( 0 );
    });

    it( "should not accumulate internal connections when repeatedly changing the delay type", () => {
        const baseline = ctx.__connections.length;

        for ( let i = 0; i < 50; ++i ) {
            delay.type = i % 3;
        }
        expect( ctx.__connections.length ).toBe( baseline );
    });

    it( "should apply delay time changes immediately onto both channels", () => {
        delay.delay = 0.75;

        expect( delay.delay ).toBe( 0.75 );
        expect( leftDelay().delayTime.value ).toBe( 0.75 );
        expect( rightDelay().delayTime.value ).toBe( 0.75 );
    });

    it( "should apply the stereo offset relative to the current delay time", () => {
        delay.delay  = 0.5;
        delay.offset = -0.1;

        // a negative offset shortens the left channel delay time
        expect( leftDelay().delayTime.setValueAtTime ).toHaveBeenCalledWith( 0.4, 0 );
        expect( rightDelay().delayTime.setValueAtTime ).toHaveBeenCalledWith( 0.5, 0 );

        delay.offset = 0.2;

        // a positive offset lengthens the right channel delay time
        expect( leftDelay().delayTime.setValueAtTime ).toHaveBeenCalledWith( 0.5, 0 );
        expect( rightDelay().delayTime.setValueAtTime ).toHaveBeenCalledWith( 0.7, 0 );
    });

    it( "should apply feedback, dry and cutoff changes immediately", () => {
        delay.feedback = 0.8;
        expect( delay.feedback ).toBe( 0.8 );

        delay.dry = 0.4;
        expect( delay.dry ).toBe( 0.4 );

        delay.cutoff = 2000;
        expect( delay.cutoff ).toBe( 2000 );
    });
});
