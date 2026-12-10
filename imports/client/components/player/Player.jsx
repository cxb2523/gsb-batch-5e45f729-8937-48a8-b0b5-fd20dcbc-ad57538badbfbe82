import { withTracker } from 'meteor/react-meteor-data';
import { Meteor } from 'meteor/meteor'

import React from 'react';

import Tone from 'tone';
import teoria from 'teoria'
import _ from 'lodash'

import styled from 'styled-components';

import { updateSound, removeSound } from './sounds';
import { soundsWatcher } from './soundsWatcher';
import { observeTones, stopObservingTones } from './tones';

export default class Player extends React.Component {

  constructor(props){
    super(props)
    this.state = {
      codeErrors: false
    }
  }

  componentDidMount () {
    // clean all the meteor collection replication of the window.tones object
    Meteor.call('tones.removeAll')

    Tone.Transport.start('+0.1')
    Tone.Transport.loopEnd = '2m'
    Tone.Transport.loop = true
    window.Tone = Tone

    Tone.context.latencyHint = "interactive"

    observeTones()
  }

  // initializeSounds
  componentWillReceiveProps(nextProps) {
    let a =[this.props.sounds, nextProps.sounds]

    soundsWatcher({
      array1: nextProps.sounds,
      array2: this.props.sounds,
      added: s => {
        updateSound(s)
      },
      updated: (s, p) => {
        let result = updateSound(s)
        result.status === 'err' ? this.setState({codeErrors: result.body}) : this.setState({codeErrors: false})
      },
      deleted: s => {
        removeSound(s)
      },
      nothing: (s, p) => console.log('nothing', p)
    })
  }

  componentWillUnmount () {
    // release the reactive listener so re-entering the screen does not stack
    // observers (each stacked observer would re-apply knob changes).
    stopObservingTones()
    Tone.Transport.stop()
  }

	render() {
    let errors = this.state.codeErrors ? this.state.codeErrors : 'no synthax error'

		return (
      <div>
        <Result error={this.state.codeErrors}> {errors} </Result>
      </div>

    )
  }
}

const Result = styled.p`
  color: ${props => props.error ? 'red' : 'green'};
`;
