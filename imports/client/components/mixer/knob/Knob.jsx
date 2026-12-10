import React from 'react';

import Hammer from 'react-hammerjs';
import { clamp, round, throttle } from 'lodash';

require('./knob.sass')

// pick the value the knob should display: persisted knob value when it exists
// (0 is a valid value and must be kept), otherwise the live parameter value.
let displayValue = (props) => {
  if (props.val === undefined || props.val === null) return props.initVal
  return props.val
}

export default class Knob extends React.Component {

  constructor(props){
    super(props)

    let decimals = (this.props.step + "").split(".")[1]
    let precision = decimals ? decimals.length : 0

    let val = displayValue(props)

    this.state = {
      startingVal: 0,
      val: val,
      currentPercentage: 0,
      precision: precision
    }
  }

  componentDidMount () {
    this.updateCurrentPercentage()
  }

  // The mixer reuses knob instances across mute/unmute and save cycles. Keep the
  // knob in sync with the value coming from the data layer so the displayed
  // value always matches the actual sounding parameter. Local drags call
  // onValueChange which eventually flows back through props with the same value,
  // so this does not fight the user's gesture.
  componentWillReceiveProps (nextProps) {
    let next = displayValue(nextProps)
    if (next !== undefined && next !== null && Number(next) !== Number(this.state.val)) {
      this.setState({val: Number(next)}, () => this.updateCurrentPercentage())
      if (this.refs.input) this.refs.input.value = round(Number(next), this.state.precision)
    }
  }

  componentWillUpdate (nextProps, nextState) {
    nextState.variable = nextProps.variable
  }

  //
  // UX : touch management
  //

  throttleHandlePan = throttle(e => { this.handlePan(e) }, 200)

  handlePan = e => {
    e.preventDefault()
    let variator = (this.props.max / 200) * e.deltaY

    this.state.val =  clamp(parseFloat(round(this.state.startingVal + variator, this.state.precision)), this.props.min, this.props.max)

    this.refs.input.value = round(this.state.val, this.state.precision)

    this.changeValue()
  }

  handlePanStart = e => {
    console.log('handlePanStart')
    e.preventDefault()
    this.setState({startingVal: this.state.val})
  }

  modifyValueByInput = e => {
    let parsed = parseFloat(e.target.value)
    if (isNaN(parsed)) return
    this.state.val = parsed

    this.changeValue()
  }

  // UI

  updateCurrentPercentage = () => {
    let aPercent = ( this.props.max - this.props.min ) / 100
    let currentRelativePosition = this.state.val - this.props.min
    let currentPercentage = currentRelativePosition / aPercent

    this.setState({currentPercentage: currentPercentage})
  }

  //
  // DATA FLOW
  //

  changeValue = () => {
    this.updateCurrentPercentage()
    this.props.onValueChange(this.state.val)
  }

	render() {
		return (
      <div className="component-knob">
        <Hammer
          onPan={this.handlePan}
          onPanStart={this.handlePanStart}
          direction="DIRECTION_VERTICAL"
          options={this.state.hammerOptions}>
          <div>
            <div className="name"> {this.props.name} </div>
            <div className="knob" style={{transform: `rotate(${(this.state.currentPercentage * 3.60)}deg)`}}>
            </div>
            <input
              className="number"
              type="number"
              min={this.props.min}
              max={this.props.max}
              step={this.props.step}
              ref="input"
              defaultValue={round(this.state.val, this.state.precision)}
              onChange={this.modifyValueByInput} />
          </div>
        </Hammer>
      </div>
		)
	}
}
