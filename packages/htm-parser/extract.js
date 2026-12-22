/**
 * Zero-dependency JS/TS tagged-template extractor for htm templates.
 * Handles strings, comments, regex literals, nested braces, and nested templates.
 */

const NON_HTM_SPECIFIERS = new Set([
	'lit',
	'lit-html',
	'lit-element',
	'@pepper-js/pepper',
	'uhtml',
	'lighterhtml',
	'htl',
	'hyperhtml',
	'sinuous',
])

const REGEX_PRECEDING_KEYWORDS = new Set([
	'return',
	'case',
	'throw',
	'in',
	'of',
	'typeof',
	'void',
	'delete',
	'new',
	'yield',
	'await',
	'do',
	'else',
	'export',
	'default',
])

/**
 * Check if a module specifier clearly points to htm (npm or CDN URL).
 * @param {string} specifier
 * @returns {boolean}
 */
function isHtmSpecifier(specifier) {
	if (specifier === 'htm' || specifier.startsWith('htm/')) return true
	// CDN URLs such as https://unpkg.com/htm/preact/standalone.module.js or https://esm.sh/htm
	return /(?:^|\/)htm(?:@[^/]+)?(?:\/(?:preact|react|mini|dist|standalone)[^'"]*)?(?:\?[^'"]*)?$/i.test(specifier)
}

/**
 * Check if a module specifier clearly points to a non-htm HTML template library.
 * @param {string} specifier
 * @returns {boolean}
 */
function isNonHtmSpecifier(specifier) {
	if (NON_HTM_SPECIFIERS.has(specifier)) return true
	for (const pkg of NON_HTM_SPECIFIERS) {
		if (specifier.startsWith(`${pkg}/`)) return true
	}
	return false
}

/**
 * Strip comments for lightweight import/binding discovery while preserving line structure.
 * @param {string} source
 * @returns {string}
 */
function stripCommentsAndStringsForDiscovery(source) {
	let out = ''
	let i = 0
	const len = source.length
	while (i < len) {
		const ch = source[i]
		const next = source[i + 1]
		if (ch === '"' || ch === "'" || ch === '`') {
			const quote = ch
			out += ch
			i++
			while (i < len) {
				if (source[i] === '\\' && i + 1 < len) {
					out += source[i] + source[i + 1]
					i += 2
					continue
				}
				out += source[i]
				if (source[i] === quote) {
					i++
					break
				}
				i++
			}
			continue
		}
		if (ch === '/' && next === '/') {
			while (i < len && source[i] !== '\n') i++
			continue
		}
		if (ch === '/' && next === '*') {
			i += 2
			while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
				if (source[i] === '\n') out += '\n'
				i++
			}
			i += 2
			out += ' '
			continue
		}
		out += ch
		i++
	}
	return out
}

/**
 * Discover tag identifier names in a source file that represent htm templates.
 * @param {string} source
 * @param {{ tags?: string[], strictTags?: boolean }} [options]
 * @returns {Set<string>}
 */
export function discoverHtmTagNames(source, options = {}) {
	const defaultTags = options.tags ? [...options.tags] : ['html']
	if (options.strictTags) return new Set(defaultTags)

	const cleaned = stripCommentsAndStringsForDiscovery(source)
	const discovered = new Set(defaultTags)
	const excluded = new Set()
	const htmIdentifiers = new Set()

	// 1. Inspect ES imports
	const importRegex = /import\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\2/g
	let match
	while ((match = importRegex.exec(cleaned)) !== null) {
		const clause = match[1].trim()
		const specifier = match[3].trim()

		if (isHtmSpecifier(specifier)) {
			// Default import: import htm from 'htm' or import htm, { ... } from 'htm'
			const defaultMatch = clause.match(/^([A-Za-z_$][\w$]*)/)
			if (defaultMatch && !specifier.includes('/preact') && !specifier.includes('/react')) {
				htmIdentifiers.add(defaultMatch[1])
			}
			// Named imports: import { html, html as markup } from 'htm/preact'
			const namedMatch = clause.match(/\{([\s\S]*?)\}/)
			if (namedMatch) {
				for (const part of namedMatch[1].split(',')) {
					const trimmed = part.trim()
					if (!trimmed) continue
					const aliasMatch = trimmed.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/)
					if (aliasMatch && aliasMatch[1] === 'html') {
						discovered.add(aliasMatch[2] || aliasMatch[1])
					}
				}
			}
		} else if (isNonHtmSpecifier(specifier)) {
			const namedMatch = clause.match(/\{([\s\S]*?)\}/)
			if (namedMatch) {
				for (const part of namedMatch[1].split(',')) {
					const trimmed = part.trim()
					if (!trimmed) continue
					const aliasMatch = trimmed.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/)
					if (aliasMatch) {
						excluded.add(aliasMatch[2] || aliasMatch[1])
					}
				}
			}
		}
	}

	// 2. Inspect require('htm') / require('htm/preact')
	const requireDefaultRegex = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])([^'"]+)\2\s*\)/g
	while ((match = requireDefaultRegex.exec(cleaned)) !== null) {
		if (isHtmSpecifier(match[3])) htmIdentifiers.add(match[1])
	}
	const requireNamedRegex = /(?:const|let|var)\s*\{([\s\S]*?)\}\s*=\s*require\(\s*(['"])([^'"]+)\2\s*\)/g
	while ((match = requireNamedRegex.exec(cleaned)) !== null) {
		const isHtm = isHtmSpecifier(match[3])
		const isNonHtm = isNonHtmSpecifier(match[3])
		if (!isHtm && !isNonHtm) continue
		for (const part of match[1].split(',')) {
			const trimmed = part.trim()
			if (!trimmed) continue
			const aliasMatch = trimmed.match(/^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/)
			if (!aliasMatch) continue
			const local = aliasMatch[2] || aliasMatch[1]
			if (isHtm && aliasMatch[1] === 'html') discovered.add(local)
			if (isNonHtm) excluded.add(local)
		}
	}

	// 3. Inspect `const markup = htm.bind(h)` bindings
	for (const htmId of htmIdentifiers) {
		const escapedId = htmId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		const bindRegex = new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${escapedId}\\s*\\.\\s*bind\\s*\\(`, 'g')
		while ((match = bindRegex.exec(cleaned)) !== null) {
			discovered.add(match[1])
			excluded.delete(match[1])
		}
	}

	// 4. Exclude local `function html(...)` declarations if they aren't explicitly requested
	const localFnRegex = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g
	while ((match = localFnRegex.exec(cleaned)) !== null) {
		if (!options.tags?.includes(match[1]) && discovered.has(match[1])) {
			excluded.add(match[1])
		}
	}

	for (const name of excluded) discovered.delete(name)
	return discovered
}

/**
 * @typedef {{ raw: string, start: number, end: number }} QuasiSegment
 * @typedef {{ text: string, start: number, end: number }} ExpressionSegment
 * @typedef {{
 *   tagName: string,
 *   tagStart: number,
 *   tagEnd: number,
 *   start: number,
 *   end: number,
 *   templateStart: number,
 *   templateEnd: number,
 *   quasis: QuasiSegment[],
 *   expressions: ExpressionSegment[],
 * }} TemplateMatch
 */

function isIdentStart(ch) {
	return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$'
}

function isIdentPart(ch) {
	return isIdentStart(ch) || (ch >= '0' && ch <= '9')
}

function canPrecedeRegex(lastTokenType, lastTokenValue) {
	if (!lastTokenType) return true
	if (lastTokenType === 'ident') return REGEX_PRECEDING_KEYWORDS.has(lastTokenValue)
	if (lastTokenType === 'number' || lastTokenType === 'string' || lastTokenType === 'template') return false
	if (lastTokenType === 'punct') {
		return ![')', ']', '++', '--'].includes(lastTokenValue)
	}
	return true
}

/**
 * Extract all matching htm tagged templates from a JS/TS source string.
 * Templates are returned sorted by start offset (outer templates before nested inner ones).
 * @param {string} source
 * @param {{ tags?: string[], strictTags?: boolean }} [options]
 * @returns {TemplateMatch[]}
 */
export function extractTemplates(source, options = {}) {
	const tagNames = discoverHtmTagNames(source, options)
	if (!tagNames.size) return []

	const matches = []
	const len = source.length

	/**
	 * Scan JS/TS source starting at `startIndex`.
	 * When `stopOnUnmatchedBrace` is true, stops when closing `}` for a `${...}` expression is reached.
	 * @param {number} startIndex
	 * @param {boolean} stopOnUnmatchedBrace
	 * @returns {number} next index after scan
	 */
	function scanCode(startIndex, stopOnUnmatchedBrace) {
		let i = startIndex
		let braceDepth = 0
		let lastTokenType = ''
		let lastTokenValue = ''
		let pendingTag = null

		while (i < len) {
			const ch = source[i]

			// Whitespace (preserves pendingTag across spaces/newlines, e.g. html `...`)
			if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
				i++
				continue
			}

			// Comments
			if (ch === '/' && source[i + 1] === '/') {
				i += 2
				while (i < len && source[i] !== '\n') i++
				continue
			}
			if (ch === '/' && source[i + 1] === '*') {
				i += 2
				while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++
				i += 2
				continue
			}

			// String literals
			if (ch === '"' || ch === "'") {
				pendingTag = null
				const quote = ch
				i++
				while (i < len) {
					if (source[i] === '\\') {
						i += 2
						continue
					}
					if (source[i] === quote) {
						i++
						break
					}
					i++
				}
				lastTokenType = 'string'
				lastTokenValue = quote
				continue
			}

			// Template literal (tagged or untagged)
			if (ch === '`') {
				const tagInfo = pendingTag
				pendingTag = null
				const templateStart = i
				i++ // skip opening `
				const quasis = []
				const expressions = []
				let quasiStart = i

				let closed = false
				while (i < len) {
					const tc = source[i]
					if (tc === '\\') {
						i += 2
						continue
					}
					if (tc === '`') {
						quasis.push({ raw: source.slice(quasiStart, i), start: quasiStart, end: i })
						i++ // skip closing `
						closed = true
						break
					}
					if (tc === '$' && source[i + 1] === '{') {
						quasis.push({ raw: source.slice(quasiStart, i), start: quasiStart, end: i })
						const exprStart = i + 2
						i = scanCode(exprStart, true)
						const exprEnd = i > exprStart && source[i - 1] === '}' ? i - 1 : i
						expressions.push({ text: source.slice(exprStart, exprEnd), start: exprStart, end: exprEnd })
						quasiStart = i
						continue
					}
					i++
				}
				if (!closed) {
					quasis.push({ raw: source.slice(quasiStart, i), start: quasiStart, end: i })
				}

				if (tagInfo && tagNames.has(tagInfo.name)) {
					matches.push({
						tagName: tagInfo.name,
						tagStart: tagInfo.start,
						tagEnd: tagInfo.end,
						start: tagInfo.start,
						end: i,
						templateStart,
						templateEnd: i,
						quasis,
						expressions,
					})
				}

				lastTokenType = 'template'
				lastTokenValue = '`'
				continue
			}

			// Regex literal vs division operator
			if (ch === '/' && canPrecedeRegex(lastTokenType, lastTokenValue)) {
				pendingTag = null
				i++
				let inCharClass = false
				while (i < len) {
					const rc = source[i]
					if (rc === '\\') {
						i += 2
						continue
					}
					if (rc === '[') inCharClass = true
					else if (rc === ']') inCharClass = false
					else if (rc === '/' && !inCharClass) {
						i++
						while (i < len && isIdentPart(source[i])) i++
						break
					} else if (rc === '\n') {
						break
					}
					i++
				}
				lastTokenType = 'string'
				lastTokenValue = '/'
				continue
			}

			// Identifiers
			if (isIdentStart(ch)) {
				const identStart = i
				i++
				while (i < len && isIdentPart(source[i])) i++
				const ident = source.slice(identStart, i)
				const isProperty = lastTokenType === 'punct' && (lastTokenValue === '.' || lastTokenValue === '?.')
				if (!isProperty && tagNames.has(ident)) {
					pendingTag = { name: ident, start: identStart, end: i }
				} else {
					pendingTag = null
				}
				lastTokenType = 'ident'
				lastTokenValue = ident
				continue
			}

			// Numbers
			if (ch >= '0' && ch <= '9') {
				pendingTag = null
				i++
				while (i < len && (isIdentPart(source[i]) || source[i] === '.')) i++
				lastTokenType = 'number'
				lastTokenValue = '0'
				continue
			}

			// Braces
			if (ch === '{') {
				pendingTag = null
				braceDepth++
				i++
				lastTokenType = 'punct'
				lastTokenValue = '{'
				continue
			}
			if (ch === '}') {
				pendingTag = null
				i++
				if (stopOnUnmatchedBrace && braceDepth === 0) {
					return i
				}
				if (braceDepth > 0) braceDepth--
				lastTokenType = 'punct'
				lastTokenValue = '}'
				continue
			}

			// Multi-char punctuators relevant to regex/property tracking
			pendingTag = null
			if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-') || (ch === '?' && source[i + 1] === '.')) {
				lastTokenType = 'punct'
				lastTokenValue = ch + source[i + 1]
				i += 2
				continue
			}

			lastTokenType = 'punct'
			lastTokenValue = ch
			i++
		}

		return i
	}

	scanCode(0, false)
	matches.sort((a, b) => a.start - b.start || b.end - a.end)
	return matches
}
