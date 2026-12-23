import fs from 'node:fs'
import path from 'node:path'
import { extractTemplates, offsetToLineColumn, parseHtmTemplate } from '../htm-parser/index.js'
import {
	ANOMALY_TO_RULE_ID,
	INTERACTIVE_CHILD_TAGS,
	KNOWN_DOM_EVENTS,
	KNOWN_HTML_TAGS,
	KNOWN_MATHML_TAGS,
	KNOWN_SVG_TAGS,
	NO_ELEMENT_CHILDREN_TAGS,
	P_DISALLOWED_DESCENDANT_TAGS,
	RULE_IDS,
	STRICT_CHILD_ALLOWLISTS,
	TABLE_CONTAINER_TAGS,
} from './rules.js'

export { RULE_IDS } from './rules.js'

/**
 * @typedef {{
 *   filePath: string,
 *   ruleId: string,
 *   severity: 'error' | 'warning',
 *   message: string,
 *   start: number,
 *   end: number,
 *   length: number,
 *   line: number,
 *   column: number,
 * }} LintDiagnostic
 */

/**
 * Check if a static tag name looks like an uninterpolated PascalCase component (e.g. `<Counter />`).
 * @param {string} tagName
 * @param {'html' | 'svg' | 'mathml'} namespace
 * @returns {boolean}
 */
function isUninterpolatedComponentName(tagName, namespace) {
	if (!tagName || tagName.includes('-')) return false
	if (namespace === 'svg' && KNOWN_SVG_TAGS.has(tagName)) return false
	if (namespace === 'mathml' && KNOWN_MATHML_TAGS.has(tagName)) return false
	return /^[A-Z][A-Za-z0-9_$]*$/.test(tagName)
}

/**
 * Check if a static tag name is valid within its namespace.
 * @param {string} tagName
 * @param {'html' | 'svg' | 'mathml'} namespace
 * @returns {boolean}
 */
function isKnownElementName(tagName, namespace) {
	if (tagName.includes('-')) {
		// Valid custom element names start with an ASCII lowercase letter and contain a hyphen
		return /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/.test(tagName)
	}
	const lower = tagName.toLowerCase()
	if (namespace === 'svg') return KNOWN_SVG_TAGS.has(tagName) || KNOWN_SVG_TAGS.has(lower)
	if (namespace === 'mathml') return KNOWN_MATHML_TAGS.has(lower)
	return KNOWN_HTML_TAGS.has(lower)
}

/**
 * Check if an attribute name is a DOM event handler (e.g. `onClick`, `onclick`, `onInputCapture`).
 * @param {string} attrName
 * @returns {boolean}
 */
function isDomEventAttribute(attrName) {
	if (attrName.length <= 2) return false
	const lower = attrName.toLowerCase()
	if (!lower.startsWith('on')) return false
	let eventName = lower.slice(2)
	if (eventName.endsWith('capture') && eventName.length > 7) {
		eventName = eventName.slice(0, -7)
	}
	return KNOWN_DOM_EVENTS.has(eventName)
}

/**
 * Check if an element has meaningful (non-whitespace) children.
 * @param {import('../htm-parser/parse.js').ElementNode} el
 * @returns {boolean}
 */
function hasMeaningfulChildren(el) {
	for (const child of el.children) {
		if (child.type === 'element' || child.type === 'expr') return true
		if (child.type === 'text' && child.value.trim().length > 0) return true
	}
	return false
}

/**
 * Lint a single JS/TS source string containing htm templates.
 * Zero TypeScript dependency.
 *
 * @param {string} source
 * @param {string} [filePath='<memory>']
 * @param {{
 *   tags?: string[],
 *   strictTags?: boolean,
 *   disabledRules?: string[],
 *   parsedTemplates?: ReturnType<typeof parseHtmTemplate>[],
 * }} [options]
 * @returns {LintDiagnostic[]}
 */
