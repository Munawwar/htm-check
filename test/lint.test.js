import assert from 'node:assert/strict'
import test from 'node:test'
import { lintSource, RULE_IDS } from '../packages/htm-lint/index.js'

const coveredRules = new Set()

function expectRule(source, expectedRuleId, messageSubstring) {
	coveredRules.add(expectedRuleId)
	const diagnostics = lintSource(source, 'test.js')
	const match = diagnostics.find(d => d.ruleId === expectedRuleId)
	assert.ok(
		match,
		`Expected rule "${expectedRuleId}" in diagnostics, got: ${JSON.stringify(diagnostics.map(d => ({ ruleId: d.ruleId, msg: d.message })))}`,
	)
	if (messageSubstring) {
		assert.ok(
			match.message.includes(messageSubstring),
			`Expected "${expectedRuleId}" message to include "${messageSubstring}", got: "${match.message}"`,
		)
	}
	return diagnostics
}

// --- A. htm-Specific & JSX-Accident Rules ---

test('Rule: htm/void-element-not-self-closed', () => {
	const diags = expectRule(
		`const x = html\`<div><input type="text"><button>Go</button></div>\``,
		RULE_IDS.voidElementNotSelfClosed,
		'<input>',
	)
	// Verify smart recovery prevents cascading mismatch errors on subsequent tags
	assert.equal(diags.length, 1)
	expectRule(`const x = html\`<p>Hello<br>World</p>\``, RULE_IDS.voidElementNotSelfClosed, '<br>')
})

test('Rule: htm/uninterpolated-component', () => {
	const diags = expectRule(
		`const x = html\`<Counter count=\${1} />\``,
		RULE_IDS.uninterpolatedComponent,
		'<${Counter}>',
	)
	// Should NOT double-report invalid-element-name for PascalCase component
	assert.ok(!diags.some(d => d.ruleId === RULE_IDS.invalidElementName))
})

test('Rule: htm/jsx-curly-syntax (attribute, spread, and comment)', () => {
	expectRule(`const x = html\`<button onClick={save}>Go</button>\``, RULE_IDS.jsxCurlySyntax, 'onClick=${save}')
	expectRule(`const x = html\`<div {...props}>Hi</div>\``, RULE_IDS.jsxCurlySyntax, '...${props}')
	expectRule(`const x = html\`<div>{/* note */}</div>\``, RULE_IDS.jsxCurlySyntax, '<!-- ... -->')
	expectRule(
		`const x = html\`<button onClick={e => save(e)}>Go</button>\``,
		RULE_IDS.jsxCurlySyntax,
		'onClick=${e => save(e)}',
	)
})

test('Rule: htm/jsx-fragment-syntax', () => {
	expectRule(`const x = html\`<><span>a</span><span>b</span></>\``, RULE_IDS.jsxFragmentSyntax, '<>')
	expectRule(`const x = html\`<div></>\``, RULE_IDS.jsxFragmentSyntax, '</>')
})

test('Rule: htm/stray-attribute-interpolation', () => {
	expectRule(`const x = html\`<div \${props}>Hi</div>\``, RULE_IDS.strayAttributeInterpolation)
	expectRule(`const x = html\`<div class=foo \${extra}>Hi</div>\``, RULE_IDS.strayAttributeInterpolation)
	expectRule(`const x = html\`<input \${cond ? 'disabled' : ''} />\``, RULE_IDS.strayAttributeInterpolation)
})

test('Rule: htm/spread-whitespace', () => {
	expectRule(`const x = html\`<div ... \${props}>Hi</div>\``, RULE_IDS.spreadWhitespace, '...${expr}')
})

test('Rule: htm/unquoted-attr-slash', () => {
	expectRule(`const x = html\`<a href=https://example.com/>Home</a>\``, RULE_IDS.unquotedAttrSlash)
	expectRule(`const x = html\`<a href=/about/>About</a>\``, RULE_IDS.unquotedAttrSlash)
})

test('Rule: htm/comment-interpolation', () => {
	expectRule(`const x = html\`<div><!-- \${note} --></div>\``, RULE_IDS.commentInterpolation)
})

// --- B. Tag Balance & Syntax Integrity ---

test('Rule: htm/missing-closing-tag', () => {
	expectRule(`const x = html\`<div><span>hello</div>\``, RULE_IDS.mismatchedClosingTag)
	expectRule(`const x = html\`<div><span>hello</span>\``, RULE_IDS.missingClosingTag, '<div>')
	expectRule(`const x = html\`<\${Card}><span>hello</span>\``, RULE_IDS.missingClosingTag, '<${Card}>')
})

