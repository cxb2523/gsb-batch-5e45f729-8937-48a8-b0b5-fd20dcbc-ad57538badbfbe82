import React from 'react';

import { isNumber } from 'lodash';
import styled from 'styled-components';

import { Meteor } from 'meteor/meteor'

import Knob from './knob/Knob';
import { updateParamsInCode } from '../code/updateParamsInCode';

// current value of a parameter variable: persisted knob value wins (a value of
// 0 is valid), otherwise fall back to the live tone parameter.
let currentVarValue = variable => {
  if (isNumber(variable[1].persistedValue)) return variable[1].persistedValue
  return variable[1][variable[0]]
}

export default class MixTable extends React.Component {
  constructor(props){
    super(props)
  }

  changeValue = (tone, i, value) => {
    let variable = tone.options.vars[i]
    if (!variable || !variable[1]) return

    let nameProp = variable[0]
    if (isNumber(variable[1].persistedValue)) variable[1].persistedValue = value
    else variable[1][nameProp] = value

    if (!variable[1].amithesame) variable[1].amithesame = 0
    variable[1].amithesame = variable[1].amithesame + 1

    Meteor.call('tones.update', tone)
  }

  saveParamsTone = tone => {
    if (!tone || !tone._id || !tone.soundId) return false
    updateParamsInCode(tone.soundId, tone._id)
  }

	render() {
		return (
      <Table>
        {this.props.tones.map(tone => (
          <SoundMixer key={tone.soundId}>
            <SoundName>{tone.name}</SoundName>
            <div>
               {(tone.options && tone.options.vars) && tone.options.vars.map((v,i) =>
                  <Knob
                    key={`${tone._id}-${i}`}
                    name={v[0]}
                    val={currentVarValue(v)}
                    min={v[2]}
                    max={v[3]}
                    step={v[4]}
                    initVal={v[5]}
                    onValueChange={this.changeValue.bind(this, tone, i)} />
               )}
            </div>
            <div onClick={this.saveParamsTone.bind(this, tone)}>save</div>
          </SoundMixer>
          )
        )}
        <Clear></Clear>
      </Table>
		)
	}
}

//
// CSS
//

const Table = styled.div`

`;

const Clear = styled.div`
  clear: both;
`;

const SoundName = styled.div`
  padding: 10px;
  background: #dfdfdf;
  text-align: center;
`;

const SoundMixer = styled.div`
  background: #f3f3f3;
  max-width: 50%;
  margin: 5px;
  float: left;
`;
