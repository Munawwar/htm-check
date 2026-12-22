import { Component } from 'preact'
import { html } from 'htm/preact'

/**
 * @typedef {{ label: string, count: number, disabled?: boolean, onIncrement: () => void }} CounterProps
 */

/** @param {CounterProps} props */
export function Counter({ label, count, disabled, onIncrement }) {
	return html`
		<div class="counter ${count > 0 ? 'has-count' : ''}" data-count=${count} aria-live="polite">
			<span class="label">${label}: ${count}</span>
			<button
				type="button"
				disabled=${disabled}
				onClick=${e => {
					if (!e.currentTarget.disabled) onIncrement()
				}}
			>
				+1
			</button>
		</div>
	`
}

/** @param {{ title: string, children: import('preact').ComponentChildren }} props */
export function Layout({ title, children }) {
	return html`
		<section class="layout">
			<header><h1>${title}</h1></header>
			<main>${children}</main>
		</section>
	`
}

export function StaticBanner() {
	return html`<aside role="note">Ready</aside>`
}

export class Stepper extends Component {
	/** @param {{ value: number }} props */
	constructor(props) {
		super(props)
	}
	render() {
		return html`<output>${this.props.value}</output>`
	}
}
