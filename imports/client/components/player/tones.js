import Tone from 'tone';
import { Meteor } from 'meteor/meteor'

import { Tones } from '/imports/api/tones';
import { each, find, get, isNumber, isFunction, round } from 'lodash';

Meteor.subscribe('tones');

export let getToneType = tone => {
  if (typeof tone === 'number') return 'transport-event'
  else if (typeof tone === 'object' && tone !== null) return 'loop'

  return false
}

// Stop a running tone immediately (on the next transport tick) and release its
// underlying resources. Returns true when something was actually stopped so the
// caller can keep its bookkeeping in sync.
export let stopTone = tone => {
  let type = getToneType(tone)

  if (type === 'loop') {
    // scheduleOnce with time 0 runs at the next transport tick: the stop is
    // effectively immediate and transport-safe, without the ~1 measure delay
    // (and callback pile-up) the old hard-coded "1" caused.
    Tone.Transport.scheduleOnce(() => {
      try {
        if (tone && tone.state && tone.state !== 'stopped') {
          tone.stop()
        }
        if (tone && isFunction(tone.dispose)) {
          tone.dispose()
        }
      } catch (e) {
        console.log('error while stopping tone: ' + e.message)
      }
    }, 0)
    return true
  }

  if (type === 'transport-event') {
    Tone.Transport.clear(tone)
    return true
  }

  return false
}

export let startTone = tone => {
  let type = getToneType(tone)

  if (type === 'loop') {
    // start at the next transport tick so an un-muted sound resumes right away
    // instead of one measure later.
    Tone.Transport.scheduleOnce(() => {
      try {
        if (tone && isFunction(tone.start)) tone.start(0)
      } catch (e) {
        console.log('error while starting tone: ' + e.message)
      }
    }, 0)
  }
}

// dispose every Tone element created while evaluating a sound. Called once the
// owning sound is gone, so nodes do not accumulate across mute/delete cycles.
export let disposeElements = elements => {
  each(elements, element => {
    if (element && isFunction(element.dispose)) {
      try {
        element.dispose()
      } catch (e) {
        console.log('error when dispose() :' + e.message)
      }
    }
    // drop the local reference so the garbage collector can reclaim the node
    element = null
  })
}

// for each option var defined in the o array, apply the init value
export let initTonesModifiers = (vars) => {
  each(vars, v => {
    // ['pitchDecay', synth, 0, 0.5, 0.001 ,->0] which is init value of param
    if (isNumber(v[5])) {
      isNumber(v[1][v[0]]) ? v[1][v[0]] = round(v[5],5) : v[1].value = v[5]
    }
  })
}


// persist the window.tones object to a meteor collection
export let persistTone = tone => {
  if (!get(tone, 'options.vars')) return false

  // rebuild the array instead of splicing it in place: mutating an array while
  // iterating it skips entries, which previously dropped parameters on save.
  tone.options.vars = tone.options.vars.filter(v => {
    if (!v[1]) {
      console.warn(`the options ${v[0]} is not interpreted as its value is null`)
      return false
    }
    if (v[1].value !== undefined) v[1].persistedValue = v[1].value
    return true
  })

  // replace (never accumulate): a sound always maps to exactly one mixer
  // parameter record, so remove any stale row for it before inserting.
  Meteor.call('tones.removeFromSoundId', tone.soundId)
  Meteor.call('tones.insert', tone)
}

// if we have some vars inside the options that changed
// spread the change to value inside  window.tones to modify sound
export let observeTones = () => {
  // keep a single observer per page lifecycle: re-entering the screen must not
  // stack change listeners (which previously leaked and double-applied values).
  if (observeTones.handle) observeTones.handle.stop()

  observeTones.handle = Tones.find().observeChanges({
    changed: function(id, field) {
      let doc = Tones.findOne(id)
      // the tone record can be removed between the change notification and
      // this handler during rapid mute/delete/save sequences: ignore it.
      if (!doc) return

      let tone = find(window.tones, {soundId: doc.soundId})
      // the local sound may already be muted/removed: nothing to drive.
      if (!tone || !get(tone, 'options.vars')) return

      let vars = get(field, 'options.vars')
      if (!vars) return

      each(vars, (v,i) => {
        let local = tone.options.vars[i]
        if (!local || !local[1]) return

        let nameProp = local[0]
        // if the options.vars.variable is a Tone.Param (obj), update its .value prop
        // else if a number, update the number directly
        if (isNumber(v[1].persistedValue)) {
          local[1].value = v[1].persistedValue
        } else if (isNumber(v[1][nameProp])) {
          local[1][nameProp] = v[1][nameProp]
        }
      })
    }
  })

  return observeTones.handle
}

// stop the reactive observer (called when the player leaves the screen)
export let stopObservingTones = () => {
  if (observeTones.handle) {
    observeTones.handle.stop()
    observeTones.handle = null
  }
}