export function lintSource(source, filePath = '<memory>', options = {}) {
	const disabled = new Set(options.disabledRules || [])
	const parsedList =
		options.parsedTemplates !== undefined
			? options.parsedTemplates
			: extractTemplates(source, options).map(tpl => parseHtmTemplate(tpl.quasis, tpl.expressions))
	/** @type {LintDiagnostic[]} */
	const diagnostics = []

	function report(ruleId, start, end, message) {
		if (disabled.has(ruleId)) return
		const safeStart = Math.max(0, start)
		const safeEnd = Math.max(safeStart, end)
		const { line, column } = offsetToLineColumn(source, safeStart)
		diagnostics.push({
			filePath,
			ruleId,
			severity: 'error',
			message,
			start: safeStart,
			end: safeEnd,
			length: Math.max(1, safeEnd - safeStart),
			line,
			column,
		})
	}

	for (const { children, anomalies } of parsedList) {

		// 1. Report parser-detected anomalies (htm syntax + JSX-in-HTM + tag balance)
		for (const anomaly of anomalies) {
			const ruleId = ANOMALY_TO_RULE_ID[anomaly.kind]
			if (ruleId) report(ruleId, anomaly.start, anomaly.end, anomaly.message)
		}

		// 2. Walk parsed element tree for structural, semantic, and Preact rules
		/** @param {import('../htm-parser/parse.js').TemplateNode[]} nodes @param {import('../htm-parser/parse.js').ElementNode[]} ancestors */
		function walk(nodes, ancestors) {
			const parent = ancestors.length ? ancestors[ancestors.length - 1] : null
			const parentTag = parent?.tag ? parent.tag.toLowerCase() : ''

			for (const node of nodes) {
				if (node.type !== 'element') continue

				const isComponent = node.tagExprIndex >= 0
				const isStatic = !isComponent && !node.isFragmentSyntax && Boolean(node.tag)
				const lowerTag = isStatic ? node.tag.toLowerCase() : ''

				// Rule: html/htm element name & uninterpolated PascalCase component
				if (isStatic) {
					if (isUninterpolatedComponentName(node.tag, node.namespace)) {
						report(
							RULE_IDS.uninterpolatedComponent,
							node.tagStart,
							node.tagEnd,
							`<${node.tag}> renders as a literal HTML tag in htm; did you mean <\${${node.tag}}>?`,
						)
					} else if (!isKnownElementName(node.tag, node.namespace)) {
						report(
							RULE_IDS.invalidElementName,
							node.openStart,
							node.openEnd,
							`<${node.tag}> is not a valid ${node.namespace.toUpperCase()} element name.`,
						)
					}
				}

				// Rule: HTML elements nested inside <option> or <textarea>
				if (parent && parent.namespace === 'html' && NO_ELEMENT_CHILDREN_TAGS.has(parentTag)) {
					if (isStatic || isComponent) {
						const label = isComponent ? '<${...}>' : `<${node.tag}>`
						report(
							RULE_IDS.invalidRawOrOptionChildren,
							node.openStart,
							node.openEnd,
							`Element ${label} is not allowed inside <${parent.tag}>; browsers ignore or stringify nested elements inside <${parent.tag}>.`,
						)
					}
				}

				// Structural HTML5 rules for static HTML elements
				if (isStatic && node.namespace === 'html') {
					// Rule: <title> outside <head> (only in HTML namespace; <svg><title> is valid!)
					if (lowerTag === 'title' && parent && parent.namespace === 'html' && parentTag && parentTag !== 'head') {
						report(
							RULE_IDS.invalidElementParent,
							node.openStart,
							node.openEnd,
							'<title> element in HTML requires <head> as its parent.',
						)
					}

					// Rule: implicit <tbody> (`<tr>` directly inside `<table>`)
					if (lowerTag === 'tr' && parentTag === 'table') {
						report(
							RULE_IDS.implicitTbody,
							node.openStart,
							node.openEnd,
							'<tr> cannot appear directly under <table>; wrap it in an explicit <tbody> to avoid browser/hydration mismatches.',
						)
					}

					// Rule: invalid table structure (`<td>`/`<th>` outside `<tr>`, `<tr>` outside table section)
					if ((lowerTag === 'td' || lowerTag === 'th') && parent && !parent.isFragmentSyntax && parent.tag !== null && parentTag !== 'tr') {
						report(
							RULE_IDS.invalidTableStructure,
							node.openStart,
							node.openEnd,
							`<${node.tag}> must appear directly inside <tr>.`,
						)
					}
					if (
						lowerTag === 'tr' &&
						parent &&
						!parent.isFragmentSyntax &&
						parent.tag !== null &&
						!['table', 'thead', 'tbody', 'tfoot'].includes(parentTag)
					) {
						report(
							RULE_IDS.invalidTableStructure,
							node.openStart,
							node.openEnd,
							'<tr> must appear inside <thead>, <tbody>, or <tfoot>.',
						)
					}

					// Rule: strict direct-child allowlists (ul, ol, dl, select, table, tr, picture, etc.)
					if (parent && parent.namespace === 'html' && parentTag && STRICT_CHILD_ALLOWLISTS.has(parentTag)) {
						const allowed = STRICT_CHILD_ALLOWLISTS.get(parentTag)
						const coveredBySpecificTableRule =
							(lowerTag === 'tr' && parentTag === 'table') ||
							((lowerTag === 'td' || lowerTag === 'th') && parentTag !== 'tr')
						if (!allowed.has(lowerTag) && !coveredBySpecificTableRule) {
							const ruleId = TABLE_CONTAINER_TAGS.has(parentTag)
								? RULE_IDS.invalidTableStructure
								: RULE_IDS.invalidNesting
							report(
								ruleId,
								node.openStart,
								node.openEnd,
								`<${node.tag}> is not permitted as a direct child of <${parent.tag}>; browser parsing will rewrite the DOM tree.`,
							)
						}
					}

					// Rule: block/flow elements inside <p> (any HTML ancestor <p> without an intervening component/svg boundary)
					if (P_DISALLOWED_DESCENDANT_TAGS.has(lowerTag)) {
						const enclosingP = findNearestHtmlAncestor(ancestors, 'p')
						if (enclosingP) {
							report(
								RULE_IDS.invalidNesting,
								node.openStart,
								node.openEnd,
								`<${node.tag}> cannot be nested inside <p>; browser HTML parsing will implicitly close <p> and break hydration.`,
							)
						}
					}

					// Rule: interactive & form/label illegal nesting
					if (INTERACTIVE_CHILD_TAGS.has(lowerTag)) {
						const enclosingButton = findNearestHtmlAncestor(ancestors, 'button')
						const enclosingAnchor = findNearestHtmlAncestor(ancestors, 'a')
						if (enclosingButton) {
							report(
								RULE_IDS.invalidInteractiveNesting,
								node.openStart,
								node.openEnd,
								`<${node.tag}> cannot be nested inside <button>.`,
							)
						} else if (enclosingAnchor && (lowerTag === 'a' || lowerTag === 'button' || lowerTag === 'input' || lowerTag === 'select' || lowerTag === 'textarea')) {
							report(
								RULE_IDS.invalidInteractiveNesting,
								node.openStart,
								node.openEnd,
								`<${node.tag}> cannot be nested inside <a>.`,
							)
						}
					}
					if (lowerTag === 'form' && findNearestHtmlAncestor(ancestors, 'form')) {
						report(
							RULE_IDS.invalidInteractiveNesting,
							node.openStart,
							node.openEnd,
							'Nested <form> elements are invalid HTML; browsers drop the inner <form>.',
						)
					}
					if (lowerTag === 'label' && findNearestHtmlAncestor(ancestors, 'label')) {
						report(
							RULE_IDS.invalidInteractiveNesting,
							node.openStart,
							node.openEnd,
							'Nested <label> elements are invalid HTML.',
						)
					}
				}

				// Attribute-level rules
				const seenAttrs = new Map()
				let hasClassAttr = false
				let hasClassNameAttr = false
				/** @type {import('../htm-parser/parse.js').AttrNode | null} */
				let secondClassConflictAttr = null
				/** @type {import('../htm-parser/parse.js').AttrNode | null} */
				let dangerousHtmlAttr = null

				for (const attr of node.attributes) {
					if (attr.type !== 'attr') continue

					// Rule: duplicate attribute
					const key = isStatic ? attr.name.toLowerCase() : attr.name
					if (seenAttrs.has(key)) {
						report(
							RULE_IDS.duplicateAttribute,
							attr.nameStart,
							attr.nameEnd,
							`Duplicate attribute "${attr.name}" on <${isComponent ? '${...}' : node.tag}>.`,
						)
					} else {
						seenAttrs.set(key, attr)
					}

					// Rule: conflicting `class` and `className` on HTML/SVG elements
					if (isStatic) {
						const lowerAttr = attr.name.toLowerCase()
						if (lowerAttr === 'class') {
							if (hasClassNameAttr && !secondClassConflictAttr) secondClassConflictAttr = attr
							hasClassAttr = true
						} else if (lowerAttr === 'classname') {
							if (hasClassAttr && !secondClassConflictAttr) secondClassConflictAttr = attr
							hasClassNameAttr = true
						}
					}

					// Rule: string event handler (e.g. `onClick="save()"`, `onclick="save()"`)
					if (
						isStatic &&
						!attr.isBooleanShorthand &&
						!attr.isJsxCurlyValue &&
						isDomEventAttribute(attr.name) &&
						attr.valueParts.length > 0 &&
						attr.valueParts.every(part => part.type === 'text')
					) {
						report(
							RULE_IDS.stringEventHandler,
							attr.nameStart,
							attr.valueEnd,
							`Event handler "${attr.name}" received a string instead of a function; use ${attr.name}=\${handler}.`,
						)
					}

					// Track dangerouslySetInnerHTML
					if (attr.name === 'dangerouslySetInnerHTML') {
						dangerousHtmlAttr = attr
					}
				}

				if (secondClassConflictAttr) {
					report(
						RULE_IDS.conflictingClassAttr,
						secondClassConflictAttr.nameStart,
						secondClassConflictAttr.nameEnd,
						`Element <${node.tag}> specifies both "class" and "className"; use only one in Preact.`,
					)
				}

				if (dangerousHtmlAttr && hasMeaningfulChildren(node)) {
					report(
						RULE_IDS.dangerouslySetInnerHtmlWithChildren,
						dangerousHtmlAttr.nameStart,
						dangerousHtmlAttr.nameEnd,
						`Element <${isComponent ? '${...}' : node.tag}> should not set both "dangerouslySetInnerHTML" and children.`,
					)
				}

				if (node.children.length) {
					ancestors.push(node)
					walk(node.children, ancestors)
					ancestors.pop()
				}
			}
		}

		walk(children, [])
	}

	diagnostics.sort((a, b) => a.start - b.start || a.ruleId.localeCompare(b.ruleId))
	return diagnostics
}

