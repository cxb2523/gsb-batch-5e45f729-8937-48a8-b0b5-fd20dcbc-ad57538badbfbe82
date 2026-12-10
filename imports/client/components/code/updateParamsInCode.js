import { Meteor } from 'meteor/meteor'
import { each, isNumber } from 'lodash'

import { Tones } from '/imports/api/tones';
Meteor.subscribe('tones');

import { Sounds } from '/imports/api/sounds';
Meteor.subscribe('sounds');

// A sound parameter is declared in the code as an array:
//   ['paramName', target, min, max, step, initValue]
// On save the 6th slot (initValue, index 5) must be replaced with the knob's
// current value while every other slot is preserved.
export let updateParamsInCode = (soundId, toneId) => {
  console.log(soundId, toneId)

  let sound = Sounds.findOne(soundId)
  let tone = Tones.findOne(toneId)

  // both records may be gone if the sound was deleted while saving: nothing
  // to write back in that case.
  if (!sound || !tone || !tone.options || !tone.options.vars) return false

  let values = tone.options.vars.map(v => `${v[0]} - ${v[1][v[0]]} - ${ v[1].persistedValue !== undefined ? v[1].persistedValue : ''}`)
  console.log(values)

  let newCode = sound.code
  each(tone.options.vars, v => {
    let nameProp = v[0]
    // use an explicit undefined check: a persisted value of 0 is valid and must
    // not fall back to the (possibly different) live value.
    let newValue = isNumber(v[1].persistedValue) ? v[1].persistedValue : v[1][nameProp]

    // quote / name / quote, then 5 fields (target, min, max, step, init) which
    // cannot contain commas or brackets, then an optional trailing tail.
    // Negated character classes keep this linear (the old greedy (.+) pattern
    // backtracked catastrophically) and let us target the init slot precisely.
    let regString = `\\[(\\'|\\")${nameProp}(\\'|\\")(\\s*,\\s*[^,\\]]+)(\\s*,\\s*[^,\\]]+)(\\s*,\\s*[^,\\]]+)(\\s*,\\s*[^,\\]]+)(\\s*,\\s*[^,\\]]+?)(\\s*,\\s*[^\\]]*)?\\]`
    let regex = new RegExp(regString,"gi")

    newCode = newCode.replace(regex, (match, q1, q2, target, min, max, step, init, tail) => {
      // keep the init field's leading comma/whitespace, swap only its value
      let newInit = init.replace(/[^,\s][^,]*$/, String(newValue))
      return `[${q1}${nameProp}${q2}${target}${min}${max}${step}${newInit}${tail || ''}]`
    })
  })
  Meteor.call('sounds.updateCode', soundId, newCode)
}
