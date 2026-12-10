// Microtonal Fabric
//
// Copyright (c) Sergey A Kryukov, 2017-2021
//
// http://www.SAKryukov.org
// http://www.codeproject.com/Members/SAKryukov
// https://github.com/SAKryukov
// https://github.com/SAKryukov/microtonal-fabric

// A set of modulation sources routed through one persistent master-depth gain
// to an audio parameter.
//
// Lifecycle rules (required by the repeated instrument-loading workflow):
//  - the master depth GainNode and the modulation slots are created once and
//    reused across dataset updates;
//  - when a new dataset has fewer modes, surplus slots are muted (depth 0)
//    instead of being destroyed and recreated, so the number of live audio
//    nodes stays bounded by the largest dataset ever loaded;
//  - when a slot is removed for good (full deactivation), its oscillator is
//    stopped and every connection is disconnected;
//  - the enabled/disabled state and the master depth belong to the set and
//    survive dataset replacement, so a toggle never gets silently reset by
//    loading another timbre.
class ModulatorSet {

    #fm = { list: [], master: undefined, enabled: true, masterDepth: 1 };
    #am = { list: [], master: undefined, enabled: true, masterDepth: 1 };
    #sourceFrequency = undefined;

    constructor(audioContext, soundSourceFrequency) {
        if (audioContext)
            this.context = audioContext;
        // For per-key (relative) modulators this is the key frequency; the
        // absolute-frequency instrument-level set passes none.
        this.#sourceFrequency = soundSourceFrequency == null ? undefined : soundSourceFrequency;
    } //constructor

    #state(kind) { return kind === "fm" ? this.#fm : this.#am; }

    #ensureMaster(kind) {
        const state = this.#state(kind);
        if (!state.master)
            state.master = new GainNode(this.context, { gain: 1 });
        return state.master;
    } //#ensureMaster

    #applyMasterGain(kind) {
        const state = this.#state(kind);
        if (!state.master) return;
        state.master.gain.value = state.enabled ? state.masterDepth : 0;
    } //#applyMasterGain

    #reconcile(kind, modulationData) {
        if (!modulationData) return;
        const state = this.#state(kind);
        state.masterDepth = modulationData.masterDepth != undefined && modulationData.masterDepth != null
            ? modulationData.masterDepth : 1;
        const modes = Array.isArray(modulationData.modes) ? modulationData.modes : [];
        const master = this.#ensureMaster(kind);
        // Grow the pool only when the new dataset needs more slots.
        while (state.list.length < modes.length) {
            const modulator = new Modulator(this.context);
            modulator.connect(master);
            state.list.push(modulator);
        } //while
        for (let index = 0; index < state.list.length; ++index) {
            const modulator = state.list[index];
            if (index < modes.length) {
                const dataElement = modes[index];
                let frequency = dataElement.frequency;
                if (this.#sourceFrequency)
                    frequency *= this.#sourceFrequency;
                modulator.frequency = frequency;
                modulator.depth = dataElement.depth;
                modulator.connect(master); // idempotent for an existing edge
            } else {
                // Park surplus slots silently; keep their nodes (and the
                // running oscillators) alive for reuse by a later dataset.
                modulator.depth = 0;
            } //if
        } //loop
        this.#applyMasterGain(kind);
    } //#reconcile

    // interface:

    set frequencyModulationData(dataset) { this.#reconcile("fm", dataset); }
    set amplitudeModulationData(dataset) { this.#reconcile("am", dataset); }

    connectToAudioParameters(frequencyAudioParameter, amplitudeAudioParameter) {
        const connectTo = (kind, audioParameter) => {
            if (!audioParameter) return;
            const state = this.#state(kind);
            const master = this.#ensureMaster(kind);
            for (let modulator of state.list)
                modulator.connect(master);
            master.connect(audioParameter); // duplicate pairs are ignored by WebAudio
            this.#applyMasterGain(kind);
        }; //connectTo
        connectTo("fm", frequencyAudioParameter);
        connectTo("am", amplitudeAudioParameter);
    } //connectToAudioParameters

    set frequencyModulationEnable(enable) {
        this.#fm.enabled = !!enable;
        this.#applyMasterGain("fm");
    } //set frequencyModulationEnable
    get frequencyModulationEnable() { return this.#fm.enabled; }

    set amplitudeModulationEnable(enable) {
        this.#am.enabled = !!enable;
        this.#applyMasterGain("am");
    } //set amplitudeModulationEnable
    get amplitudeModulationEnable() { return this.#am.enabled; }

    baseDeactivate() {
        for (const kind of ["fm", "am"]) {
            const state = this.#state(kind);
            for (let modulator of state.list)
                modulator.deactivate(); // stops the oscillator and disconnects nodes
            state.list.length = 0;
            if (state.master) {
                state.master.disconnect();
                state.master = undefined;
            } //if
        } //loop
    } //baseDeactivate

} //class ModulatorSet
