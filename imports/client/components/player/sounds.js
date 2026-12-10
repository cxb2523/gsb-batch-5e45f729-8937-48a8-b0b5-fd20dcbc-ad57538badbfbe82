import { Meteor } from 'meteor/meteor'
import { evalCode } from '../code/evalCode';
import { stopTone, startTone, persistTone, initTonesModifiers, disposeElements } from './tones';

import {filter, find, get} from 'lodash';

let tones = []
window.tones = tones

// monotonic per-sound generation counter. Every (re)creation of a sound claims
// a new generation; if an older update finishes after a newer one (e.g. a quick
// mute -> unmute -> delete), its result is discarded so removed/muted sounds
// can never be resurrected by a stale callback.
let generations = {}
let nextGeneration = soundId => {
  generations[soundId] = (generations[soundId] || 0) + 1
  return generations[soundId]
}

// when sound is created or updated, call that function to generate its tone
export let updateSound = (sound) => {

  console.log('updateSound')

  // tear down any previous instance first so we never hold two sounding copies
  // of the same sound (this also keeps window.tones from growing over cycles).
  // keepToneRecord=true: the mixer record is replaced atomically below instead
  // of being deleted on its own.
  removeSound(sound, true)
  console.log('updateSound removeSound')

  // claim the current generation AFTER the teardown so the check below is not
  // invalidated by our own removeSound call.
  let generation = nextGeneration(sound._id)

  if (sound.muted) {
    // a muted sound must disappear from the mixer too: drop its parameter
    // record (the local tone was already torn down above).
    Meteor.call('tones.removeFromSoundId', sound._id)
    return {status:'ok'}
  }

  let result = evalCode(sound.code)

  if (result.status === 'err') return result

  // a mute/delete may have happened while the code was being evaluated:
  // discard this stale instance instead of pushing a sound that should be off.
  if (generation !== generations[sound._id]) {
    disposeElements(get(result, 'body.e') || [])
    return {status:'ok'}
  }

  result = result.body
  result = {soundId: sound._id, name: sound.name, tone: result.c, elementsToDispose: result.e, options: result.o}

  startTone(result.tone)
  console.log('updateSound starttone')

  window.tones.push(result)

  if (get(result, 'options.vars')) initTonesModifiers(result.options.vars)

  persistTone(result)

  return {status:'ok'}
}

// when tone get removed
export let removeSound = (sound, keepToneRecord) => {
  let old = find(window.tones, {'soundId': sound._id})

  // invalidate any in-flight update for this sound so a late callback cannot
  // re-push it after removal. During a sound (re)creation the caller owns the
  // generation, so leave it untouched in that case.
  if (!keepToneRecord) nextGeneration(sound._id)

  if (old) {
    stopTone(old.tone)
    disposeElements(get(old, 'elementsToDispose') || [])
  }

  window.tones = filter(window.tones, t => t.soundId !== sound._id)

  // keepToneRecord is only set while recreating an existing sound (updateSound),
  // which re-inserts the record right after. On a real removal the mixer
  // parameter record must be cleaned up too.
  if (!keepToneRecord) {
    Meteor.call('tones.removeFromSoundId', sound._id)
  }
}
