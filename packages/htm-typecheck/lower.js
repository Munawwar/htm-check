import path from 'node:path'
import { extractTemplates, parseHtmTemplate } from '../htm-parser/index.js'
import { KNOWN_HTML_TAGS } from '../htm-lint/rules.js'

const DATA_ATTR_MEMBER =
	'[key: `data-${string}`]: JSX.Signalish<string | number | boolean | null | undefined>;'

const HELPER_BODY_DTS = `
type __HtmElProps<K extends string> =
	K extends keyof JSX.IntrinsicElements
		? JSX.IntrinsicElements[K] | null
		: K extends \`\${string}-\${string}\`
			? (JSX.HTMLAttributes<HTMLElement> & Record<string, any>) | null
			: never;

type __HtmCompProps<P> =
	keyof P extends never
		? (Attributes & { children?: ComponentChildren }) | null
		: {} extends Omit<P, "children">
			? (Attributes & ("children" extends keyof P ? P : P & { children?: ComponentChildren })) | null
			: Attributes & ("children" extends keyof P ? P : P & { children?: ComponentChildren });

declare global {
	function __htmEl<K extends string>(
		tag: K,
		props: __HtmElProps<K>,
		...children: ComponentChildren[]
	): VNode<any>;

	function __htmComp<T extends ComponentType<any> | keyof JSX.IntrinsicElements>(
		tag: T,
		props: T extends new (props: infer P, ...args: any[]) => any
			? __HtmCompProps<P>
			: T extends ComponentType<infer P>
				? __HtmCompProps<P>
				: T extends keyof JSX.IntrinsicElements
					? JSX.IntrinsicElements[T] | null
					: never,
		...children: ComponentChildren[]
	): VNode<any>;
}

export {};
`

/**
 * Build the ambient virtual helper declaration injected in memory for Preact JSX + Component checking.
 * Augments Preact's HTMLAttributes / SVGAttributes interfaces directly instead of intersecting
 * `& __HtmDataAttrs` on every element call, avoiding TypeScript's costly intersection-merging path.
 *
 * @param {string} projectDir
 * @param {{ pkgDir: string, major: number }} preactInfo
 * @returns {string}
 */
export function buildPreactHelperDts(projectDir, preactInfo) {
	let augmentation
	if (preactInfo.major >= 11) {
		augmentation = `
declare module "preact" {
	interface HTMLAttributes<RefType extends EventTarget = EventTarget> {
		${DATA_ATTR_MEMBER}
	}
	interface SVGAttributes<Target extends EventTarget = SVGElement> {
		${DATA_ATTR_MEMBER}
	}
}
`
	} else {
		const rel = path.relative(projectDir, path.join(preactInfo.pkgDir, 'src/jsx.js')).replace(/\\/g, '/')
		const jsxSpec = rel.startsWith('.') ? rel : `./${rel}`
		augmentation = `
declare module ${JSON.stringify(jsxSpec)} {
	namespace JSXInternal {
		interface HTMLAttributes<RefType extends EventTarget = EventTarget> {
			${DATA_ATTR_MEMBER}
		}
		interface SVGAttributes<Target extends EventTarget = SVGElement> {
			${DATA_ATTR_MEMBER}
		}
	}
}
`
	}

	return `import type { JSX, ComponentType, Attributes, ComponentChildren, VNode } from "preact";\n${augmentation}${HELPER_BODY_DTS}`
}

/**
 * @typedef {{ genStart: number, genEnd: number, origStart: number, origEnd: number, exact: boolean }} SpanSegment
 */

class SourceBuilder {
	constructor() {
		/** @type {string[]} */
		this.chunks = []
		this.offset = 0
		/** @type {SpanSegment[]} */
		this.segments = []
	}

	/**
	 * Append original source text verbatim (exact 1-to-1 character offset mapping).
	 * @param {string} text
	 * @param {number} origStart
	 * @param {number} origEnd
	 */
	appendExact(text, origStart, origEnd) {
		if (!text) return
		const genStart = this.offset
		const genEnd = genStart + text.length
		this.chunks.push(text)
		this.offset = genEnd
		this.segments.push({ genStart, genEnd, origStart, origEnd, exact: true })
	}

