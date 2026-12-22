import { extractTemplates, parseHtmTemplate, VOID_HTML_TAGS } from '../htm-parser/index.js'
import { KNOWN_HTML_TAGS, KNOWN_MATHML_TAGS, KNOWN_SVG_TAGS } from '../htm-lint/rules.js'
import { lowerSource } from '../htm-typecheck/lower.js'

const PROBE_SENTINEL = '__htm_ac_probe__'

const FALLBACK_ATTR_COMPLETIONS = [
	'class',
	'id',
	'style',
	'title',
	'role',
	'tabIndex',
	'hidden',
	'disabled',
	'name',
	'type',
	'value',
	'placeholder',
	'href',
	'src',
	'alt',
	'key',
	'ref',
	'dangerouslySetInnerHTML',
	'onClick',
	'onInput',
	'onChange',
	'onSubmit',
	'onKeyDown',
	'onKeyUp',
	'onFocus',
	'onBlur',
	'data-',
	'aria-',
]

// LSP CompletionItemKind constants
const COMPLETION_KIND_PROPERTY = 10
const COMPLETION_KIND_CLASS = 7 // Used for HTML/SVG tags

/**
 * Find the innermost htm template containing `offset`.
 * @param {string} source
 * @param {number} offset
 * @param {{ tags?: string[] }} [options]
 */
function findContainingTemplate(source, offset, options) {
	const templates = extractTemplates(source, options)
	let best = null
	for (const tpl of templates) {
		if (offset > tpl.templateStart && offset < tpl.templateEnd) {
			if (!best || (tpl.start >= best.start && tpl.end <= best.end)) {
				best = tpl
			}
		}
	}
	return best
}

/**
 * Check whether `offset` lies inside one of the template's quasi segments (raw HTML text),
 * or inside a spread object literal `...${{ ... }}`.
 * @param {import('../htm-parser/extract.js').TemplateMatch} tpl
 * @param {number} offset
 */
function locateCursorInTemplate(tpl, offset) {
	for (let i = 0; i < tpl.quasis.length; i++) {
		const q = tpl.quasis[i]
		if (offset >= q.start && offset <= q.end) {
			return { kind: 'quasi', quasiIndex: i, quasi: q }
		}
	}
	for (let i = 0; i < tpl.expressions.length; i++) {
		const expr = tpl.expressions[i]
		if (offset >= expr.start && offset <= expr.end) {
			return { kind: 'expression', exprIndex: i, expr }
		}
	}
	return null
}

/**
 * Lightweight prefix scanner inside a template up to `offset` to determine whether
 * the cursor is in a tag name or attribute name position.
 * @param {import('../htm-parser/extract.js').TemplateMatch} tpl
 * @param {number} quasiIndex
 * @param {number} offset
 */