test('Rule: htm/mismatched-closing-tag', () => {
	expectRule(`const x = html\`<div><span>hi</div></span>\``, RULE_IDS.mismatchedClosingTag)
	expectRule(`const x = html\`<\${Alpha}>hi</\${Bravo}>\``, RULE_IDS.mismatchedClosingTag, '</${Bravo}>')
})

test('Rule: htm/extra-closing-tag', () => {
	expectRule(`const x = html\`<div>hi</div></div>\``, RULE_IDS.extraClosingTag, '</div>')
	expectRule(`const x = html\`<div>hi</div><//>\``, RULE_IDS.extraClosingTag, '<//>')
})

test('Rule: htm/void-content', () => {
	expectRule(`const x = html\`<input type="text"></input>\``, RULE_IDS.voidContent, '</input>')
	expectRule(`const x = html\`<br /></br>\``, RULE_IDS.voidContent, '</br>')
})

test('Rule: htm/close-tag-attribute', () => {
	expectRule(`const x = html\`<div>hi</div class="x">\``, RULE_IDS.closeTagAttribute)
})

test('Rule: htm/duplicate-attribute', () => {
	expectRule(`const x = html\`<div title="a" title="b"></div>\``, RULE_IDS.duplicateAttribute, '"title"')
	expectRule(`const x = html\`<button onClick=\${a} onclick=\${b}></button>\``, RULE_IDS.duplicateAttribute)
	expectRule(`const x = html\`<\${Card} foo=\${1} foo=\${2} />\``, RULE_IDS.duplicateAttribute, '"foo"')
})

// --- C. HTML5 Structural & SSR-Hydration Rules ---

test('Rule: htm/implicit-tbody', () => {
	expectRule(`const x = html\`<table><tr><td>A</td></tr></table>\``, RULE_IDS.implicitTbody, '<tbody>')
})

test('Rule: htm/invalid-table-structure', () => {
	expectRule(`const x = html\`<div><td>orphan</td></div>\``, RULE_IDS.invalidTableStructure, '<td>')
	expectRule(`const x = html\`<div><tr><td>orphan</td></tr></div>\``, RULE_IDS.invalidTableStructure, '<tr>')
	expectRule(`const x = html\`<table><tbody><div>bad</div></tbody></table>\``, RULE_IDS.invalidTableStructure)
})

test('Rule: htm/invalid-nesting', () => {
	expectRule(`const x = html\`<p><div>block in p</div></p>\``, RULE_IDS.invalidNesting, '<p>')
	expectRule(`const x = html\`<p><span><div>deep block in p</div></span></p>\``, RULE_IDS.invalidNesting, '<p>')
	expectRule(`const x = html\`<p><p>nested p</p></p>\``, RULE_IDS.invalidNesting, '<p>')
	expectRule(`const x = html\`<ul><div>not li</div></ul>\``, RULE_IDS.invalidNesting, '<ul>')
	expectRule(`const x = html\`<select><div>not option</div></select>\``, RULE_IDS.invalidNesting, '<select>')
})

test('Rule: htm/invalid-interactive-nesting', () => {
	expectRule(`const x = html\`<a href="/a"><a href="/b">nested</a></a>\``, RULE_IDS.invalidInteractiveNesting, '<a>')
	expectRule(`const x = html\`<button><button>nested</button></button>\``, RULE_IDS.invalidInteractiveNesting, '<button>')
	expectRule(`const x = html\`<button><a href="/x">link in button</a></button>\``, RULE_IDS.invalidInteractiveNesting, '<button>')
	expectRule(`const x = html\`<a href="/x"><button>button in link</button></a>\``, RULE_IDS.invalidInteractiveNesting, '<a>')
	expectRule(`const x = html\`<button><input type="text" /></button>\``, RULE_IDS.invalidInteractiveNesting, '<button>')
	expectRule(`const x = html\`<form><form></form></form>\``, RULE_IDS.invalidInteractiveNesting, '<form>')
	expectRule(`const x = html\`<label><label>inner</label></label>\``, RULE_IDS.invalidInteractiveNesting, '<label>')
})

test('Rule: htm/invalid-raw-or-option-children', () => {
	expectRule(`const x = html\`<select><option><span>bold</span></option></select>\``, RULE_IDS.invalidRawOrOptionChildren, '<option>')
	expectRule(`const x = html\`<textarea><div>nope</div></textarea>\``, RULE_IDS.invalidRawOrOptionChildren, '<textarea>')
})

