import { html } from 'htm/preact'

/** @param {{ name: string }} props */
function Greeting({ name }) {
	return html`<p>Hello, ${name}</p>`
}

export const ok = html`<${Greeting} name="World" />`
export const bad = html`<${Greeting} name=${42} />`
