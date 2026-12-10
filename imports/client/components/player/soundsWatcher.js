import {reduce, find, isEqual, each, intersection} from 'lodash';

export let soundsWatcher = (props) => {
  // 1 DETECT SOUNDS ADDED
  each(props.array1, sound => {
    if (!sound) return false

    let oldSound = find(props.array2, {'_id': sound._id})
    if (!oldSound && props.added) {
      return props.added(sound)
    }
  })

  // 2 DETECT SOUNDS DELETED
  each(props.array2, sound => {
    if (!sound) return false

    let newSound = find(props.array1, {'_id': sound._id})
    if (!newSound) {
      // always return here: without a current version of the sound there is
      // nothing meaningful to diff, and calling updated(undefined) downstream
      // used to crash the player mid-cycle.
      if (props.deleted) return props.deleted(sound)
      return false
    }

    // 3 DETECT SOUNDS UPDATED
    let res = reduce(newSound, (result, value, key) => isEqual(value, sound[key]) ? result : result.concat(key), [])

    if (res.length === 0) return

    if (intersection(['code', 'muted'], res).length > 0)  {
      if (props.updated) {
        console.log(`${newSound.name} updated, prop ${res[0]} changed`)
        return props.updated(newSound, res[0])
      }
    } else if (props.nothing) {
      return props.nothing(newSound, res[0])
    }
  })
}
