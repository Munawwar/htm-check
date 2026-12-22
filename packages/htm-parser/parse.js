/**
 * Exact htm template parser producing an AST with source offsets plus
 * structured parser anomalies for linting and virtual-JS lowering.
 */

export const VOID_HTML_TAGS = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr',
])

const MODE_TEXT = 'text'
const MODE_COMMENT = 'comment'
const MODE_TAGNAME = 'tagName'
const MODE_CLOSING_TAG = 'closingTag'
const MODE_AFTER_CLOSING_TAG = 'afterClosingTag'
const MODE_CLOSING_ATTR = 'closingAttr'
const MODE_CLOSING_ATTR_VAL = 'closingAttrVal'
const MODE_WHITESPACE = 'whitespace'
const MODE_ATTR_NAME = 'attrName'
const MODE_AFTER_ATTR_NAME = 'afterAttrName'
const MODE_BEFORE_ATTR_VALUE = 'beforeAttrValue'
const MODE_ATTR_VALUE = 'attrValue'

/**
 * Resolve an element's own namespace from its parent's child-namespace and tag name.
 * Note: `<foreignObject>` itself is an SVG element; only its children re-enter HTML!
 * @param {'html' | 'svg' | 'mathml'} parentChildNamespace
 * @param {string | null} tagName
 * @returns {'html' | 'svg' | 'mathml'}
 */
export function resolveElementNamespace(parentChildNamespace, tagName) {
	if (!tagName) return parentChildNamespace
	const lower = tagName.toLowerCase()
	if (parentChildNamespace === 'html' && lower === 'svg') return 'svg'
	if (parentChildNamespace === 'html' && lower === 'math') return 'mathml'
	return parentChildNamespace
}

/**
 * Resolve the namespace used by children of an element.
 * @param {'html' | 'svg' | 'mathml'} elNamespace
 * @param {string | null} tagName
 * @returns {'html' | 'svg' | 'mathml'}
 */
export function resolveChildrenNamespace(elNamespace, tagName) {
	if (elNamespace === 'svg' && tagName === 'foreignObject') return 'html'
	return elNamespace
}

/**
 * @typedef {{ type: 'text', value: string, start: number, end: number }} ValueTextPart
 * @typedef {{ type: 'expr', exprIndex: number, start: number, end: number }} ValueExprPart
 * @typedef {ValueTextPart | ValueExprPart} AttrValuePart
 *
 * @typedef {{
 *   type: 'attr',
 *   name: string,
 *   nameStart: number,
 *   nameEnd: number,
 *   valueParts: AttrValuePart[],
 *   valueStart: number,
 *   valueEnd: number,
 *   quoted: '' | '"' | "'",
 *   isBooleanShorthand: boolean,
 *   isJsxCurlyValue: boolean,
 * }} AttrNode
 *
 * @typedef {{
 *   type: 'spread',
 *   exprIndex: number,
 *   start: number,
 *   end: number,
 *   exprStart: number,
 *   exprEnd: number,
 * }} SpreadNode
 *
 * @typedef {{
 *   type: 'element',
 *   tag: string | null,
 *   tagExprIndex: number,
 *   tagStart: number,
 *   tagEnd: number,
 *   openStart: number,
 *   openEnd: number,
 *   closeStart: number,
 *   closeEnd: number,
 *   closeTag: string | null,
 *   closeTagExprIndex: number,
 *   selfClosing: boolean,
 *   isFragmentSyntax: boolean,
 *   namespace: 'html' | 'svg' | 'mathml',
 *   attributes: (AttrNode | SpreadNode)[],
 *   children: TemplateNode[],
 * }} ElementNode
 *
 * @typedef {{ type: 'text', value: string, start: number, end: number }} TextNode
 * @typedef {{ type: 'expr', exprIndex: number, start: number, end: number }} ExprNode
 * @typedef {{ type: 'comment', start: number, end: number, interpolations: { exprIndex: number, start: number, end: number }[] }} CommentNode
 * @typedef {ElementNode | TextNode | ExprNode | CommentNode} TemplateNode
 *
 * @typedef {{ kind: string, start: number, end: number, message: string, data?: Record<string, any> }} ParserAnomaly
 */