	/**
	 * Append synthesized text mapped to a fallback original span.
	 * @param {string} text
	 * @param {number} origStart
	 * @param {number} origEnd
	 */
	appendSynthetic(text, origStart, origEnd) {
		if (!text) return
		const genStart = this.offset
		const genEnd = genStart + text.length
		this.chunks.push(text)
		this.offset = genEnd
		this.segments.push({ genStart, genEnd, origStart, origEnd, exact: false })
	}

	toString() {
		return this.chunks.join('')
	}
}

/**
 * Map a generated [genStart, genEnd] range back to original source offsets.
 * @param {SpanSegment[]} segments
 * @param {number} genStart
 * @param {number} genEnd
 * @returns {{ start: number, end: number }}
 */
export function mapGeneratedSpan(segments, genStart, genEnd) {
	if (!segments.length) return { start: genStart, end: genEnd }

	const startSeg = findSegment(segments, genStart)
	const safeEnd = Math.max(genStart, genEnd)
	const endSeg = findSegment(segments, safeEnd > genStart ? safeEnd - 1 : genStart)

	if (!startSeg) return { start: 0, end: 0 }

	if (startSeg === endSeg) {
		if (startSeg.exact) {
			const origStart = startSeg.origStart + (genStart - startSeg.genStart)
			const origEnd = Math.min(startSeg.origEnd, origStart + Math.max(0, safeEnd - genStart))
			return { start: origStart, end: Math.max(origStart, origEnd) }
		}
		return { start: startSeg.origStart, end: startSeg.origEnd }
	}

	const origStart = startSeg.exact
		? startSeg.origStart + (genStart - startSeg.genStart)
		: startSeg.origStart
	const origEnd = endSeg
		? endSeg.exact
			? Math.min(endSeg.origEnd, endSeg.origStart + (safeEnd - endSeg.genStart))
			: endSeg.origEnd
		: startSeg.origEnd

	return { start: origStart, end: Math.max(origStart, origEnd) }
}

/**
 * Binary search for the segment covering `genPos`.
 * @param {SpanSegment[]} segments
 * @param {number} genPos
 * @returns {SpanSegment | null}
 */
function findSegment(segments, genPos) {
	let lo = 0
	let hi = segments.length - 1
	while (lo <= hi) {
		const mid = (lo + hi) >> 1
		const seg = segments[mid]
		if (genPos < seg.genStart) hi = mid - 1
		else if (genPos >= seg.genEnd) lo = mid + 1
		else return seg
	}
	if (lo > 0) return segments[lo - 1]
	return segments[0] || null
}

/**
 * Trim whitespace text nodes the same way htm/src/build.mjs does.
 * @param {string} value
 * @returns {string}
 */
function trimHtmText(value) {
	return value.replace(/^\s*\n\s*|\s*\n\s*$/g, '')
}

/**
 * Escape raw static text for emission inside a JS template literal (`...`).
 * @param {string} value
 * @returns {string}
 */
function escapeTemplateLiteralText(value) {
	return value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
}

/**
 * Lower all htm tagged templates in `source` into Virtual Typed-JS with span mappings.
 * Preserves the exact `.js` / `.ts` file extension so ESM relative imports never break.
 *
 * @param {string} source
 * @param {{ tags?: string[], strictTags?: boolean }} [options]
 * @returns {{
 *   code: string,
 *   changed: boolean,
 *   segments: SpanSegment[],
 *   templateRanges: { start: number, end: number }[],
 * }}
 */
