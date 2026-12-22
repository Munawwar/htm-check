import { html } from 'htm/preact'

interface PillProps {
	label: string
	active?: boolean
	onSelect: (id: number) => void
}

export function Pill({ label, active, onSelect }: PillProps) {
	return html`
		<button
			type="button"
			class=${active ? 'pill active' : 'pill'}
			onClick=${(e: MouseEvent) => {
				e.preventDefault()
				onSelect(1)
			}}
		>
			${label}
		</button>
	`
}

export const renderedPill = html`<${Pill} label="Go" active=${true} onSelect=${id => console.log(id.toFixed())} />`
