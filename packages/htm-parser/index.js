export { discoverHtmTagNames, extractTemplates } from './extract.js'
export { parseHtmTemplate, resolveChildrenNamespace, resolveElementNamespace, VOID_HTML_TAGS } from './parse.js'

/**
 * Compute 1-based line and column from a 0-based character offset.
 * @param {string} source
 * @param {number} offset
 * @returns {{ line: number, column: number }}
 */
export function offsetToLineColumn(source, offset) {
	const clamped = Math.max(0, Math.min(offset, source.length))
	let line = 1
	let lastNewline = -1
	for (let i = 0; i < clamped; i++) {
		if (source.charCodeAt(i) === 10) {
			line++
			lastNewline = i
		}
	}
	return { line, column: clamped - lastNewline }
}