export function lowerSource(source, options = {}) {
	const allTemplates = extractTemplates(source, options)
	if (!allTemplates.length) {
		return { code: source, changed: false, segments: [], templateRanges: [], parsedTemplates: [] }
	}

	const builder = new SourceBuilder()
	/** @type {Map<import('../htm-parser/extract.js').TemplateMatch, ReturnType<typeof parseHtmTemplate>>} */
	const parsedByTpl = new Map()

	/**
	 * Return direct child templates contained strictly within [rangeStart, rangeEnd],
	 * skipping templates nested inside those direct children.
	 * @param {number} rangeStart
	 * @param {number} rangeEnd
	 */
	function getDirectTemplatesInRange(rangeStart, rangeEnd) {
		const result = []
		let cursor = rangeStart
		for (const tpl of allTemplates) {
			if (tpl.start < rangeStart || tpl.end > rangeEnd) continue
			if (tpl.start < cursor) continue
			result.push(tpl)
			cursor = tpl.end
		}
		return result
	}

	/**
	 * Emit raw code within [rangeStart, rangeEnd], recursively lowering any nested htm templates.
	 * @param {number} rangeStart
	 * @param {number} rangeEnd
	 */
	function emitCodeRange(rangeStart, rangeEnd) {
		const innerTemplates = getDirectTemplatesInRange(rangeStart, rangeEnd)
		let cursor = rangeStart
		for (const tpl of innerTemplates) {
			if (tpl.start > cursor) {
				builder.appendExact(source.slice(cursor, tpl.start), cursor, tpl.start)
			}
			emitTemplate(tpl)
			cursor = tpl.end
		}
		if (cursor < rangeEnd) {
			builder.appendExact(source.slice(cursor, rangeEnd), cursor, rangeEnd)
		}
	}

	/**
	 * Lower a single htm TemplateMatch into `(void html, ...)`.
	 * @param {import('../htm-parser/extract.js').TemplateMatch} tpl
	 */
	function emitTemplate(tpl) {
		const parsed = parseHtmTemplate(tpl.quasis, tpl.expressions)
		parsedByTpl.set(tpl, parsed)
		const { children } = parsed
		const meaningfulRoots = filterMeaningfulChildren(children)

		builder.appendSynthetic('(void ', tpl.tagStart, tpl.tagEnd)
		builder.appendExact(tpl.tagName, tpl.tagStart, tpl.tagEnd)
		builder.appendSynthetic(', ', tpl.tagStart, tpl.tagEnd)

		if (meaningfulRoots.length === 0) {
			builder.appendSynthetic('undefined', tpl.start, tpl.end)
		} else if (meaningfulRoots.length === 1) {
			emitTemplateNode(meaningfulRoots[0], tpl)
		} else {
			builder.appendSynthetic('[', tpl.start, tpl.end)
			for (let i = 0; i < meaningfulRoots.length; i++) {
				if (i > 0) builder.appendSynthetic(', ', tpl.start, tpl.end)
				emitTemplateNode(meaningfulRoots[i], tpl)
			}
			builder.appendSynthetic(']', tpl.start, tpl.end)
		}

		builder.appendSynthetic(')', tpl.start, tpl.end)
	}

	/**
	 * Filter out comments and empty newline-only whitespace text nodes.
	 * @param {import('../htm-parser/parse.js').TemplateNode[]} nodes
	 */
	function filterMeaningfulChildren(nodes) {
		const out = []
		for (const node of nodes) {
			if (node.type === 'comment') continue
			if (node.type === 'text') {
				const trimmed = trimHtmText(node.value)
				if (!trimmed) continue
				out.push({ ...node, value: trimmed })
				continue
			}
			out.push(node)
		}
		return out
	}

	/**
	 * @param {import('../htm-parser/parse.js').TemplateNode} node
	 * @param {import('../htm-parser/extract.js').TemplateMatch} tpl
	 */
	function emitTemplateNode(node, tpl) {
		if (node.type === 'text') {
			builder.appendSynthetic(JSON.stringify(node.value), node.start, node.end)
			return
		}
		if (node.type === 'expr') {
			const expr = tpl.expressions[node.exprIndex]
			builder.appendSynthetic('(', node.start, node.end)
			emitCodeRange(expr.start, expr.end)
			builder.appendSynthetic(')', node.start, node.end)
			return
		}
		if (node.type === 'element') {
			emitElement(node, tpl)
		}
	}

	/**
	 * @param {import('../htm-parser/parse.js').ElementNode} el
	 * @param {import('../htm-parser/extract.js').TemplateMatch} tpl
	 */
	function emitElement(el, tpl) {
		const meaningfulChildren = filterMeaningfulChildren(el.children)

		// Invalid JSX fragment syntax `<>...</>` — emit array of children so inner expressions still type-check
		if (el.isFragmentSyntax) {
			builder.appendSynthetic('[', el.openStart, el.openEnd)
			for (let i = 0; i < meaningfulChildren.length; i++) {
				if (i > 0) builder.appendSynthetic(', ', el.openStart, el.openEnd)
				emitTemplateNode(meaningfulChildren[i], tpl)
			}
			builder.appendSynthetic(']', el.openStart, el.openEnd)
			return
		}

		const isComponent = el.tagExprIndex >= 0
		const helperName = isComponent ? '__htmComp' : '__htmEl'
		const elFallbackEnd = el.closeEnd >= 0 ? el.closeEnd : el.openEnd

		builder.appendSynthetic(`${helperName}(`, el.openStart, el.openEnd)

		// 1. Tag argument
		if (isComponent) {
			const tagExpr = tpl.expressions[el.tagExprIndex]
			builder.appendSynthetic('(', el.tagStart, el.tagEnd)
			emitCodeRange(tagExpr.start, tagExpr.end)
			builder.appendSynthetic(')', el.tagStart, el.tagEnd)
		} else {
			const normalizedTag =
				el.namespace === 'html' && el.tag && KNOWN_HTML_TAGS.has(el.tag.toLowerCase())
					? el.tag.toLowerCase()
					: el.tag || ''
			builder.appendSynthetic(JSON.stringify(normalizedTag), el.tagStart, el.tagEnd)
		}

		builder.appendSynthetic(', ', el.openStart, el.openEnd)

		// 2. Props argument
		const hasExplicitChildrenProp = el.attributes.some(a => a.type === 'attr' && a.name === 'children')
		const passChildrenInProps = isComponent && meaningfulChildren.length > 0 && !hasExplicitChildrenProp
		const hasProps = el.attributes.length > 0 || passChildrenInProps

		if (!hasProps) {
			builder.appendSynthetic('null', el.openStart, el.openEnd)
		} else {
			builder.appendSynthetic('{ ', el.openStart, el.openEnd)
			let propCount = 0
			for (const attr of el.attributes) {
				if (propCount > 0) builder.appendSynthetic(', ', attr.type === 'spread' ? attr.start : attr.nameStart, attr.type === 'spread' ? attr.end : attr.nameEnd)
				propCount++

				if (attr.type === 'spread') {
					const expr = tpl.expressions[attr.exprIndex]
					builder.appendSynthetic('...(', attr.start, attr.end)
					emitCodeRange(expr.start, expr.end)
					builder.appendSynthetic(')', attr.start, attr.end)
					continue
				}

				builder.appendSynthetic(JSON.stringify(attr.name), attr.nameStart, attr.nameEnd)
				builder.appendSynthetic(': ', attr.nameStart, attr.nameEnd)
				emitAttrValue(attr, tpl)
			}

			if (passChildrenInProps) {
				if (propCount > 0) builder.appendSynthetic(', ', el.openStart, el.openEnd)
				builder.appendSynthetic('"children": ', el.openStart, el.openEnd)
				if (meaningfulChildren.length === 1) {
					emitTemplateNode(meaningfulChildren[0], tpl)
				} else {
					builder.appendSynthetic('[', el.openStart, elFallbackEnd)
					for (let i = 0; i < meaningfulChildren.length; i++) {
						if (i > 0) builder.appendSynthetic(', ', el.openStart, elFallbackEnd)
						emitTemplateNode(meaningfulChildren[i], tpl)
					}
					builder.appendSynthetic(']', el.openStart, elFallbackEnd)
				}
			}

			builder.appendSynthetic(' }', el.openStart, el.openEnd)
		}

		// 3. Rest children arguments (for intrinsic elements, or components that also had an explicit `children` prop)
		if (!passChildrenInProps && meaningfulChildren.length > 0) {
			for (const child of meaningfulChildren) {
				builder.appendSynthetic(', ', child.start, child.end)
				emitTemplateNode(child, tpl)
			}
		}

		builder.appendSynthetic(')', el.openStart, elFallbackEnd)
	}

	/**
	 * @param {import('../htm-parser/parse.js').AttrNode} attr
	 * @param {import('../htm-parser/extract.js').TemplateMatch} tpl
	 */
	function emitAttrValue(attr, tpl) {
		if (attr.isBooleanShorthand) {
			builder.appendSynthetic('true', attr.nameStart, attr.nameEnd)
			return
		}
		if (attr.valueParts.length === 0) {
			builder.appendSynthetic('""', attr.valueStart, attr.valueEnd)
			return
		}
		if (attr.valueParts.length === 1) {
			const part = attr.valueParts[0]
			if (part.type === 'text') {
				builder.appendSynthetic(JSON.stringify(part.value), part.start, part.end)
			} else {
				const expr = tpl.expressions[part.exprIndex]
				builder.appendSynthetic('(', part.start, part.end)
				emitCodeRange(expr.start, expr.end)
				builder.appendSynthetic(')', part.start, part.end)
			}
			return
		}

		// Multi-part attribute value like `class="btn ${active ? 'on' : ''}"`
		builder.appendSynthetic('`', attr.valueStart, attr.valueEnd)
		for (const part of attr.valueParts) {
			if (part.type === 'text') {
				builder.appendSynthetic(escapeTemplateLiteralText(part.value), part.start, part.end)
			} else {
				const expr = tpl.expressions[part.exprIndex]
				builder.appendSynthetic('${(', part.start, part.end)
				emitCodeRange(expr.start, expr.end)
				builder.appendSynthetic(')}', part.start, part.end)
			}
		}
		builder.appendSynthetic('`', attr.valueStart, attr.valueEnd)
	}

	emitCodeRange(0, source.length)

	return {
		code: builder.toString(),
		changed: true,
		segments: builder.segments,
		templateRanges: allTemplates.map(t => ({ start: t.start, end: t.end })),
		parsedTemplates: allTemplates.map(t => parsedByTpl.get(t) || parseHtmTemplate(t.quasis, t.expressions)),
	}
}

