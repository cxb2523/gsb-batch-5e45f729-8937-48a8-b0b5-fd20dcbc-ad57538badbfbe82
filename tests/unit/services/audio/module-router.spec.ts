import { describe, it, expect, vi, beforeEach } from "vitest";
import {
    MockAudioContext, MockAudioNode, MockConnection
} from "../../mocks/audio-context";

const { mockConnectAnalysers } = vi.hoisted(() => ({
    mockConnectAnalysers: vi.fn(() => false ),
}));

// the router is tested in isolation, the AudioService only provides the
// connectAnalysers() flag
vi.mock( "@/services/audio-service", () => ({
    connectAnalysers: mockConnectAnalysers,
}));

import ModuleFactory from "@/model/factories/module-factory";
import { applyRouting } from "@/services/audio/module-router";
import type { InstrumentModules } from "@/model/types/instrument-modules";
import type { Instrument } from "@/model/types/instrument";

/* helpers */

const createInstrumentModules = ( ctx: MockAudioContext, withPanner = true ): InstrumentModules => ({
    panner    : ( withPanner ? ctx.createStereoPanner() : undefined ) as unknown as StereoPannerNode,
    overdrive : ModuleFactory.createOverdrive( ctx as unknown as BaseAudioContext ),
    eq        : ModuleFactory.createEQ( ctx as unknown as BaseAudioContext ),
    filter    : ModuleFactory.createFilter( ctx as unknown as BaseAudioContext ),
    delay     : ModuleFactory.createDelay( ctx as unknown as BaseAudioContext ),
    analyser  : ctx.createAnalyser() as unknown as AnalyserNode,
    voices    : [],
    output    : ctx.createGain() as unknown as GainNode,
});

const createModuleProps = () => ({
    filter: {
        enabled: false, frequency: 8000, q: 1, speed: 1, depth: 50,
        type: "lowpass", lfoType: "off",
    } as Instrument["filter"],
    delay: {
        enabled: false, type: 0, feedback: 0.5, dry: 1, cutoff: 1200, time: 0.5, offset: 0,
    } as Instrument["delay"],
    eq: {
        enabled: false, lowGain: 0, midGain: 0, highGain: 0,
    } as Instrument["eq"],
    overdrive: {
        enabled: false, color: 4000, drive: 0.8, preBand: 1, postCut: 8000,
    } as Instrument["overdrive"],
});

/**
 * the nodes whose outgoing connections form the instruments effect chain
 * (all other connections in the graph are internal to the modules and
 * were created once at construction time)
 */
const getChainSources = ( modules: InstrumentModules ): Set<unknown> => new Set([
    modules.output,
    modules.panner,
    modules.eq.output,
    ( modules.overdrive.overdrive as any ).output,
    modules.filter.filter,
    modules.delay.delay.output,
    modules.analyser,
].filter( Boolean ));

const getChainEdges = ( ctx: MockAudioContext, modules: InstrumentModules ): MockConnection[] => {
    const sources = getChainSources( modules );
    return ctx.__connections.filter( connection => sources.has( connection.from ));
};

/**
 * compute the exact set of edges the effect chain should consist of for
 * the current enabled-state of the given modules
 */
const getExpectedEdges = ( modules: InstrumentModules, destination: MockAudioNode, useAnalyser: boolean ): [ unknown, unknown ][] => {
    const edges: [ unknown, unknown ][] = [];
    let last: unknown = modules.output;

    if ( modules.panner ) {
        edges.push([ modules.output, modules.panner ]);
        last = modules.panner;
    }
    if ( modules.eq.eqEnabled ) {
        edges.push([ last, modules.eq.lowBand ]);
        edges.push([ last, modules.eq.midBand ]);
        edges.push([ last, modules.eq.highBand ]);
        last = modules.eq.output;
    }
    if ( modules.overdrive.overdriveEnabled ) {
        edges.push([ last, ( modules.overdrive.overdrive as any ).input ]);
        last = ( modules.overdrive.overdrive as any ).output;
    }
    if ( modules.filter.filterEnabled ) {
        edges.push([ last, modules.filter.filter ]);
        last = modules.filter.filter;
    }
    if ( modules.delay.delayEnabled ) {
        edges.push([ last, modules.delay.delay.input ]);
        last = modules.delay.delay.output;
    }
    if ( useAnalyser ) {
        edges.push([ last, modules.analyser ]);
        edges.push([ modules.analyser, destination ]);
    } else {
        edges.push([ last, destination ]);
    }
    return edges;
};