function scanCursorContext(tpl, quasiIndex, offset) {
	const stack = []
	let mode = 'text'
	let quote = ''
	let currentTag = ''
	let currentTagIsComponent = false
	let currentAttr = ''
	let currentTokenStart = offset

	function currentChildNamespace() {
		if (!stack.length) return 'html'
		const top = stack[stack.length - 1]
		if (top.ns === 'svg' && top.tag === 'foreignObject') return 'html'
		return top.ns
	}

	function resolveElNs(parentNs, tag) {
		if (!tag) return parentNs
		const lower = tag.toLowerCase()
		if (parentNs === 'html' && lower === 'svg') return 'svg'
		if (parentNs === 'html' && lower === 'math') return 'mathml'
		return parentNs
	}

	for (let qIdx = 0; qIdx <= quasiIndex; qIdx++) {
		const q = tpl.quasis[qIdx]
		const endPos = qIdx === quasiIndex ? offset : q.end
		const slice = q.raw.slice(0, endPos - q.start)

		for (let i = 0; i < slice.length; i++) {
			const ch = slice[i]
			const absPos = q.start + i

			if (mode === 'comment') {
				if (slice.startsWith('-->', i)) {
					mode = 'text'
					i += 2
				}
				continue
			}

			if (mode === 'text') {
				if (slice.startsWith('<!--', i)) {
					mode = 'comment'
					i += 3
				} else if (ch === '<') {
					if (slice[i + 1] === '/') {
						mode = 'closingTag'
						i++
					} else {
						mode = 'tagName'
						currentTag = ''
						currentTagIsComponent = false
						currentTokenStart = absPos + 1
					}
				}
				continue
			}

			if (mode === 'closingTag') {
				if (ch === '>') {
					if (stack.length) stack.pop()
					mode = 'text'
				}
				continue
			}

			if (mode === 'tagName') {
				if (ch === '>') {
					const ns = resolveElNs(currentChildNamespace(), currentTag)
					if (currentTag && !(ns === 'html' && VOID_HTML_TAGS.has(currentTag.toLowerCase()))) {
						stack.push({ tag: currentTag, ns })
					}
					mode = 'text'
				} else if (ch === '/') {
					mode = 'selfClose'
				} else if (/\s/.test(ch)) {
					mode = 'whitespace'
					currentAttr = ''
					currentTokenStart = absPos + 1
				} else {
					currentTag += ch
				}
				continue
			}

			if (mode === 'selfClose') {
				if (ch === '>') mode = 'text'
				continue
			}

			if (mode === 'whitespace') {
				if (ch === '>') {
					const ns = resolveElNs(currentChildNamespace(), currentTag)
					if ((currentTag || currentTagIsComponent) && !(ns === 'html' && currentTag && VOID_HTML_TAGS.has(currentTag.toLowerCase()))) {
						stack.push({ tag: currentTag, ns })
					}
					mode = 'text'
				} else if (ch === '/') {
					mode = 'selfClose'
				} else if (/\s/.test(ch)) {
					currentAttr = ''
					currentTokenStart = absPos + 1
				} else {
					mode = 'attrName'
					currentAttr = ch
					currentTokenStart = absPos
				}
				continue
			}

			if (mode === 'attrName') {
				if (ch === '=') {
					mode = 'beforeAttrValue'
				} else if (ch === '>') {
					const ns = resolveElNs(currentChildNamespace(), currentTag)
					if ((currentTag || currentTagIsComponent) && !(ns === 'html' && currentTag && VOID_HTML_TAGS.has(currentTag.toLowerCase()))) {
						stack.push({ tag: currentTag, ns })
					}
					mode = 'text'
				} else if (ch === '/') {
					mode = 'selfClose'
				} else if (/\s/.test(ch)) {
					mode = 'afterAttrName'
					currentAttr = ''
					currentTokenStart = absPos + 1
				} else {
					currentAttr += ch
				}
				continue
			}

			if (mode === 'afterAttrName') {
				if (ch === '=') {
					mode = 'beforeAttrValue'
				} else if (ch === '>') {
					const ns = resolveElNs(currentChildNamespace(), currentTag)
					if ((currentTag || currentTagIsComponent) && !(ns === 'html' && currentTag && VOID_HTML_TAGS.has(currentTag.toLowerCase()))) {
						stack.push({ tag: currentTag, ns })
					}
					mode = 'text'
				} else if (ch === '/') {
					mode = 'selfClose'
				} else if (!/\s/.test(ch)) {
					mode = 'attrName'
					currentAttr = ch
					currentTokenStart = absPos
				} else {
					currentTokenStart = absPos + 1
				}
				continue
			}

			if (mode === 'beforeAttrValue') {
				if (/\s/.test(ch)) continue
				if (ch === '"' || ch === "'") {
					quote = ch
					mode = 'attrValue'
				} else if (ch === '>') {
					mode = 'text'
				} else {
					quote = ''
					mode = 'attrValue'
				}
				continue
			}

			if (mode === 'attrValue') {
				if (quote) {
					if (ch === quote) {
						quote = ''
						mode = 'whitespace'
						currentAttr = ''
						currentTokenStart = absPos + 1
					}
				} else if (ch === '>') {
					const ns = resolveElNs(currentChildNamespace(), currentTag)
					if ((currentTag || currentTagIsComponent) && !(ns === 'html' && currentTag && VOID_HTML_TAGS.has(currentTag.toLowerCase()))) {
						stack.push({ tag: currentTag, ns })
					}
					mode = 'text'
				} else if (/\s/.test(ch)) {
					mode = 'whitespace'
					currentAttr = ''
					currentTokenStart = absPos + 1
				}
			}
		}

		// Handle interpolation hole between quasis (only when strictly before target quasi)
		if (qIdx < quasiIndex) {
			if (mode === 'tagName' && !currentTag) {
				currentTagIsComponent = true
				mode = 'whitespace'
			} else if (mode === 'beforeAttrValue') {
				mode = 'attrValue'
			} else if (mode === 'whitespace' || mode === 'attrName') {
				mode = 'whitespace'
			}
		}
	}

	if (mode === 'tagName') {
		return {
			kind: 'tagName',
			prefix: currentTag,
			replaceStart: currentTokenStart,
			replaceEnd: offset,
			namespace: currentChildNamespace(),
		}
	}

	if (mode === 'whitespace' || mode === 'attrName' || mode === 'afterAttrName') {
		const prefix = mode === 'attrName' ? currentAttr : ''
		return {
			kind: 'attrName',
			prefix,
			replaceStart: mode === 'attrName' ? currentTokenStart : offset,
			replaceEnd: offset,
			tagName: currentTag,
			isComponent: currentTagIsComponent,
			namespace: resolveElNs(currentChildNamespace(), currentTag),
		}
	}

	return null
}