/**
 * Strip internal ambient helper names if TypeScript echoes them in diagnostic messages.
 * @param {string} message
 * @returns {string}
 */
export function cleanTsDiagnosticMessage(message) {
	return message
		.replace(/__HtmDataAttrs/g, 'HtmDataAttributes')
		.replace(/__HtmElProps<[^>]+>/g, 'IntrinsicElementProps')
		.replace(/__HtmCompProps<[^>]+>/g, 'ComponentProps')
}

export const LINT_RULES_THAT_SUPPRESS_OVERLAPPING_TS = new Set([
	'htm/duplicate-attribute',
	'htm/uninterpolated-component',
	'htm/invalid-element-name',
	'htm/jsx-curly-syntax',
	'htm/string-event-handler',
])

/**
 * Suppress noisy secondary TypeScript diagnostics that overlap a clearer `htm/*` lint error
 * on the same file/range. Works for both CLI diagnostics (with `filePath`) and single-file LSP diagnostics.
 * @template {{ filePath?: string | null, code: string, start: number, end: number }} T
 * @param {{ filePath?: string | null, code: string, start: number, end: number }[]} lintDiagnostics
 * @param {T[]} typeDiagnostics
 * @returns {T[]}
 */
export function deduplicateOverlappingTypeErrors(lintDiagnostics, typeDiagnostics) {
	const suppressing = lintDiagnostics.filter(d => LINT_RULES_THAT_SUPPRESS_OVERLAPPING_TS.has(d.code))
	if (!suppressing.length) return typeDiagnostics

	return typeDiagnostics.filter(td => {
		return !suppressing.some(
			ld =>
				(!ld.filePath || !td.filePath || ld.filePath === td.filePath) &&
				td.start <= ld.end &&
				td.end >= ld.start,
		)
	})
}