test('Rule: htm/invalid-element-name', () => {
	expectRule(`const x = html\`<bogustag>hi</bogustag>\``, RULE_IDS.invalidElementName, '<bogustag>')
	expectRule(`const x = html\`<svg><notanSvgTag /></svg>\``, RULE_IDS.invalidElementName, 'SVG')
})

test('Rule: htm/invalid-element-parent', () => {
	expectRule(`const x = html\`<div><title>Oops</title></div>\``, RULE_IDS.invalidElementParent, '<head>')
})

// --- D. Preact-Specific Template Pitfalls ---

test('Rule: htm/conflicting-class-attr', () => {
	expectRule(`const x = html\`<div class="a" className="b"></div>\``, RULE_IDS.conflictingClassAttr)
	expectRule(`const x = html\`<div className="a" class="b"></div>\``, RULE_IDS.conflictingClassAttr)
	expectRule(`const x = html\`<div CLASS="a" className="b"></div>\``, RULE_IDS.conflictingClassAttr)
})

test('Rule: htm/string-event-handler', () => {
	expectRule(`const x = html\`<button onClick="save()">Save</button>\``, RULE_IDS.stringEventHandler, 'onClick')
	expectRule(`const x = html\`<button onclick="save()">Save</button>\``, RULE_IDS.stringEventHandler, 'onclick')
})

test('Rule: htm/dangerously-set-inner-html-with-children', () => {
	expectRule(
		`const x = html\`<div dangerouslySetInnerHTML=\${{ __html: '<b>hi</b>' }}>extra</div>\``,
		RULE_IDS.dangerouslySetInnerHtmlWithChildren,
	)
	expectRule(
		`const x = html\`<div dangerouslySetInnerHTML=\${{ __html: '<b>hi</b>' }}><span>child</span></div>\``,
		RULE_IDS.dangerouslySetInnerHtmlWithChildren,
	)
})

// --- Negative / Zero False Positive Tests ---

test('Valid HTML5, SVG, MathML, custom elements, Preact, and htm idioms report zero diagnostics', () => {
	const validSource = `
		import { html } from 'htm/preact'

		export const view = html\`
			<div class="root" data-json='{"a":1}' title="{literal-quoted}">
				<style>body { color: red; }</style>
				<a href="https://example.com/">
					<div>Block inside anchor is valid in HTML5</div>
				</a>
				<div class=unquoted/>
				<input type="text" disabled />
				<br />
				<table>
					<thead><tr><th>Col</th></tr></thead>
					<tbody><tr><td>Val</td></tr></tbody>
				</table>
				<ul><li>Item</li></ul>
				<dl><div><dt>Term</dt><dd>Def</dd></div></dl>
				<select><optgroup label="G"><option value="1">One</option></optgroup></select>
				<textarea>Plain text \${val}</textarea>
				<div dangerouslySetInnerHTML=\${{ __html: raw }}>   </div>
				<button onClick=\${save}>Save</button>
				<\${Card} foo=\${1} Foo=\${2} ...$\{rest}>
					<span>Inside component</span>
				<//>
				<\${Card}><span>Matching dynamic close</span></\${Card}>
				<svg viewBox="0 0 24 24">
					<title>Valid SVG Title</title>
					<defs>
						<linearGradient id="g"><stop offset="0%" /></linearGradient>
						<clipPath id="c"><rect width="10" height="10" /></clipPath>
					</defs>
					<foreignObject><p><span>HTML inside foreignObject</span></p></foreignObject>
				</svg>
				<math><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow></math>
				<my-custom-element data-test="ok"></my-custom-element>
			</div>
		\`

		// Partial fragment templates (no enclosing parent) should not false-positive
		export const row = html\`<tr><td>\${cell}</td></tr>\`
		export const item = html\`<li>\${label}</li>\`
		export const doc = html\`<html><head><title>Page</title></head><body><main>Hi</main></body></html>\`
	`
	const diagnostics = lintSource(validSource, 'valid.js')
	assert.deepEqual(diagnostics, [])
})

test('disabledRules option suppresses specified rules', () => {
	const source = `const x = html\`<div class="a" className="b"></div>\``
	assert.equal(lintSource(source, 'test.js', { disabledRules: [RULE_IDS.conflictingClassAttr] }).length, 0)
})

test('meta-check: every rule in RULE_IDS is covered by tests', () => {
	const allRuleIds = Object.values(RULE_IDS)
	const missing = allRuleIds.filter(id => !coveredRules.has(id))
	assert.deepEqual(missing, [], `Uncovered lint rules: ${missing.join(', ')}`)
	assert.equal(allRuleIds.length, 24)
})