/**
 * Determine if the remaining text of the current quasi already closes the open tag (`>` or `/>`)
 * before another `<` starts.
 */
function hasClosingAngleBracketAhead(remainingQuasiText) {
	for (let i = 0; i < remainingQuasiText.length; i++) {
		const ch = remainingQuasiText[i]
		if (ch === '>') return true
		if (ch === '<') return false
	}
	return false
}

/**
 * Build a temporary Virtual Typed-JS probe string + virtual cursor offset for TS prop completions.
 * @param {string} source
 * @param {number} replaceStart
 * @param {number} offset
 * @param {string} prefix
 * @param {boolean} needsClose
 * @param {{ tags?: string[] }} [options]
 * @returns {{ probeCode: string, virtualPos: number } | null}
 */
function buildAttrCompletionProbe(source, replaceStart, offset, prefix, needsClose, options) {
	const suffix = needsClose ? ' />' : ' '
	const scratchSource = source.slice(0, replaceStart) + PROBE_SENTINEL + suffix + source.slice(offset)
	const lowered = lowerSource(scratchSource, options)
	if (!lowered.changed) return null

	const marker = `"${PROBE_SENTINEL}": true`
	const idx = lowered.code.indexOf(marker)
	if (idx === -1) return null

	const replacement = prefix || ' '
	const probeCode = lowered.code.slice(0, idx) + replacement + lowered.code.slice(idx + marker.length)
	const virtualPos = idx + (prefix ? prefix.length : 0)
	return { probeCode, virtualPos }
}

/**
 * Build a completion probe when the cursor is inside a spread object literal `<el ...${{ | }}>`.
 * @param {string} source
 * @param {import('../htm-parser/extract.js').TemplateMatch} tpl
 * @param {number} exprIndex
 * @param {number} offset
 * @param {{ tags?: string[] }} [options]
 */
