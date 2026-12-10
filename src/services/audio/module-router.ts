/**
 * The MIT License (MIT)
 *
 * Igor Zinken 2016-2022 - https://www.igorski.nl
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
 * FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
 * COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
 * IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
 * CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
import { connectAnalysers } from "../audio-service";
import type { InstrumentModules } from "../../model/types/instrument-modules";
import type { WrappedAudioNode } from "../../model/types/audio-modules";

/**
 * Describes the signal chain topology that was last applied onto a given
 * instrument module set. Used to leave the audio graph untouched when the
 * desired topology hasn't changed between invocations (e.g. when merely
 * adjusting effect parameters): tearing down and rebuilding the graph on
 * every parameter change needlessly interrupts the signal path of all
 * modules, including those unaffected by the change.
 */
const appliedRoutings = new WeakMap<InstrumentModules, { topology: string, output: AudioNode }>();

/**
 * apply the routing for the given instrument modules
 * (e.g. toggling devices on/off and connecting them
 * to the corresponding devices)
 *
 * This operation is idempotent: it can be repeated indefinitely without
 * accumulating connections inside the audio graph. When the desired topology
 * is unchanged since the previous invocation, the existing graph is left
 * untouched.
 */
export const applyRouting = ( modules: InstrumentModules, output: AudioNode ): void => {
    const moduleOutput = modules.output; // is voice channel output (pre-FX)
    const panner       = modules.panner; // can be null when unsupported
    const eq           = modules.eq;
    const overdrive    = modules.overdrive.overdrive;
    const filter       = modules.filter.filter;
    const delay        = modules.delay.delay;
    const analyser     = modules.analyser;

    const connectAnalyser = connectAnalysers();

    // describe the desired signal chain topology; when it is unchanged since the
    // previous application, the audio graph already reflects it and can remain as is
    const topology = [
        eq.eqEnabled,
        modules.overdrive.overdriveEnabled,
        modules.filter.filterEnabled,
        modules.delay.delayEnabled,
        connectAnalyser,
    ].join( "|" );

    const applied = appliedRoutings.get( modules );
    if ( applied && applied.topology === topology && applied.output === output ) {
        return;
    }
    appliedRoutings.set( modules, { topology, output });

    // disconnect all existing connections so the chain can be rebuilt from scratch,
    // this ensures repeated applications never accumulate duplicate connections
    analyser.disconnect();
    moduleOutput.disconnect();
    overdrive.disconnect();
    eq.output.disconnect();
    filter.disconnect();
    delay.output.disconnect();

    let lastOutput: AudioNode = moduleOutput;

    if ( panner ) {
        panner.disconnect();
        lastOutput.connect( panner );
        lastOutput = panner; // all other modules are applied post-pan
    }

    if ( eq.eqEnabled ) {
        lastOutput.connect( eq.lowBand );
        lastOutput.connect( eq.midBand );
        lastOutput.connect( eq.highBand );
        lastOutput = eq.output;
    }

    const routes: ( AudioNode | WrappedAudioNode )[] = [];

    if ( modules.overdrive.overdriveEnabled ) {
        routes.push( overdrive );
    }

    if ( modules.filter.filterEnabled ) {
        routes.push( filter );
    }

    if ( modules.delay.delayEnabled ) {
        routes.push( delay );
    }
    routes.push( connectAnalyser ? analyser : output );

    let input: AudioNode;
    routes.forEach( mod => {

        // some signatures are different here
        // Delay and Overdrive have "input" and "output" GainNodes
        // for any other type of connection (e.g. filter) mod is the node
        // @ts-ignore:next-line
        input = ( mod.input instanceof GainNode ) ? mod.input : mod;
        lastOutput.connect( input );
        // @ts-ignore:next-line
        lastOutput = ( mod.output instanceof GainNode ) ? mod.output : mod;
    });

    if ( connectAnalyser ) {
        analyser.connect( output );
    }
};
