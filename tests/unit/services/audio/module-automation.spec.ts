import { describe, it, expect, vi, beforeEach } from "vitest";
import { MockAudioContext, MockGainNode } from "../../mocks/audio-context";

const { mockConnectAnalysers } = vi.hoisted(() => ({
    mockConnectAnalysers: vi.fn(() => false ),
}));

// module-automation applies routing changes through the router, which
// queries the AudioService for the connectAnalysers() flag
vi.mock( "@/services/audio-service", () => ({
    connectAnalysers: mockConnectAnalysers,
}));

import ModuleFactory from "@/model/factories/module-factory";
import { applyModuleParamChange, getCurrentValueForParam } from "@/services/audio/module-automation";
import {
    DELAY_ENABLED, DELAY_CUTOFF, DELAY_OFFSET, EQ_ENABLED, FILTER_ENABLED, OD_ENABLED,
} from "@/definitions/automatable-parameters";
import type { EffluxAudioEvent } from "@/model/types/audio-event";
import type { Instrument } from "@/model/types/instrument";
import type { InstrumentModules } from "@/model/types/instrument-modules";

const createInstrumentModules = ( ctx: MockAudioContext ): InstrumentModules => ({
    panner    : ctx.createStereoPanner() as unknown as StereoPannerNode,
    overdrive : ModuleFactory.createOverdrive( ctx as unknown as BaseAudioContext ),
    eq        : ModuleFactory.createEQ( ctx as unknown as BaseAudioContext ),
    filter    : ModuleFactory.createFilter( ctx as unknown as BaseAudioContext ),
    delay     : ModuleFactory.createDelay( ctx as unknown as BaseAudioContext ),
    analyser  : ctx.createAnalyser() as unknown as AnalyserNode,
    voices    : [],
    output    : ctx.createGain() as unknown as GainNode,
});

const createAutomationEvent = ( module: string, value: number ): EffluxAudioEvent => ({
    mp: { module, value, glide: false },
    seq: { mpLength: 0 },
}) as unknown as EffluxAudioEvent;

describe( "module-automation", () => {
    let ctx: MockAudioContext;
    let modules: InstrumentModules;
    let instrument: Instrument;
    let destination: MockGainNode;

    beforeEach(() => {
        ctx         = new MockAudioContext();
        modules     = createInstrumentModules( ctx );
        destination = ctx.createGain();
        instrument  = {
            filter: { lfoType: "off" },
        } as unknown as Instrument;
    });

    describe( "getCurrentValueForParam", () => {
        it( "should return the scaled cutoff value for DELAY_CUTOFF", () => {
            modules.delay.delay.cutoff = 11025; // Config.MAX_DELAY_CUTOFF / 2

            expect( getCurrentValueForParam( modules, instrument, DELAY_CUTOFF )).toBeCloseTo( 50 );
        });

        it( "should return the scaled offset value for DELAY_OFFSET", () => {
            modules.delay.delay.offset = 0.25; // Config.MIN_DELAY_OFFSET is -0.5

            expect( getCurrentValueForParam( modules, instrument, DELAY_OFFSET )).toBeCloseTo( 75 );
        });

        it.each([
            [ DELAY_ENABLED,  "delay",     "delayEnabled" ],
            [ EQ_ENABLED,     "eq",        "eqEnabled" ],
            [ FILTER_ENABLED, "filter",    "filterEnabled" ],
            [ OD_ENABLED,     "overdrive", "overdriveEnabled" ],
        ] as [ string, keyof InstrumentModules, string ][])( "should reflect the enabled state for %s", ( param, moduleKey, flag ) => {
            expect( getCurrentValueForParam( modules, instrument, param )).toBe( 0 );

            ( modules[ moduleKey ] as unknown as Record<string, boolean> )[ flag ] = true;

            expect( getCurrentValueForParam( modules, instrument, param )).toBe( 100 );
        });
    });

    describe( "applyModuleParamChange", () => {
        it.each([
            [ DELAY_ENABLED,  "delay",     "delayEnabled" ],
            [ EQ_ENABLED,     "eq",        "eqEnabled" ],
            [ FILTER_ENABLED, "filter",    "filterEnabled" ],
            [ OD_ENABLED,     "overdrive", "overdriveEnabled" ],
        ] as [ string, keyof InstrumentModules, string ][])( "should toggle the module enabled state for %s and update the effect chain", ( param, moduleKey, flag ) => {
            const event = createAutomationEvent( param, 100 );

            applyModuleParamChange(
                ctx as unknown as BaseAudioContext, event, modules, instrument,
                [], 0, destination as unknown as AudioNode
            );
            expect(( modules[ moduleKey ] as unknown as Record<string, boolean> )[ flag ]).toBe( true );

            const disableEvent = createAutomationEvent( param, 0 );
            applyModuleParamChange(
                ctx as unknown as BaseAudioContext, disableEvent, modules, instrument,
                [], 0, destination as unknown as AudioNode
            );
            expect(( modules[ moduleKey ] as unknown as Record<string, boolean> )[ flag ]).toBe( false );
        });

        it( "should insert an enabled module into the effect chain and remove it when disabled", () => {
            applyModuleParamChange(
                ctx as unknown as BaseAudioContext, createAutomationEvent( DELAY_ENABLED, 100 ),
                modules, instrument, [], 0, destination as unknown as AudioNode
            );
            // chain now runs through the delay module
            const panner   = modules.panner as unknown;
            const delayIn  = modules.delay.delay.input as unknown;
            const delayOut = modules.delay.delay.output as unknown;

            expect( ctx.__connections.some( c => c.from === panner && c.to === delayIn )).toBe( true );
            expect( ctx.__connections.some( c => c.from === delayOut && c.to === destination )).toBe( true );

            applyModuleParamChange(
                ctx as unknown as BaseAudioContext, createAutomationEvent( DELAY_ENABLED, 0 ),
                modules, instrument, [], 0, destination as unknown as AudioNode
            );
            // delay module is completely removed from the chain again
            expect( ctx.__connections.some( c => c.to === delayIn )).toBe( false );
            expect( ctx.__connections.some( c => c.from === delayOut )).toBe( false );
            expect( ctx.__connections.some( c => c.from === panner && c.to === destination )).toBe( true );
        });
    });
});