function buildSpreadCompletionProbe(source, tpl, exprIndex, offset, options) {
	const expr = tpl.expressions[exprIndex]
	const prevQuasi = tpl.quasis[exprIndex]
	if (!prevQuasi || !prevQuasi.raw.trimEnd().endsWith('...')) return null

	const beforeCursor = source.slice(expr.start, offset)
	const trimmed = beforeCursor.trimStart()
	if (!trimmed.startsWith('{')) return null

	const openBraceIdx = expr.start + beforeCursor.indexOf('{')
	const afterOpenBrace = source.slice(openBraceIdx + 1, offset)
	const currentSegment = afterOpenBrace.split(',').at(-1).replace(/^\s*/, '')
	if (currentSegment.includes(':')) return null

	const match = currentSegment.match(/^(['"]?)([A-Za-z0-9:_-]*)$/)
	if (!match) return null
	const [, quoteChar, prefix] = match
	const token = match[0]
	const replaceStart = offset - (quoteChar ? token.length : prefix.length)

	// Replace the entire `...${...}` spread with PROBE_SENTINEL so TS offers the element's/component's props
	const spreadDotsIdx = prevQuasi.start + prevQuasi.raw.lastIndexOf('...')
	const holeEnd = expr.end + 1
	const scratchSource = source.slice(0, spreadDotsIdx) + PROBE_SENTINEL + source.slice(holeEnd)
	const lowered = lowerSource(scratchSource, options)
	if (!lowered.changed) return null

	const marker = `"${PROBE_SENTINEL}": true`
	const idx = lowered.code.indexOf(marker)
	if (idx === -1) return null

	const replacement = prefix || ' '
	const probeCode = lowered.code.slice(0, idx) + replacement + lowered.code.slice(idx + marker.length)
	const virtualPos = idx + (prefix ? prefix.length : 0)
	return { probeCode, virtualPos, prefix, replaceStart, replaceEnd: offset, isSpread: true }
}

/**
 * Compute LSP CompletionItems at `offset` inside an htm template, or `null` if outside templates.
 *
 * @param {string} source
 * @param {number} offset
 * @param {string} filePath
 * @param {import('./ts-service.js').WorkspaceTsService | null} tsService
 * @param {{ tags?: string[] }} [options]
 * @returns {Promise<{
 *   items: { label: string, insertText: string, kind: number, detail?: string, sortText: string }[],
 *   replaceStart: number,
 *   replaceEnd: number,
 * } | null>}
 */
export async function getTemplateCompletions(source, offset, filePath, tsService, options = {}) {
	const tpl = findContainingTemplate(source, offset, options)
	if (!tpl) return null

	const loc = locateCursorInTemplate(tpl, offset)
	if (!loc) return null

	// Case A: Cursor inside spread object literal `...${{ | }}`
	if (loc.kind === 'expression') {
		const spreadProbe = buildSpreadCompletionProbe(source, tpl, loc.exprIndex, offset, options)
		if (!spreadProbe || !tsService) return null
		const entries = await tsService.getCompletionsAtVirtualPosition(
			filePath,
			spreadProbe.probeCode,
			spreadProbe.virtualPos,
		)
		if (!entries) return null
		const lowerPrefix = spreadProbe.prefix.toLowerCase()
		const items = entries
			.filter(e => e.name !== 'jsx' && e.name.toLowerCase().startsWith(lowerPrefix))
			.map(e => {
				const needsQuote = /[^A-Za-z0-9_$]/.test(e.name)
				return {
					label: e.name,
					insertText: needsQuote ? `'${e.name}'` : e.name,
					kind: COMPLETION_KIND_PROPERTY,
					detail: e.optional ? '(optional prop)' : '(required prop)',
					sortText: `${e.optional ? '1' : '0'}_${e.name}`,
				}
			})
		return { items, replaceStart: spreadProbe.replaceStart, replaceEnd: spreadProbe.replaceEnd }
	}

	// Case B: Cursor inside raw template quasi text
	const ctx = scanCursorContext(tpl, loc.quasiIndex, offset)
	if (!ctx) return null

	if (ctx.kind === 'tagName') {
		const tagSet =
			ctx.namespace === 'svg'
				? KNOWN_SVG_TAGS
				: ctx.namespace === 'mathml'
					? KNOWN_MATHML_TAGS
					: KNOWN_HTML_TAGS
		const lowerPrefix = ctx.prefix.toLowerCase()
		const items = [...tagSet]
			.filter(tag => tag.toLowerCase().startsWith(lowerPrefix))
			.sort()
			.map(tag => ({
				label: tag,
				insertText: tag,
				kind: COMPLETION_KIND_CLASS,
				detail:
					ctx.namespace === 'html' && VOID_HTML_TAGS.has(tag)
						? 'HTML void element (self-close with /> in htm)'
						: `${ctx.namespace.toUpperCase()} element`,
				sortText: `0_${tag}`,
			}))
		return { items, replaceStart: ctx.replaceStart, replaceEnd: ctx.replaceEnd }
	}

	if (ctx.kind === 'attrName') {
		const remainingQuasi = loc.quasi.raw.slice(offset - loc.quasi.start)
		const needsClose = !hasClosingAngleBracketAhead(remainingQuasi)

		// Try real TypeScript completions first (works for both Preact intrinsic elements and custom components!)
		if (tsService) {
			const probe = buildAttrCompletionProbe(
				source,
				ctx.replaceStart,
				offset,
				ctx.prefix,
				needsClose,
				options,
			)
			if (probe) {
				const entries = await tsService.getCompletionsAtVirtualPosition(
					filePath,
					probe.probeCode,
					probe.virtualPos,
				)
				if (entries && entries.length > 0) {
					const lowerPrefix = ctx.prefix.toLowerCase()
					const seen = new Set()
					const items = []
					for (const e of entries) {
						if (e.name === 'jsx' || seen.has(e.name)) continue
						if (lowerPrefix && !e.name.toLowerCase().startsWith(lowerPrefix)) continue
						seen.add(e.name)
						items.push({
							label: e.name,
							insertText: e.name,
							kind: COMPLETION_KIND_PROPERTY,
							detail: e.optional ? '(optional prop)' : '(required prop)',
							sortText: `${e.optional ? '1' : '0'}_${e.name}`,
						})
					}
					if (!ctx.isComponent) {
						for (const prefixAttr of ['data-', 'aria-']) {
							if ((!lowerPrefix || prefixAttr.startsWith(lowerPrefix)) && !seen.has(prefixAttr)) {
								items.push({
									label: prefixAttr,
									insertText: prefixAttr,
									kind: COMPLETION_KIND_PROPERTY,
									detail: 'HTML attribute prefix',
									sortText: `2_${prefixAttr}`,
								})
							}
						}
					}
					return { items, replaceStart: ctx.replaceStart, replaceEnd: ctx.replaceEnd }
				}
			}
		}

		// Fallback static completions when TS/Preact is unavailable
		if (!ctx.isComponent) {
			const lowerPrefix = ctx.prefix.toLowerCase()
			const items = FALLBACK_ATTR_COMPLETIONS.filter(a => a.toLowerCase().startsWith(lowerPrefix)).map(a => ({
				label: a,
				insertText: a,
				kind: COMPLETION_KIND_PROPERTY,
				detail: 'Preact HTML attribute',
				sortText: `1_${a}`,
			}))
			return { items, replaceStart: ctx.replaceStart, replaceEnd: ctx.replaceEnd }
		}
	}

	return null
}

/**
 * Compute hover info inside an htm template (attribute/prop name or tag name), or `null`.
 *
 * @param {string} source
 * @param {number} offset
 * @param {string} filePath
 * @param {import('./ts-service.js').WorkspaceTsService | null} tsService
 * @param {{ tags?: string[] }} [options]
 * @returns {Promise<{ markdown: string, start: number, end: number } | null>}
 */
export async function getTemplateHover(source, offset, filePath, tsService, options = {}) {
	const tpl = findContainingTemplate(source, offset, options)
	if (!tpl) return null

	const loc = locateCursorInTemplate(tpl, offset)
	if (!loc || loc.kind !== 'quasi') return null

	const { children } = parseHtmTemplate(tpl.quasis, tpl.expressions)

	/** @type {{ kind: 'tag' | 'attr', el: any, attr?: any } | null} */
	let hit = null

	function walk(nodes) {
		for (const node of nodes) {
			if (node.type !== 'element') continue
			if (node.tag && offset >= node.tagStart && offset <= node.tagEnd) {
				hit = { kind: 'tag', el: node }
				return
			}
			for (const attr of node.attributes) {
				if (attr.type === 'attr' && offset >= attr.nameStart && offset <= attr.nameEnd) {
					hit = { kind: 'attr', el: node, attr }
					return
				}
			}
			walk(node.children)
			if (hit) return
		}
	}
	walk(children)

	if (!hit) return null

	if (hit.kind === 'tag') {
		const el = hit.el
		const isVoid = el.namespace === 'html' && VOID_HTML_TAGS.has(el.tag.toLowerCase())
		const note = isVoid ? ' *(void HTML element — must self-close with `/>` in htm)*' : ''
		return {
			markdown: `\`<${el.tag}>\` — ${el.namespace.toUpperCase()} element${note}`,
			start: el.tagStart,
			end: el.tagEnd,
		}
	}

	if (hit.kind === 'attr' && tsService) {
		const lowered = lowerSource(source, options)
		if (!lowered.changed) return null
		// Find the generated segment for this attribute name
		const attrSeg = lowered.segments.find(
			seg =>
				!seg.exact &&
				seg.origStart === hit.attr.nameStart &&
				seg.origEnd === hit.attr.nameEnd &&
				lowered.code.slice(seg.genStart, seg.genEnd) === JSON.stringify(hit.attr.name),
		)
		if (!attrSeg) return null
		const info = await tsService.getHoverAtVirtualPosition(filePath, source, attrSeg.genStart + 1)
		if (!info) return null
		const header = info.name ? `(prop) ${info.name}: ${info.typeText}` : info.typeText
		return {
			markdown: `\`\`\`ts\n${header}\n\`\`\``,
			start: hit.attr.nameStart,
			end: hit.attr.nameEnd,
		}
	}

	return null
}
