// Microtonal Fabric
//
// Copyright (c) Sergey A Kryukov, 2017-2021
//
// http://www.SAKryukov.org
// http://www.codeproject.com/Members/SAKryukov
// https://github.com/SAKryukov
// https://github.com/SAKryukov/microtonal-fabric

class Instrument extends ModulatorSet {

    #implementation = {
        sustain: soundDefinitionSet.playControl.minimalSustain,
        gainCompensation: { },
        transposition: 0,
        // Runtime "Play with" switch states, keyed by playControl.usage id.
        // They are intentionally independent of instrument data and must
        // survive loading another timbre so the heard graph matches the
        // toggle buttons currently shown in the UI.
        usageEnabled: Object.fromEntries(
            Object.values(soundDefinitionSet.playControl.usage).map(usageId => [usageId, true])),
        // index -> { on, frequency, dynamicGain } for keys currently held.
        noteStates: new Map(),
    };

    constructor(frequencySet, tonalSystem) { // frequencySet = { first, last, startingFrequency }
        super();
        const isFrequencySetArray = frequencySet.constructor == Array
        if (isFrequencySetArray && !tonalSystem)
            tonalSystem = frequencySet.length;
        this.#implementation.tones = new Map();
        const context = new AudioContext();
        this.context = context;
        this.#implementation.compensationMasterGainNode = new GainNode(context, { gain: 1 });
        this.#implementation.masterGain = new GainNode(context, { gain: 1 });
        //compensation:
        const compensation = (() => {
            const compensation = (f) => {
                if (!this.#implementation.gainCompensation || !this.#implementation.gainCompensation.middleFrequency) return 1;
                const shift = f - this.#implementation.gainCompensation.middleFrequency;
                const g0 = this.#implementation.gainCompensation.lowFrequencyCompensationGain;
                const g1 = this.#implementation.gainCompensation.highFrequencyCompensationGain;
                const f0 = this.#implementation.gainCompensation.lowFrequency;
                const f1 = this.#implementation.gainCompensation.lowFrequency;
                const factor0 = (g0 - 1) / Math.pow(f0 - this.#implementation.gainCompensation.middleFrequency, 2);
                const factor1 = (g1 - 1) / Math.pow(f1 - this.#implementation.gainCompensation.middleFrequency, 2);
                if (shift < 0)
                    return 1 + factor0 * Math.pow(shift, 2);
                else                
                    return 1 + factor1 * Math.pow(shift, 2);
            } //compensation
            return compensation;
        })(); //setupGain
        this.#implementation.compensateToneGains = () => {
            for (let [_, tone] of this.#implementation.tones)
                tone.gainCompensation = compensation(tone.frequency); 
        }; //this.#implementation.compensateToneGains
        if (isFrequencySetArray) {
            let index = 0;
            for (let frequency of frequencySet) {
                const tone = new Tone(context, frequency, compensation(frequency));
                this.#implementation.tones.set(index, tone);
                tone.connect(this.#implementation.compensationMasterGainNode, 1);
                ++index;
            } //loop tones
        } else
            for (let index = frequencySet.first; index <= frequencySet.last; ++index) {
                const frequency = frequencySet.startingFrequency * Math.pow(2, index / tonalSystem);
                const tone = new Tone(context, frequency, compensation(frequency));
                this.#implementation.tones.set(index, tone);
                tone.connect(this.#implementation.compensationMasterGainNode, 1);
            } //loop tones
        this.#implementation.transpose = value => {
            this.#implementation.transposition = value;
            if (!this.#implementation.lastDataset) return;
            let index = 0;
            for (let [_, tone] of this.#implementation.tones) {
                const frequency = isFrequencySetArray ? frequencySet[index] * Math.pow(2, value / tonalSystem):
                    frequencySet.startingFrequency * Math.pow(2, (index + value) / tonalSystem);
                tone.transpose(frequency, compensation(frequency));
                ++index;
            } //loop
            this.data = this.#implementation.lastDataset;
        }; //this.#implementation.transpose
        this.#implementation.changeFrequencies = (indexFrom, indexTo, list) => {
            if (!isFrequencySetArray) return;
            const saveTransposition = this.#implementation.transposition;
            this.#implementation.transpose(0);
            try {
                let indexInList = 0;
                for (let index = indexFrom; index <= indexTo; ++index) {
                    const tone = this.#implementation.tones.get(index);
                    if (!tone) break;
                    const frequency = list[indexInList++];
                    frequencySet[index] = frequency;
                    tone.transpose(frequency, compensation(frequency));
                } //loop    
            } finally {
                this.#implementation.transpose(saveTransposition);
            } //exception
        } //this.#implementation.changeFrequencies
        this.#implementation.compensationMasterGainNode.connect(this.#implementation.masterGain);
        const oscillatorTypeFourier = soundDefinitionSet.OscillatorType.getValue(0).name; //default
        this.#implementation.setWaveform = (oscillator) => {
            let wave;
            if (!oscillator.type || oscillator.type == oscillatorTypeFourier) {
                const harmonics = oscillator.Fourier;
                const re = new Float32Array(harmonics.length + 1);
                const im = new Float32Array(harmonics.length + 1);
                re[0] = 0;
                im[0] = 0;
                for (let index in harmonics) {
                    const arrayIndex = parseInt(index) + 1;
                    const angle = harmonics[index].phase * Math.PI / 180;
                    re[arrayIndex] = harmonics[index].amplitude * Math.cos(angle) / 100; 
                    im[arrayIndex] = harmonics[index].amplitude * Math.sin(angle) / 100; 
                } //loop
                wave = context.createPeriodicWave(re, im);
            } else
                wave = oscillator.type;
            for (let [_, tone] of this.#implementation.tones)
                tone.waveform = wave;    
        } //this.#implementation.setWaveform
        this.#implementation.filterChain = new ChainNode(this.#implementation.masterGain, context.destination);
        this.#implementation.setFilterUsage = enable => this.#implementation.filterChain.isEnabled = enable;
        this.#implementation.setGainCompensation = (gainCompensation, saveValues) => {
            this.#implementation.gainCompensation = gainCompensation;
            this.#implementation.compensationMasterGainNode.gain.value = gainCompensation.masterGain;
            this.#implementation.compensateToneGains();
            if (saveValues)
                this.#implementation.savedGainCompensationValues = gainCompensation;
        } //this.#implementation.setGainCompensation
        this.#implementation.setGainCompensationUsage = enable => {
            if (enable && this.#implementation.savedGainCompensationValues)
                this.#implementation.setGainCompensation(this.#implementation.savedGainCompensationValues, false);
            else if (!enable && typeof defaultInstrument !== "undefined")
                // SoundBuilder provides the neutral default; other consumers
                // of the shared engine may not load default-instrument.js.
                this.#implementation.setGainCompensation(defaultInstrument.gainCompensation, false);
            // Enabling without saved values (or disabling where no neutral
            // default exists): leave the currently applied compensation.
        }; //this.#implementation.setGainCompensationUsage
        this.#implementation.setFilterChain = filterData => {
            // ChainNode owns a stable pooled set of BiquadFilterNodes and
            // performs the full route replacement itself.
            this.#implementation.filterChain.populate(filterData);
        } //this.#implementation.setFilterChain
        this.#implementation.setFilterChain(soundDefinitionSet.defaultFilterSet);
        // Re-apply every runtime enable switch to the freshly built graph.
        this.#implementation.applyUsage = () => {
            const usage = soundDefinitionSet.playControl.usage;
            const enabled = this.#implementation.usageEnabled;
            for (let [_, tone] of this.#implementation.tones) {
                tone.frequencyModulationEnable = enabled[usage.frequencyModulation];
                tone.amplitudeModulationEnable = enabled[usage.amplitudeModulation];
                tone.gainEnvelopeEnable = enabled[usage.gainEnvelope];
                tone.detuneEnvelopeEnable = enabled[usage.detuneEnvelope];
                tone.frequencyModulationEnvelopeEnable = enabled[usage.frequencyModulationEnvelope];
                tone.amplitudeModulationEnvelopeEnable = enabled[usage.amplitudeModulationEnvelope];
            } //loop tones
            // The instrument-level (absolute-frequency) modulator sets live
            // on this ModulatorSet itself and must follow the same switches.
            this.frequencyModulationEnable = enabled[usage.frequencyModulation];
            this.amplitudeModulationEnable = enabled[usage.amplitudeModulation];
            this.#implementation.filterChain.isEnabled = enabled[usage.filters];
            this.#implementation.setGainCompensationUsage(enabled[usage.gainCompensation]);
        }; //this.#implementation.applyUsage
        // Re-trigger the current envelopes/modulation for notes still held
        // after a dataset swap, so held voices immediately follow the new
        // settings instead of keeping the previous automation timeline.
        this.#implementation.refreshHeldNotes = () => {
            for (let [index, state] of this.#implementation.noteStates) {
                if (!state.on) continue;
                const tone = this.#implementation.tones.get(index);
                if (tone)
                    tone.play(true, state.frequency, state.dynamicGain);
            } //loop held notes
        }; //this.#implementation.refreshHeldNotes
        this.#implementation.deactivate = _ => {
            for (let [_, tone] of this.#implementation.tones)
                tone.deactivate();
            super.baseDeactivate();
            this.#implementation.filterChain.deactivate();
            this.#implementation.noteStates.clear();
            this.#implementation.compensationMasterGainNode.disconnect();
            this.#implementation.masterGain.disconnect();
        }; //this.#implementation.deactivate
        this.#implementation.silence = _ => {
            for (let [_, tone] of this.#implementation.tones)
                tone.play(false);
            for (let state of this.#implementation.noteStates.values())
                state.on = false;
        }; //this.#implementation.silence
    } //constructor

    play(on, index, frequency, dynamicGain) {
        const state = this.#implementation.noteStates.get(index) || { on: false };
        state.on = !!on;
        if (on) {
            state.frequency = frequency;
            state.dynamicGain = dynamicGain;
        } //if
        this.#implementation.noteStates.set(index, state);
        this.#implementation.tones.get(index).play(on, frequency, dynamicGain);
    } //play
    pitchShift(index, frequency) { this.#implementation.tones.get(index).pitchShift(frequency); }

    playWith(usage, enable) {
        this.#implementation.usageEnabled[usage] = !!enable;
        switch (usage) {
            case soundDefinitionSet.playControl.usage.frequencyModulation:
                for (let [_, tone] of this.#implementation.tones)
                    tone.frequencyModulationEnable = enable;
                this.frequencyModulationEnable = enable; // absolute-frequency modulators of the instrument itself
                return;
            case soundDefinitionSet.playControl.usage.amplitudeModulation:
                for (let [_, tone] of this.#implementation.tones)
                    tone.amplitudeModulationEnable = enable;
                this.amplitudeModulationEnable = enable;
                return;
            case soundDefinitionSet.playControl.usage.gainEnvelope:
                for (let [_, tone] of this.#implementation.tones)
                    tone.gainEnvelopeEnable = enable;
                return;
            case soundDefinitionSet.playControl.usage.detuneEnvelope:
                for (let [_, tone] of this.#implementation.tones)
                    tone.detuneEnvelopeEnable = enable;
                return;
            case soundDefinitionSet.playControl.usage.frequencyModulationEnvelope:
                for (let [_, tone] of this.#implementation.tones)
                    tone.frequencyModulationEnvelopeEnable = enable;
                return;
            case soundDefinitionSet.playControl.usage.amplitudeModulationEnvelope:
                for (let [_, tone] of this.#implementation.tones)
                    tone.amplitudeModulationEnvelopeEnable = enable;
                return;
            case soundDefinitionSet.playControl.usage.filters: return this.#implementation.setFilterUsage(enable);
            case soundDefinitionSet.playControl.usage.gainCompensation: return this.#implementation.setGainCompensationUsage(enable);
            default: return;
        } //switch
    } //playWith

    set data(dataset) {
        this.#implementation.lastDataset = dataset;
        if (dataset.gainCompensation && dataset.gainCompensation.middleFrequency)
            this.#implementation.setGainCompensation(dataset.gainCompensation, true);
        this.#implementation.setWaveform(dataset.oscillator);
        for (let [_, tone] of this.#implementation.tones) {
            tone.gainEnvelope = dataset.gainEnvelope;
            tone.detuneEnvelope = dataset.detuneEnvelope;
        } //loop
        super.frequencyModulationData = dataset.frequencyModulation.absoluteFrequency;
        super.amplitudeModulationData = dataset.amplitudeModulation.absoluteFrequency;
        for (let [_, tone] of this.#implementation.tones) {
            // Tone.data installs the relative FM/AM datasets and their
            // envelopes exactly once (the previous code also assigned the
            // same relative datasets a second time, rebuilding every
            // per-key modulator generation on each load).
            tone.data = dataset;
            tone.connectToAudioParameters(tone.frequencyModulatorTarget, tone.amplitudeModulatorTarget);
            super.connectToAudioParameters(tone.frequencyModulatorTarget, tone.amplitudeModulatorTarget);
        } //loop
        this.#implementation.setFilterChain(dataset.filter);
        // Make the audible graph match the current toggle states and let
        // notes still held follow the newly loaded settings immediately.
        this.#implementation.applyUsage();
        this.#implementation.refreshHeldNotes();
    } //set data

    get volume() { return this.#implementation.masterGain.gain.value; }
    set volume(value) { this.#implementation.masterGain.gain.value = value; }

    get sustain() { return this.#implementation.sustain; }
    set sustain(value) {
        for (let [_, tone] of this.#implementation.tones)
            tone.sustain = value;
        this.#implementation.sustain = value;
    } //set sustain

    get frequencies() {
        const result = [];
        for (let [_, tone] of this.#implementation.tones)
            result.push(Math.round(tone.frequency * 10) / 10);
        return result;
    } //get frequencies

    get transposition() { return this.#implementation.transposition; }
    set transposition(value) { this.#implementation.transpose(value); }
    
    changeFrequencies(indexFrom, indexTo, list) {
        this.#implementation.changeFrequencies(indexFrom, indexTo, list);
    }
    
    deactivate() { this.#implementation.deactivate(); }

    silence() { this.#implementation.silence(); }

} //class Instrument