/**
 * Find the nearest enclosing static HTML element matching `targetLowerTag`,
 * stopping if an SVG/MathML namespace boundary is crossed.
 * @param {import('../htm-parser/parse.js').ElementNode[]} ancestors
 * @param {string} targetLowerTag
 * @returns {import('../htm-parser/parse.js').ElementNode | null}
 */
function findNearestHtmlAncestor(ancestors, targetLowerTag) {
	for (let i = ancestors.length - 1; i >= 0; i--) {
		const el = ancestors[i]
		if (el.namespace !== 'html') return null
		if (el.tag && el.tag.toLowerCase() === targetLowerTag) return el
	}
	return null
}

const DEFAULT_LINT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'])
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage'])

/**
 * Recursively collect lintable JS/TS files from file or directory paths.
 * @param {string[]} targets
 * @param {string} cwd
 * @returns {string[]}
 */
export function collectLintFiles(targets, cwd = process.cwd()) {
	/** @type {string[]} */
	const results = []
	const seen = new Set()

	function visit(targetPath) {
		const resolved = path.resolve(cwd, targetPath)
		if (seen.has(resolved) || !fs.existsSync(resolved)) return
		const stat = fs.statSync(resolved)
		if (stat.isFile()) {
			if (DEFAULT_LINT_EXTENSIONS.has(path.extname(resolved)) && !resolved.endsWith('.d.ts')) {
				seen.add(resolved)
				results.push(resolved)
			}
			return
		}
		if (stat.isDirectory()) {
			seen.add(resolved)
			for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
				if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue
				visit(path.join(resolved, entry.name))
			}
		}
	}

	const list = targets.length ? targets : ['.']
	for (const target of list) visit(target)
	results.sort()
	return results
}

/**
 * Lint a list of files on disk.
 * @param {string[]} filePaths
 * @param {{ tags?: string[], strictTags?: boolean, disabledRules?: string[] }} [options]
 * @returns {LintDiagnostic[]}
 */
export function lintFiles(filePaths, options = {}) {
	/** @type {LintDiagnostic[]} */
	const all = []
	for (const filePath of filePaths) {
		const source = fs.readFileSync(filePath, 'utf8')
		all.push(...lintSource(source, filePath, options))
	}
	return all
}
