import { Fragment, render } from 'preact'
import { signal, computed } from '@preact/signals'
import { html } from 'htm/preact'
import { Counter, Layout, StaticBanner, Stepper } from './components.js'

const count = signal(0)
const isBlocked = computed(() => count.value > 10)
const badgeText = computed(() => `Count: ${count.value}`)

/** @type {import('preact').JSX.InputHTMLAttributes<HTMLInputElement>} */
const sharedInputProps = {
	placeholder: 'Type here',
	'aria-label': 'Todo title',
}

/** @type {'h2' | 'h3'} */
const HeadingTag = 'h2'

const items = [
	{ id: 1, name: 'Alpha' },
	{ id: 2, name: 'Beta' },
]

export function App() {
	return html`
		<${Layout} title="Dashboard">
			<${StaticBanner} />
			<${HeadingTag} class="subtitle">Overview<//>
			<${Counter}
				label="Clicks"
				count=${count.value}
				disabled=${isBlocked.value}
				onIncrement=${() => {
					count.value += 1
				}}
			/>
			<${Stepper} value=${count.value} />
			<div data-testid="signal-box" class="box">
				<input type="text" ...${sharedInputProps} disabled=${isBlocked} value=${badgeText} />
				<p>Live signal child: ${count} (${badgeText})</p>
			</div>
			<ul>
				${items.map(
					item => html`<li key=${item.id} data-item=${item.id}>${item.name}</li>`,
				)}
			</ul>
			<table>
				<thead>
					<tr>
						<th>ID</th>
						<th>Name</th>
					</tr>
				</thead>
				<tbody>
					${items.map(
						item => html`
							<tr key=${item.id}>
								<td>${item.id}</td>
								<td>${item.name}</td>
							</tr>
						`,
					)}
				</tbody>
			</table>
			<svg viewBox="0 0 24 24" width="24" height="24">
				<title>Spark</title>
				<defs>
					<linearGradient id="grad">
						<stop offset="0%" stop-color="red" />
					</linearGradient>
				</defs>
				<path d="M0 0 L10 10" stroke-width=${2} />
				<foreignObject width="10" height="10">
					<div><span>Inside SVG</span></div>
				</foreignObject>
			</svg>
			<my-widget class="custom" custom-prop=${42}></my-widget>
			<${Fragment}>
				<span>Part A</span>
				<span>Part B</span>
			<//>
		</${Layout}>
	`
}

export function multiRoot() {
	return html`
		<span class="first">One</span>
		<span class="second">Two</span>
	`
}

/** @param {HTMLElement} root */
export function mount(root) {
	render(html`<${App} />`, root)
}
