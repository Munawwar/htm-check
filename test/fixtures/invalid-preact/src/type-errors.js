import { Component } from 'preact'
import { signal } from '@preact/signals'
import { html } from 'htm/preact'

/** @param {{ label: string, count: number }} props */
function Counter({ label, count }) {
	return html`<div>${label}: ${count}</div>`
}

/** @param {{ title: string, children: import('preact').ComponentChildren }} props */
function StrictLayout({ title, children }) {
	return html`<section><h1>${title}</h1>${children}</section>`
}

class Stepper extends Component {
	/** @param {{ value: number }} props */
	constructor(props) {
		super(props)
	}
	render() {
		return html`<span>${this.props.value}</span>`
	}
}

const strSignal = signal('hello')
const notAComponent = 123

// 1. Wrong intrinsic attribute type (disabled expects Signalish<boolean | undefined>)
export const badIntrinsicAttr = html`<input type="text" disabled=${'not-a-bool'} />`

// 2. Wrong signal type passed to intrinsic attribute
export const badSignalAttr = html`<input type="text" disabled=${strSignal} />`

// 3. Unknown / typo intrinsic prop
export const bogusIntrinsicProp = html`<div bogusProp=${123}></div>`

// 4. Wrong component prop type
export const badCompProp = html`<${Counter} label="Clicks" count=${'oops'} />`

// 5. Missing required component prop
export const missingCompProp = html`<${Counter} label="Clicks" />`

// 6. Missing required children prop
export const missingChildren = html`<${StrictLayout} title="Empty" />`

// 7. Wrong class component prop type
export const badClassComp = html`<${Stepper} value=${'wrong'} />`

// 8. Non-component value in tag hole
export const badTagHole = html`<${notAComponent} />`

// 9. Contextual event typing catches invalid property on e.currentTarget
export const badEventAccess = html`<button onClick=${e => e.currentTarget.nonExistentProp}>Click</button>`

// 10. Error inside nested html template
export const badNested = html`<ul>${[1, 2].map(n => html`<li tabIndex=${'not-a-number'}>${n}</li>`)}</ul>`

// 11. Normal JS type error outside any template
/** @type {number} */
export const badOutsideJs = 'still-checked'