const expectChainToMatchState = ( ctx: MockAudioContext, modules: InstrumentModules,
    destination: MockAudioNode, useAnalyser: boolean ): void => {

    const expected = getExpectedEdges( modules, destination, useAnalyser );
    const actual   = getChainEdges( ctx, modules );

    // every expected connection exists exactly once
    expected.forEach(([ from, to ]) => {
        const matches = actual.filter( c => c.from === from && c.to === to );
        expect( matches.length ).toBe( 1 );
    });
    // and no other connections exist in the chain
    const unexpected = actual.filter( c => !expected.some(([ from, to ]) => from === c.from && to === c.to ));
    expect( unexpected ).toEqual([]);
};

const expectNoDuplicateConnections = ( ctx: MockAudioContext ): void => {
    const seen = new Set<string>();
    ctx.__connections.forEach( c => {
        const key = `${( c.from as any ).__id ??= Math.random()}->${( c.to as any ).__id ??= Math.random()}@${c.output}:${c.input}`;
        expect( seen.has( key )).toBe( false );
        seen.add( key );
    });
};

/* tests */

describe( "module-router", () => {
    let ctx: MockAudioContext;
    let modules: InstrumentModules;
    let destination: MockAudioNode;
    let props: ReturnType<typeof createModuleProps>;

    const applyAllConfigurations = (): void => {
        ModuleFactory.applyConfiguration( "filter",    modules, props.filter,    destination as unknown as AudioNode );
        ModuleFactory.applyConfiguration( "delay",     modules, props.delay,     destination as unknown as AudioNode );
        ModuleFactory.applyConfiguration( "eq",        modules, props.eq,        destination as unknown as AudioNode );
        ModuleFactory.applyConfiguration( "overdrive", modules, props.overdrive, destination as unknown as AudioNode );
    };

    beforeEach(() => {
        mockConnectAnalysers.mockReturnValue( false );
        ctx         = new MockAudioContext();
        modules     = createInstrumentModules( ctx );
        destination = ctx.createGain();
        props       = createModuleProps();
    });

    describe( "initial routing", () => {
        it( "should route the instrument output directly to the destination when all modules are disabled", () => {
            applyRouting( modules, destination as unknown as AudioNode );

            expect( getChainEdges( ctx, modules )).toEqual([
                { from: modules.output, to: modules.panner, output: 0, input: 0 },
                { from: modules.panner, to: destination,    output: 0, input: 0 },
            ]);
        });

        it( "should route the instrument output directly to the destination when stereo panning is unsupported", () => {
            modules = createInstrumentModules( ctx, false );
            applyRouting( modules, destination as unknown as AudioNode );

            expect( getChainEdges( ctx, modules )).toEqual([
                { from: modules.output, to: destination, output: 0, input: 0 },
            ]);
        });
    });

    describe( "toggling modules on and off", () => {
        const MODULE_FLAGS = {
            eq: "eqEnabled",
            overdrive: "overdriveEnabled",
            filter: "filterEnabled",
            delay: "delayEnabled",
        } as const;
        type ModuleKey = keyof typeof MODULE_FLAGS;

        const isEnabled = ( module: ModuleKey ): boolean =>
            ( modules[ module ] as unknown as Record<string, boolean> )[ MODULE_FLAGS[ module ]];

        it.each( Object.keys( MODULE_FLAGS ) as ModuleKey[])( "should immediately insert the %s module into the chain when enabled", ( module ) => {
            applyRouting( modules, destination as unknown as AudioNode );

            props[ module ].enabled = true;
            applyAllConfigurations();

            expect( isEnabled( module )).toBe( true );
            expectChainToMatchState( ctx, modules, destination, false );
        });

        it.each( Object.keys( MODULE_FLAGS ) as ModuleKey[])( "should completely remove the %s module from the chain when disabled", ( module ) => {
            props[ module ].enabled = true;
            applyAllConfigurations();
            expectChainToMatchState( ctx, modules, destination, false );

            props[ module ].enabled = false;
            applyAllConfigurations();

            expect( isEnabled( module )).toBe( false );
            // the chain should be exactly what it was when the module was never enabled
            expectChainToMatchState( ctx, modules, destination, false );
            expect( getChainEdges( ctx, modules )).toEqual([
                { from: modules.output, to: modules.panner, output: 0, input: 0 },
                { from: modules.panner, to: destination,    output: 0, input: 0 },
            ]);
        });

        it( "should reflect the interface state in the chain after arbitrary enable/disable sequences", () => {
            // deterministic pseudo random sequence of toggles
            let seed = 42;
            const rand = (): number => ( seed = ( seed * 1103515245 + 12345 ) & 0x7fffffff ) / 0x7fffffff;
            const keys = [ "eq", "overdrive", "filter", "delay" ] as const;

            for ( let step = 0; step < 200; ++step ) {
                const toggles = Math.floor( rand() * 3 );
                for ( let t = 0; t < toggles; ++t ) {
                    const key = keys[ Math.floor( rand() * keys.length )];
                    props[ key ].enabled = !props[ key ].enabled;
                }
                applyAllConfigurations();

                expectChainToMatchState( ctx, modules, destination, false );
                expectNoDuplicateConnections( ctx );
            }
        });

        it( "should keep the track audible after rapid repeated toggling of all modules", () => {
            for ( let i = 0; i < 100; ++i ) {
                props.eq.enabled        = !props.eq.enabled;
                props.overdrive.enabled = !props.overdrive.enabled;
                props.filter.enabled    = !props.filter.enabled;
                props.delay.enabled     = !props.delay.enabled;
                applyAllConfigurations();
            }
            // all modules were toggled an even amount of times and are disabled again
            expectChainToMatchState( ctx, modules, destination, false );
            expect( getChainEdges( ctx, modules )).toEqual([
                { from: modules.output, to: modules.panner, output: 0, input: 0 },
                { from: modules.panner, to: destination,    output: 0, input: 0 },
            ]);
        });
    });

    describe( "resource usage", () => {
        it( "should not accumulate connections when reapplying the same configuration", () => {
            props.eq.enabled        = true;
            props.overdrive.enabled = true;
            props.filter.enabled    = true;
            props.delay.enabled     = true;
            applyAllConfigurations();

            const countAfterEnabled = ctx.__connections.length;

            // simulate prolonged parameter tweaking / repeated state application
            for ( let i = 0; i < 50; ++i ) {
                applyAllConfigurations();
            }
            expect( ctx.__connections.length ).toBe( countAfterEnabled );
        });

        it( "should keep the total connection count stable across prolonged enable/disable cycles", () => {
            const baseline = ctx.__connections.length;

            for ( let i = 0; i < 100; ++i ) {
                props.eq.enabled        = i % 2 === 0;
                props.overdrive.enabled = i % 3 === 0;
                props.filter.enabled    = i % 5 === 0;
                props.delay.enabled     = i % 7 === 0;
                applyAllConfigurations();
            }
            // the amount of connections should equal the construction-time
            // connections plus the connections of the current chain state
            const expected = baseline + getExpectedEdges( modules, destination, false ).length;
            expect( ctx.__connections.length ).toBe( expected );
        });

        it( "should leave the audio graph untouched when the topology is unchanged", () => {
            props.filter.enabled = true;
            applyAllConfigurations();

            const outputDisconnect = vi.spyOn( modules.output, "disconnect" );
            const filterDisconnect = vi.spyOn( modules.filter.filter, "disconnect" );

            // repeated application of the unchanged state (e.g. dragging a
            // parameter knob) should not tear down and rebuild the graph
            applyAllConfigurations();
            applyRouting( modules, destination as unknown as AudioNode );

            expect( outputDisconnect ).not.toHaveBeenCalled();
            expect( filterDisconnect ).not.toHaveBeenCalled();
        });

        it( "should rebuild the graph when the topology changes", () => {
            applyRouting( modules, destination as unknown as AudioNode );

            const outputDisconnect = vi.spyOn( modules.output, "disconnect" );

            props.filter.enabled = true;
            applyAllConfigurations();

            expect( outputDisconnect ).toHaveBeenCalled();
            expectChainToMatchState( ctx, modules, destination, false );
        });
    });

    describe( "parameter changes", () => {
        it( "should apply delay parameter changes immediately without disturbing other modules", () => {
            props.filter.enabled = true;
            props.delay.enabled  = true;
            applyAllConfigurations();

            const filterDisconnect = vi.spyOn( modules.filter.filter, "disconnect" );
            const outputDisconnect = vi.spyOn( modules.output, "disconnect" );

            props.delay.time     = 0.75;
            props.delay.feedback = 0.25;
            ModuleFactory.applyConfiguration( "delay", modules, props.delay, destination as unknown as AudioNode );

            // parameters were applied onto the module...
            expect( modules.delay.delay.delay ).toBeCloseTo( 0.75 );
            expect( modules.delay.delay.feedback ).toBeCloseTo( 0.25 );
            // ...without tearing down the chain
            expect( filterDisconnect ).not.toHaveBeenCalled();
            expect( outputDisconnect ).not.toHaveBeenCalled();
            expectChainToMatchState( ctx, modules, destination, false );
        });

        it( "should apply filter parameter changes immediately without disturbing other modules", () => {
            props.filter.enabled = true;
            props.delay.enabled  = true;
            applyAllConfigurations();

            const delayDisconnect = vi.spyOn( modules.delay.delay.output, "disconnect" );

            props.filter.frequency = 440;
            props.filter.q         = 12;
            ModuleFactory.applyConfiguration( "filter", modules, props.filter, destination as unknown as AudioNode );

            expect( modules.filter.filter.frequency.value ).toBe( 440 );
            expect( modules.filter.filter.Q.value ).toBe( 12 );
            expect( delayDisconnect ).not.toHaveBeenCalled();
            expectChainToMatchState( ctx, modules, destination, false );
        });
    });

    describe( "analyser routing", () => {
        it( "should insert the analyser into the chain when analysers are connected", () => {
            mockConnectAnalysers.mockReturnValue( true );
            applyRouting( modules, destination as unknown as AudioNode );

            expect( getChainEdges( ctx, modules )).toEqual([
                { from: modules.output,   to: modules.panner,   output: 0, input: 0 },
                { from: modules.panner,   to: modules.analyser, output: 0, input: 0 },
                { from: modules.analyser, to: destination,      output: 0, input: 0 },
            ]);
        });

        it( "should update the chain when the analyser connection is toggled", () => {
            applyRouting( modules, destination as unknown as AudioNode );
            expectChainToMatchState( ctx, modules, destination, false );

            mockConnectAnalysers.mockReturnValue( true );
            applyRouting( modules, destination as unknown as AudioNode );
            expectChainToMatchState( ctx, modules, destination, true );

            mockConnectAnalysers.mockReturnValue( false );
            applyRouting( modules, destination as unknown as AudioNode );
            expectChainToMatchState( ctx, modules, destination, false );
        });
    });

    describe( "multiple instruments", () => {
        it( "should route each instrument independently", () => {
            const otherModules = createInstrumentModules( ctx );
            applyRouting( modules,      destination as unknown as AudioNode );
            applyRouting( otherModules, destination as unknown as AudioNode );

            const otherOutputDisconnect = vi.spyOn( otherModules.output, "disconnect" );

            // toggling a module on one instrument should not affect the other
            props.filter.enabled = true;
            applyAllConfigurations();

            expect( otherOutputDisconnect ).not.toHaveBeenCalled();
            expectChainToMatchState( ctx, modules,      destination, false );
            expectChainToMatchState( ctx, otherModules, destination, false );
        });
    });
});
