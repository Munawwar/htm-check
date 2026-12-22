import assert from 'node:assert/strict'
import test from 'node:test'
import { discoverHtmTagNames, extractTemplates, offsetToLineColumn, parseHtmTemplate } from '../packages/htm-parser/index.js'

test('discoverHtmTagNames handles htm/preact, aliases, htm.bind, CDN URLs, and excludes non-htm libraries', () => {
	assert.deepEqual([...discoverHtmTagNames(`import { html } from 'htm/preact'`)], ['html'])
	assert.deepEqual([...discoverHtmTagNames(`import { html as markup } from 'htm/preact'`)], ['html', 'markup'])
	assert.deepEqual(
		[...discoverHtmTagNames(`import htm from 'htm'; const view = htm.bind(h)`)],
		['html', 'view'],
	)
	assert.deepEqual(
		[...discoverHtmTagNames(`import { html as h } from 'https://unpkg.com/htm/preact/standalone.module.js'`)],
		['html', 'h'],
	)
	assert.deepEqual([...discoverHtmTagNames(`import { html } from 'lit'`)], [])
	assert.deepEqual([...discoverHtmTagNames(`import { html } from '@pepper-js/pepper'`)], [])
	assert.deepEqual([...discoverHtmTagNames(`function html() {}`)], [])
})

test('extractTemplates ignores backticks in strings, comments, and regex literals', () => {
	const source = `
		import { html } from 'htm/preact'
		const s1 = "html\`<div>string</div>\`"
		const s2 = 'html\`<div>single</div>\`'
		// html\`<div>line comment</div>\`
		/* html\`<div>block comment</div>\` */
		const re = /html\`<div>regex<\\/div>\`/g
		const ratio = 10 / 2 / 5
		export const real = html\`<section><span>\${ratio}</span></section>\`
	`
	const templates = extractTemplates(source)
	assert.equal(templates.length, 1)
	assert.equal(templates[0].tagName, 'html')
	assert.equal(templates[0].expressions.length, 1)
	assert.equal(templates[0].expressions[0].text, 'ratio')
	assert.equal(source.slice(templates[0].start, templates[0].end), 'html`<section><span>${ratio}</span></section>`')
})

test('extractTemplates handles nested templates and object braces inside interpolations', () => {
	const source = `
		import { html } from 'htm/preact'
		export const list = items => html\`
			<ul class=\${{ active: true }.active ? 'on' : 'off'}>
				\${items.map(item => html\`<li key=\${item.id}>\${item.label}</li>\`)}
			</ul>
		\`
	`
	const templates = extractTemplates(source)
	assert.equal(templates.length, 2)
	assert.equal(templates[0].expressions.length, 2)
	assert.equal(templates[1].expressions.length, 2)
	assert.equal(templates[1].expressions[0].text, 'item.id')
	assert.equal(templates[1].expressions[1].text, 'item.label')
})

test('parseHtmTemplate parses elements, attributes, spreads, dynamic tags, universal close, and namespaces', () => {
	const source = `
		import { html } from 'htm/preact'
		const x = html\`
			<div class="a \${cls}" data-id=\${id} disabled ...$\{rest}>
				<\${Card} title=Hello>
					<svg viewBox="0 0 10 10">
						<foreignObject><input type="text" /></foreignObject>
					</svg>
				<//>
			</div>
		\`
	`
	const [tpl] = extractTemplates(source)
	const { children, anomalies } = parseHtmTemplate(tpl.quasis, tpl.expressions)
	assert.equal(anomalies.length, 0)
	const elements = children.filter(n => n.type === 'element')
	assert.equal(elements.length, 1)

	const div = elements[0]
	assert.equal(div.tag, 'div')
	assert.equal(div.namespace, 'html')
	assert.equal(div.attributes.length, 4)
	assert.equal(div.attributes[0].type, 'attr')
	assert.equal(div.attributes[0].name, 'class')
	assert.equal(div.attributes[0].valueParts.length, 2)
	assert.equal(div.attributes[1].name, 'data-id')
	assert.equal(div.attributes[2].isBooleanShorthand, true)
	assert.equal(div.attributes[3].type, 'spread')

	const card = div.children.find(n => n.type === 'element')
	assert.equal(card.tag, null)
	assert.equal(card.tagExprIndex, 3)
	assert.equal(card.closeTag, '//')

	const svg = card.children.find(n => n.type === 'element')
	assert.equal(svg.tag, 'svg')
	assert.equal(svg.namespace, 'svg')

	const fo = svg.children.find(n => n.type === 'element')
	assert.equal(fo.tag, 'foreignObject')
	assert.equal(fo.namespace, 'svg')

	const input = fo.children.find(n => n.type === 'element')
	assert.equal(input.tag, 'input')
	assert.equal(input.namespace, 'html')
	assert.equal(input.selfClosing, true)
})

test('offsetToLineColumn computes accurate 1-based line and column', () => {
	const src = 'line1\nline2\n  col3'
	assert.deepEqual(offsetToLineColumn(src, 0), { line: 1, column: 1 })
	assert.deepEqual(offsetToLineColumn(src, 6), { line: 2, column: 1 })
	assert.deepEqual(offsetToLineColumn(src, 14), { line: 3, column: 3 })
})

test('regression: $htm.bind, strictTags, unclosed template at EOF, and unclosed curly attr', () => {
	// $ in htm identifier must be regex-escaped
	assert.deepEqual(
		[...discoverHtmTagNames(`import $htm from 'htm'; const view = $htm.bind(h)`)],
		['html', 'view'],
	)
	// strictTags disables auto-discovery
	assert.deepEqual(
		[...discoverHtmTagNames(`import { html as markup } from 'htm/preact'`, { tags: ['custom'], strictTags: true })],
		['custom'],
	)
	// Unclosed template literal at EOF retains its trailing quasi
	const unclosed = extractTemplates(`const x = html\`<div`)
	assert.equal(unclosed.length, 1)
	assert.equal(unclosed[0].quasis.length, 1)
	assert.equal(unclosed[0].quasis[0].raw, '<div')

	// Unclosed `{` in unquoted attr bails on newline instead of swallowing subsequent tags
	const [tpl] = extractTemplates(`const x = html\`<button onClick={save\n><span>ok</span></button>\``)
	const { children } = parseHtmTemplate(tpl.quasis, tpl.expressions)
	const btn = children.find(n => n.type === 'element' && n.tag === 'button')
	assert.ok(btn)
	assert.ok(btn.children.some(n => n.type === 'element' && n.tag === 'span'))
})