/**
 * Parse an extracted htm template into an AST and list of parser anomalies.
 * @param {import('./extract.js').QuasiSegment[]} quasis
 * @param {import('./extract.js').ExpressionSegment[]} expressions
 * @returns {{ children: TemplateNode[], anomalies: ParserAnomaly[] }}
 */
export function parseHtmTemplate(quasis, expressions = []) {
	/** @type {TemplateNode[]} */
	const rootChildren = []
	/** @type {ElementNode[]} */
	const stack = []
	/** @type {ParserAnomaly[]} */
	const anomalies = []

	let mode = MODE_TEXT
	let quote = ''

	// Text buffer state
	let textBuffer = ''
	let textStart = -1

	// Comment state
	/** @type {CommentNode | null} */
	let currentComment = null

	// Open tag state
	let openStart = -1
	let tagName = ''
	let tagStart = -1
	let tagEnd = -1
	let tagExprIndex = -1
	let selfClosing = false
	/** @type {(AttrNode | SpreadNode)[]} */
	let currentAttrs = []

	// Attribute state
	let attrName = ''
	let attrNameStart = -1
	let attrNameEnd = -1
	let pendingSpread = false
	let pendingSpreadStart = -1
	let spreadHadWhitespace = false
	/** @type {AttrValuePart[]} */
	let attrValueParts = []
	let attrValueText = ''
	let attrValueTextStart = -1
	let attrValueStart = -1
	let attrValueEnd = -1
	let attrQuoted = ''
	let unquotedCurlyDepth = 0

	// Closing tag state
	let closeStart = -1
	let closeTag = ''
	let closeTagStart = -1
	let closeTagEnd = -1
	let closeTagExprIndex = -1
	let isUniversalClose = false
	let closeAttrName = ''
	let closeAttrStart = -1
	let closeAttrReported = false
	let closeAttrQuote = ''

	function currentContainer() {
		return stack.length ? stack[stack.length - 1].children : rootChildren
	}

	function currentNamespace() {
		if (!stack.length) return 'html'
		const top = stack[stack.length - 1]
		return resolveChildrenNamespace(top.namespace, top.tag)
	}

	function flushText(endPos) {
		if (!textBuffer) {
			textStart = -1
			return
		}
		// Check for JSX {/* ... */} comments in text
		const jsxCommentRegex = /\{\/\*[\s\S]*?\*\/\}/g
		let m
		while ((m = jsxCommentRegex.exec(textBuffer)) !== null) {
			anomalies.push({
				kind: 'jsx-curly-comment',
				start: textStart + m.index,
				end: textStart + m.index + m[0].length,
				message: 'JSX comment syntax "{/* ... */}" renders as literal text in htm; use HTML comments "<!-- ... -->" instead.',
			})
		}

		currentContainer().push({
			type: 'text',
			value: textBuffer,
			start: textStart,
			end: endPos,
		})
		textBuffer = ''
		textStart = -1
	}

	function flushAttrValueText(endPos) {
		if (!attrValueText) {
			attrValueTextStart = -1
			return
		}
		attrValueParts.push({
			type: 'text',
			value: attrValueText,
			start: attrValueTextStart,
			end: endPos,
		})
		attrValueText = ''
		attrValueTextStart = -1
	}

	function commitBooleanAttr() {
		if (!attrName) return
		// Check for JSX `{...props}` written in attribute position
		if (attrName.startsWith('{') && attrName.endsWith('}')) {
			const trimmed = attrName.slice(1, -1).trim()
			anomalies.push({
				kind: 'jsx-curly-spread',
				start: attrNameStart,
				end: attrNameEnd,
				message: trimmed.startsWith('...')
					? `JSX spread "${attrName}" is parsed as a literal attribute in htm; use "...\${${trimmed.slice(3).trim()}}" instead.`
					: `JSX expression "${attrName}" is parsed as a literal attribute in htm; use "\${...}" interpolation instead.`,
			})
		} else {
			currentAttrs.push({
				type: 'attr',
				name: attrName,
				nameStart: attrNameStart,
				nameEnd: attrNameEnd,
				valueParts: [],
				valueStart: -1,
				valueEnd: -1,
				quoted: '',
				isBooleanShorthand: true,
				isJsxCurlyValue: false,
			})
		}
		attrName = ''
		attrNameStart = -1
		attrNameEnd = -1
	}

	function commitValueAttr(endPos) {
		flushAttrValueText(endPos)
		const finalEnd = attrValueEnd >= 0 ? attrValueEnd : endPos
		const isSingleText = attrValueParts.length === 1 && attrValueParts[0].type === 'text'
		const isJsxCurlyValue =
			!attrQuoted &&
			isSingleText &&
			attrValueParts[0].value.startsWith('{') &&
			attrValueParts[0].value.endsWith('}')

		if (isJsxCurlyValue) {
			const inner = attrValueParts[0].value.slice(1, -1).trim()
			anomalies.push({
				kind: 'jsx-curly-attr-value',
				start: attrValueParts[0].start,
				end: attrValueParts[0].end,
				message: `JSX attribute syntax "${attrName}=${attrValueParts[0].value}" passes a literal string in htm; use "${attrName}=\${${inner || '...'}}" instead.`,
			})
		}

		currentAttrs.push({
			type: 'attr',
			name: attrName,
			nameStart: attrNameStart,
			nameEnd: attrNameEnd,
			valueParts: attrValueParts,
			valueStart: attrValueStart >= 0 ? attrValueStart : attrNameEnd,
			valueEnd: finalEnd,
			quoted: /** @type {'' | '"' | "'"} */ (attrQuoted),
			isBooleanShorthand: false,
			isJsxCurlyValue,
		})

		attrName = ''
		attrNameStart = -1
		attrNameEnd = -1
		attrValueParts = []
		attrValueText = ''
		attrValueTextStart = -1
		attrValueStart = -1
		attrValueEnd = -1
		attrQuoted = ''
		quote = ''
		unquotedCurlyDepth = 0
	}

	function resetAttrValueState() {
		attrValueParts = []
		attrValueText = ''
		attrValueTextStart = -1
		attrValueStart = -1
		attrValueEnd = -1
		attrQuoted = ''
		quote = ''
		unquotedCurlyDepth = 0
	}

	function resetOpenTagState() {
		openStart = -1
		tagName = ''
		tagStart = -1
		tagEnd = -1
		tagExprIndex = -1
		selfClosing = false
		currentAttrs = []
		attrName = ''
		attrNameStart = -1
		attrNameEnd = -1
		pendingSpread = false
		pendingSpreadStart = -1
		spreadHadWhitespace = false
		resetAttrValueState()
	}

	function finalizeOpenTag(gtPos) {
		const openEnd = gtPos + 1
		// JSX fragment syntax `<>`
		if (!tagName && tagExprIndex === -1) {
			anomalies.push({
				kind: 'jsx-fragment-syntax',
				start: openStart,
				end: openEnd,
				message: 'JSX fragment syntax "<>" is invalid in htm (it calls h("", null)); use multiple root elements or <${Fragment}>.',
			})
			/** @type {ElementNode} */
			const fragNode = {
				type: 'element',
				tag: '',
				tagExprIndex: -1,
				tagStart: openStart,
				tagEnd: openEnd,
				openStart,
				openEnd,
				closeStart: -1,
				closeEnd: -1,
				closeTag: null,
				closeTagExprIndex: -1,
				selfClosing,
				isFragmentSyntax: true,
				namespace: currentNamespace(),
				attributes: currentAttrs,
				children: [],
			}
			currentContainer().push(fragNode)
			if (!selfClosing) stack.push(fragNode)
			resetOpenTagState()
			mode = MODE_TEXT
			return
		}

		const ns = resolveElementNamespace(currentNamespace(), tagName || null)
		const lowerTag = tagName ? tagName.toLowerCase() : ''
		const isHtmlVoid = tagName && ns === 'html' && VOID_HTML_TAGS.has(lowerTag)

		if (isHtmlVoid && !selfClosing) {
			anomalies.push({
				kind: 'void-element-not-self-closed',
				start: openStart,
				end: openEnd,
				message: `Void HTML element <${tagName}> must be self-closed as <${tagName} /> in htm; without "/>", htm nests following elements inside it.`,
				data: { tagName },
			})
		}

		/** @type {ElementNode} */
		const elNode = {
			type: 'element',
			tag: tagExprIndex >= 0 ? null : tagName,
			tagExprIndex,
			tagStart,
			tagEnd,
			openStart,
			openEnd,
			closeStart: -1,
			closeEnd: -1,
			closeTag: null,
			closeTagExprIndex: -1,
			// Auto-close HTML void elements logically after reporting the anomaly to prevent cascading mismatch errors
			selfClosing: selfClosing || Boolean(isHtmlVoid),
			isFragmentSyntax: false,
			namespace: ns,
			attributes: currentAttrs,
			children: [],
		}

		currentContainer().push(elNode)
		if (!elNode.selfClosing) {
			stack.push(elNode)
		}

		resetOpenTagState()
		mode = MODE_TEXT
	}

	function reportClosingAttr() {
		if (closeAttrReported || !closeAttrName) return
		anomalies.push({
			kind: 'close-tag-attribute',
			start: closeAttrStart,
			end: closeAttrStart + closeAttrName.length,
			message: 'Close tags cannot have attributes.',
		})
		closeAttrReported = true
	}

	function resetCloseTagState() {
		closeStart = -1
		closeTag = ''
		closeTagStart = -1
		closeTagEnd = -1
		closeTagExprIndex = -1
		isUniversalClose = false
		closeAttrName = ''
		closeAttrStart = -1
		closeAttrReported = false
		closeAttrQuote = ''
	}

	function finalizeClosingTag(gtPos) {
		const closeEnd = gtPos + 1
		// JSX fragment close `</>`
		if (!isUniversalClose && !closeTag && closeTagExprIndex === -1) {
			const top = stack[stack.length - 1]
			if (top && top.isFragmentSyntax) {
				top.closeStart = closeStart
				top.closeEnd = closeEnd
				stack.pop()
			} else {
				anomalies.push({
					kind: 'jsx-fragment-syntax',
					start: closeStart,
					end: closeEnd,
					message: 'JSX fragment close syntax "</>" is invalid in htm; use "<//>" or explicit closing tags.',
				})
			}
			resetCloseTagState()
			mode = MODE_TEXT
			return
		}

		// Universal htm close tag `<//>`
		if (isUniversalClose) {
			const top = stack[stack.length - 1]
			if (!top) {
				anomalies.push({
					kind: 'extra-closing-tag',
					start: closeStart,
					end: closeEnd,
					message: 'Closing <//> does not match any open tag.',
				})
			} else {
				top.closeStart = closeStart
				top.closeEnd = closeEnd
				top.closeTag = '//'
				stack.pop()
			}
			resetCloseTagState()
			mode = MODE_TEXT
			return
		}

		// Dynamic component close tag `</${Comp}>`
		if (closeTagExprIndex >= 0) {
			const closeExprText = (expressions[closeTagExprIndex]?.text || '').trim()
			const top = stack[stack.length - 1]
			if (!top) {
				anomalies.push({
					kind: 'extra-closing-tag',
					start: closeStart,
					end: closeEnd,
					message: `Closing </\${${closeExprText || 'component'}}> does not match any open tag.`,
				})
			} else if (
				top.tagExprIndex >= 0 &&
				(expressions[top.tagExprIndex]?.text || '').trim() === closeExprText
			) {
				top.closeStart = closeStart
				top.closeEnd = closeEnd
				top.closeTagExprIndex = closeTagExprIndex
				stack.pop()
			} else {
				const expectedLabel =
					top.tagExprIndex >= 0
						? `\${${(expressions[top.tagExprIndex]?.text || '').trim()}}`
						: top.tag
				anomalies.push({
					kind: 'mismatched-closing-tag',
					start: closeStart,
					end: closeEnd,
					message: `Closing </\${${closeExprText}}> does not match currently open <${expectedLabel}>.`,
				})
				const matchIdx = stack.findLastIndex(
					entry =>
						entry.tagExprIndex >= 0 &&
						(expressions[entry.tagExprIndex]?.text || '').trim() === closeExprText,
				)
				if (matchIdx >= 0) {
					stack[matchIdx].closeStart = closeStart
					stack[matchIdx].closeEnd = closeEnd
					stack[matchIdx].closeTagExprIndex = closeTagExprIndex
					stack.length = matchIdx
				}
			}
			resetCloseTagState()
			mode = MODE_TEXT
			return
		}

		// Static HTML/SVG/MathML closing tag `</tag>`
		const lowered = closeTag.toLowerCase()
		const top = stack[stack.length - 1]
		const topNs = top ? top.namespace : 'html'

		if (topNs === 'html' && VOID_HTML_TAGS.has(lowered)) {
			anomalies.push({
				kind: 'void-content',
				start: closeStart,
				end: closeEnd,
				message: `End tag </${closeTag}> is invalid for void HTML element <${closeTag}>; use <${closeTag} />.`,
			})
			resetCloseTagState()
			mode = MODE_TEXT
			return
		}

		if (!top) {
			anomalies.push({
				kind: 'extra-closing-tag',
				start: closeStart,
				end: closeEnd,
				message: `Closing </${closeTag}> does not match any open tag.`,
			})
		} else if (top.tag !== null && top.tag.toLowerCase() === lowered) {
			top.closeStart = closeStart
			top.closeEnd = closeEnd
			top.closeTag = closeTag
			stack.pop()
		} else {
			const expectedLabel =
				top.tagExprIndex >= 0
					? `\${${(expressions[top.tagExprIndex]?.text || '').trim()}}`
					: top.tag
			anomalies.push({
				kind: 'mismatched-closing-tag',
				start: closeStart,
				end: closeEnd,
				message: `Closing </${closeTag}> does not match currently open <${expectedLabel}>.`,
			})
			const matchIdx = stack.findLastIndex(entry => entry.tag !== null && entry.tag.toLowerCase() === lowered)
			if (matchIdx >= 0) {
				stack[matchIdx].closeStart = closeStart
				stack[matchIdx].closeEnd = closeEnd
				stack[matchIdx].closeTag = closeTag
				stack.length = matchIdx
			}
		}

		resetCloseTagState()
		mode = MODE_TEXT
	}

	for (let segIdx = 0; segIdx < quasis.length; segIdx++) {
		const seg = quasis[segIdx]
		const text = seg.raw
		const segStart = seg.start

		for (let i = 0; i < text.length; i++) {
			const ch = text[i]
			const pos = segStart + i

			if (mode === MODE_COMMENT) {
				if (text.startsWith('-->', i)) {
					if (currentComment) {
						currentComment.end = pos + 3
						currentContainer().push(currentComment)
						currentComment = null
					}
					mode = MODE_TEXT
					i += 2
				}
				continue
			}

			if (mode === MODE_TEXT) {
				if (text.startsWith('<!--', i)) {
					flushText(pos)
					currentComment = { type: 'comment', start: pos, end: pos + 4, interpolations: [] }
					mode = MODE_COMMENT
					i += 3
					continue
				}
				if (ch === '<') {
					flushText(pos)
					if (text[i + 1] === '/') {
						resetCloseTagState()
						closeStart = pos
						if (text[i + 2] === '/') {
							isUniversalClose = true
							closeTagStart = pos + 1
							closeTagEnd = pos + 3
							mode = MODE_AFTER_CLOSING_TAG
							i += 2
						} else {
							mode = MODE_CLOSING_TAG
							i += 1
						}
					} else {
						resetOpenTagState()
						openStart = pos
						mode = MODE_TAGNAME
					}
					continue
				}
				if (textStart === -1) textStart = pos
				textBuffer += ch
				continue
			}

			if (mode === MODE_CLOSING_TAG) {
				if (ch === '>') {
					finalizeClosingTag(pos)
				} else if (/\s/.test(ch)) {
					if (closeTag || closeTagExprIndex >= 0) mode = MODE_AFTER_CLOSING_TAG
				} else {
					if (closeTagStart === -1) closeTagStart = pos
					closeTag += ch
					closeTagEnd = pos + 1
				}
				continue
			}

			if (mode === MODE_AFTER_CLOSING_TAG) {
				if (ch === '>') {
					finalizeClosingTag(pos)
				} else if (!/\s/.test(ch)) {
					closeAttrName = ch
					closeAttrStart = pos
					closeAttrReported = false
					mode = MODE_CLOSING_ATTR
				}
				continue
			}

			if (mode === MODE_CLOSING_ATTR) {
				if (ch === '>') {
					reportClosingAttr()
					finalizeClosingTag(pos)
				} else if (ch === '=') {
					reportClosingAttr()
					closeAttrQuote = ''
					mode = MODE_CLOSING_ATTR_VAL
				} else if (/\s/.test(ch)) {
					reportClosingAttr()
					mode = MODE_AFTER_CLOSING_TAG
				} else {
					closeAttrName += ch
				}
				continue
			}

			if (mode === MODE_CLOSING_ATTR_VAL) {
				if (closeAttrQuote) {
					if (ch === closeAttrQuote) closeAttrQuote = ''
				} else if (ch === '"' || ch === "'") {
					closeAttrQuote = ch
				} else if (ch === '>') {
					finalizeClosingTag(pos)
				} else if (/\s/.test(ch)) {
					mode = MODE_AFTER_CLOSING_TAG
				}
				continue
			}

			if (mode === MODE_TAGNAME) {
				if (ch === '>') {
					finalizeOpenTag(pos)
				} else if (ch === '/') {
					selfClosing = true
				} else if (/\s/.test(ch)) {
					mode = MODE_WHITESPACE
				} else {
					if (tagStart === -1) tagStart = pos
					tagName += ch
					tagEnd = pos + 1
				}
				continue
			}

			if (mode === MODE_WHITESPACE) {
				if (ch === '>') {
					if (pendingSpread) {
						// Stray `...` before `>`
						attrName = '...'
						attrNameStart = pendingSpreadStart
						attrNameEnd = pendingSpreadStart + 3
						pendingSpread = false
						spreadHadWhitespace = false
						commitBooleanAttr()
					}
					finalizeOpenTag(pos)
				} else if (ch === '/') {
					selfClosing = true
					pendingSpread = false
					spreadHadWhitespace = false
				} else if (/\s/.test(ch)) {
					if (pendingSpread) spreadHadWhitespace = true
				} else if (text.startsWith('...', i)) {
					pendingSpread = true
					pendingSpreadStart = pos
					spreadHadWhitespace = false
					i += 2
				} else {
					if (pendingSpread) {
						attrName = '...'
						attrNameStart = pendingSpreadStart
						attrNameEnd = pendingSpreadStart + 3
						pendingSpread = false
						spreadHadWhitespace = false
						commitBooleanAttr()
					}
					if (ch === '{') {
						// Capture balanced `{...}` JSX accident token as one attrName
						attrName = ch
						attrNameStart = pos
						attrNameEnd = pos + 1
						unquotedCurlyDepth = 1
						mode = MODE_ATTR_NAME
					} else {
						attrName = ch
						attrNameStart = pos
						attrNameEnd = pos + 1
						unquotedCurlyDepth = 0
						mode = MODE_ATTR_NAME
					}
				}
				continue
			}

			if (mode === MODE_ATTR_NAME) {
				if (unquotedCurlyDepth > 0) {
					if (ch === '\n' || (ch === '<' && text[i + 1] === '/')) {
						unquotedCurlyDepth = 0
						commitBooleanAttr()
						mode = MODE_WHITESPACE
						i--
						continue
					}
					attrName += ch
					attrNameEnd = pos + 1
					if (ch === '{') unquotedCurlyDepth++
					else if (ch === '}') {
						unquotedCurlyDepth--
						if (unquotedCurlyDepth === 0) {
							commitBooleanAttr()
							mode = MODE_WHITESPACE
						}
					}
					continue
				}
				if (ch === '=') {
					mode = MODE_BEFORE_ATTR_VALUE
					resetAttrValueState()
				} else if (ch === '>') {
					commitBooleanAttr()
					finalizeOpenTag(pos)
				} else if (ch === '/') {
					commitBooleanAttr()
					selfClosing = true
					mode = MODE_WHITESPACE
				} else if (/\s/.test(ch)) {
					mode = MODE_AFTER_ATTR_NAME
				} else {
					attrName += ch
					attrNameEnd = pos + 1
				}
				continue
			}

			if (mode === MODE_AFTER_ATTR_NAME) {
				if (ch === '=') {
					mode = MODE_BEFORE_ATTR_VALUE
					resetAttrValueState()
				} else if (ch === '>') {
					commitBooleanAttr()
					finalizeOpenTag(pos)
				} else if (ch === '/') {
					commitBooleanAttr()
					selfClosing = true
					mode = MODE_WHITESPACE
				} else if (!/\s/.test(ch)) {
					commitBooleanAttr()
					if (text.startsWith('...', i)) {
						pendingSpread = true
						pendingSpreadStart = pos
						spreadHadWhitespace = false
						mode = MODE_WHITESPACE
						i += 2
					} else {
						attrName = ch
						attrNameStart = pos
						attrNameEnd = pos + 1
						unquotedCurlyDepth = ch === '{' ? 1 : 0
						mode = MODE_ATTR_NAME
					}
				}
				continue
			}

			if (mode === MODE_BEFORE_ATTR_VALUE) {
				if (/\s/.test(ch)) continue
				if (ch === '"' || ch === "'") {
					quote = ch
					attrQuoted = ch
					attrValueStart = pos
					mode = MODE_ATTR_VALUE
				} else if (ch === '>') {
					commitValueAttr(pos)
					finalizeOpenTag(pos)
				} else {
					quote = ''
					attrQuoted = ''
					attrValueStart = pos
					attrValueTextStart = pos
					attrValueText = ch
					attrValueEnd = pos + 1
					unquotedCurlyDepth = ch === '{' ? 1 : 0
					mode = MODE_ATTR_VALUE
				}
				continue
			}

			if (mode === MODE_ATTR_VALUE) {
				if (quote) {
					if (ch === quote) {
						flushAttrValueText(pos)
						attrValueEnd = pos + 1
						commitValueAttr(pos)
						mode = MODE_WHITESPACE
					} else {
						if (attrValueTextStart === -1) attrValueTextStart = pos
						attrValueText += ch
						attrValueEnd = pos + 1
					}
				} else {
					if (unquotedCurlyDepth > 0) {
						if (ch === '\n' || (ch === '<' && text[i + 1] === '/')) {
							unquotedCurlyDepth = 0
							commitValueAttr(pos)
							mode = MODE_WHITESPACE
							i--
							continue
						}
						if (ch === '{') unquotedCurlyDepth++
						else if (ch === '}') unquotedCurlyDepth--
						if (attrValueTextStart === -1) attrValueTextStart = pos
						attrValueText += ch
						attrValueEnd = pos + 1
						continue
					}
					if (ch === '>') {
						commitValueAttr(pos)
						finalizeOpenTag(pos)
					} else if (ch === '/' && text[i + 1] === '>') {
						// Matches htm build.mjs: `/` followed immediately by `>` ends the tag as self-closing!
						if (attrValueText.includes('/') && attrValueParts.length === 0) {
							anomalies.push({
								kind: 'unquoted-attr-slash',
								start: attrValueStart,
								end: pos + 1,
								message: `Unquoted attribute value "${attrValueText}/" ends with "/>" which self-closes the tag in htm and strips the trailing "/"; quote the attribute value instead.`,
							})
						}
						commitValueAttr(pos)
						selfClosing = true
						mode = MODE_WHITESPACE
					} else if (/\s/.test(ch)) {
						commitValueAttr(pos)
						mode = MODE_WHITESPACE
					} else {
						if (attrValueTextStart === -1) attrValueTextStart = pos
						attrValueText += ch
						attrValueEnd = pos + 1
					}
				}
				continue
			}
		}

		// Handle interpolation hole after this quasi segment
		if (segIdx < expressions.length) {
			const expr = expressions[segIdx]
			const holeStart = expr.start - 2 // `${`
			const holeEnd = expr.end + 1 // `}`

			if (mode === MODE_COMMENT) {
				if (currentComment) {
					currentComment.interpolations.push({ exprIndex: segIdx, start: holeStart, end: holeEnd })
				}
				anomalies.push({
					kind: 'comment-interpolation',
					start: holeStart,
					end: holeEnd,
					message: 'Interpolations inside HTML comments are ignored by htm.',
				})
				continue
			}

			if (mode === MODE_TEXT) {
				flushText(holeStart)
				currentContainer().push({
					type: 'expr',
					exprIndex: segIdx,
					start: holeStart,
					end: holeEnd,
				})
				continue
			}

			if (mode === MODE_TAGNAME && !tagName && tagExprIndex === -1) {
				tagExprIndex = segIdx
				tagStart = holeStart
				tagEnd = holeEnd
				mode = MODE_WHITESPACE
				continue
			}

			if (mode === MODE_CLOSING_TAG && !closeTag && closeTagExprIndex === -1) {
				closeTagExprIndex = segIdx
				closeTagStart = holeStart
				closeTagEnd = holeEnd
				mode = MODE_AFTER_CLOSING_TAG
				continue
			}

			if (mode === MODE_WHITESPACE) {
				if (pendingSpread) {
					if (spreadHadWhitespace) {
						anomalies.push({
							kind: 'spread-whitespace',
							start: pendingSpreadStart,
							end: holeEnd,
							message: 'Whitespace between "..." and "${...}" breaks spread props in htm; write "...${expr}" with no space.',
						})
					} else {
						currentAttrs.push({
							type: 'spread',
							exprIndex: segIdx,
							start: pendingSpreadStart,
							end: holeEnd,
							exprStart: expr.start,
							exprEnd: expr.end,
						})
					}
					pendingSpread = false
					spreadHadWhitespace = false
				} else {
					anomalies.push({
						kind: 'stray-attribute-interpolation',
						start: holeStart,
						end: holeEnd,
						message: `Interpolation "\${${expr.text.trim()}}" in attribute position is silently ignored by htm; use "...\${...}" for spread props or quote multi-part attribute values.`,
					})
				}
				continue
			}

			if (mode === MODE_ATTR_NAME || mode === MODE_AFTER_ATTR_NAME) {
				commitBooleanAttr()
				anomalies.push({
					kind: 'stray-attribute-interpolation',
					start: holeStart,
					end: holeEnd,
					message: `Interpolation "\${${expr.text.trim()}}" in attribute position is silently ignored by htm; use "...\${...}" for spread props or quote multi-part attribute values.`,
				})
				mode = MODE_WHITESPACE
				continue
			}

			if (mode === MODE_BEFORE_ATTR_VALUE) {
				attrValueStart = holeStart
				attrValueEnd = holeEnd
				attrValueParts.push({
					type: 'expr',
					exprIndex: segIdx,
					start: holeStart,
					end: holeEnd,
				})
				mode = MODE_ATTR_VALUE
				continue
			}

			if (mode === MODE_ATTR_VALUE) {
				flushAttrValueText(holeStart)
				if (attrValueStart === -1) attrValueStart = holeStart
				attrValueParts.push({
					type: 'expr',
					exprIndex: segIdx,
					start: holeStart,
					end: holeEnd,
				})
				attrValueEnd = holeEnd
				continue
			}
		}
	}

	// Flush trailing text
	if (mode === MODE_TEXT) {
		const lastSeg = quasis[quasis.length - 1]
		flushText(lastSeg ? lastSeg.end : 0)
	}

	// Any elements still open on the stack are missing closing tags
	for (const unclosed of stack) {
		const label =
			unclosed.tagExprIndex >= 0
				? `\${${(expressions[unclosed.tagExprIndex]?.text || 'component').trim()}}`
				: unclosed.tag
		anomalies.push({
			kind: 'missing-closing-tag',
			start: unclosed.openStart,
			end: unclosed.openEnd,
			message: unclosed.isFragmentSyntax
				? 'Missing closing tag for "<>".'
				: `Missing closing tag for <${label}>.`,
		})
	}

	return { children: rootChildren, anomalies }
}
