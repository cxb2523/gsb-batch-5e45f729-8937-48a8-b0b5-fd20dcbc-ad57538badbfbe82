// Microtonal Fabric
//
// Copyright (c) Sergey A Kryukov, 2017-2021
//
// http://www.SAKryukov.org
// http://www.codeproject.com/Members/SAKryukov
// https://github.com/SAKryukov
// https://github.com/SAKryukov/microtonal-fabric

// A replaceable filter chain sitting between `upstream` (usually the master
// gain) and `target` (usually the AudioDestinationNode).
//
// The filter nodes are pooled by their stable slot key (the filter type index
// from the instrument data). Loading another timbre updates the pooled nodes
// in place and rewires the whole route deterministically: every old edge is
// removed before the new one is built, so chains can never stack and the
// number of BiquadFilterNodes stays bounded.
//
// When disabled the upstream is connected directly to the target (a true
// unfiltered bypass); enabling rebuilds the route from the most recently
// populated filter data, never from a stale chain.
class ChainNode {

    #implementation = {
        upstream: undefined,
        target: undefined,
        context: undefined,
        pool: new Map(),   // slot key -> BiquadFilterNode
        active: [],        // ordered nodes of the current chain
        isEnabled: true,
    };

    constructor(upstream, target) {
        this.#implementation.upstream = upstream;
        this.#implementation.target = target;
        this.#implementation.context = upstream.context;
    } //constructor

    #keyOf(filterDataElement) {
        return filterDataElement.index != undefined && filterDataElement.index != null
            ? `index:${filterDataElement.index}`
            : `type:${filterDataElement.type}`;
    } //#keyOf

    // Remove every outgoing edge of the upstream and of every pooled filter,
    // then build exactly the current route. This is the single routing
    // authority, so repeated populate()/toggle() calls cannot accumulate
    // connections or leave a previous chain in parallel.
    #route() {
        const impl = this.#implementation;
        try { impl.upstream.disconnect(); } catch (_) { }
        for (let node of impl.pool.values()) {
            try { node.disconnect(); } catch (_) { }
        } //loop
        if (!impl.isEnabled || impl.active.length === 0) {
            impl.upstream.connect(impl.target);
            return;
        } //bypass
        impl.upstream.connect(impl.active[0]);
        for (let index = 0; index < impl.active.length - 1; ++index)
            impl.active[index].connect(impl.active[index + 1]);
        impl.active[impl.active.length - 1].connect(impl.target);
    } //#route

    // filterData: the raw `filter` array from an instrument dataset, with
    // { present, index, type, frequency, Q, gain } elements.
    populate(filterData) {
        const impl = this.#implementation;
        const descriptors = Array.isArray(filterData)
            ? filterData.filter(element => element && element.present)
            : [];
        impl.active = [];
        for (let element of descriptors) {
            const key = this.#keyOf(element);
            let filter = impl.pool.get(key);
            if (!filter) {
                filter = new BiquadFilterNode(impl.context);
                impl.pool.set(key, filter);
            } //if
            filter.type = element.type;
            filter.frequency.value = element.frequency;
            if (element.Q != undefined && element.Q != null)
                filter.Q.value = element.Q;
            if (element.gain != undefined && element.gain != null)
                filter.gain.value = element.gain;
            impl.active.push(filter);
        } //loop
        this.#route();
    } //populate

    get isEnabled() { return this.#implementation.isEnabled; }
    set isEnabled(value) {
        this.#implementation.isEnabled = !!value;
        this.#route();
    } //set isEnabled

    deactivate() {
        const impl = this.#implementation;
        for (let node of impl.pool.values()) {
            try { node.disconnect(); } catch (_) { }
        } //loop
        impl.active = [];
    } //deactivate

} //class ChainNode
