import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
	buildPreactHelperDts,
	checkProject,
	lowerSource,
	typecheckProject,
} from '../packages/htm-typecheck/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesRoot = path.join(__dirname, 'fixtures')
const validFixtureDir = path.join(fixturesRoot, 'valid-preact')
const invalidFixtureDir = path.join(fixturesRoot, 'invalid-preact')
const jsconfigFixtureDir = path.join(fixturesRoot, 'jsconfig-project')
const legacyTs5Dir = '/home/webdev/Projects/personal/Pepper/node_modules/typescript'

function lineOf(filePath, snippet) {
	const text = fs.readFileSync(filePath, 'utf8')
	const idx = text.indexOf(snippet)
	assert.notEqual(idx, -1, `Snippet not found in ${filePath}: ${snippet}`)
	return text.slice(0, idx).split('\n').length
}

test('lowerSource handles nested templates, multi-root arrays, spreads, and interpolated attrs', () => {
	const source = `
import { html } from 'htm/preact'
export const a = html\`<div class="x \${y}" ...$\{p} disabled>\${items.map(i => html\`<span>\${i}</span>\`)}</div>\`
export const b = html\`<a /><b />\`
`
	const res = lowerSource(source)
	assert.equal(res.changed, true)
	assert.ok(res.code.includes('__htmEl("div"'))
	assert.ok(res.code.includes('`x ${(y)}`'))
	assert.ok(res.code.includes('...(p)'))
	assert.ok(res.code.includes('"disabled": true'))
	assert.ok(res.code.includes('__htmEl("span"'))
	assert.ok(res.code.includes('[__htmEl("a", null), __htmEl("b", null)]'))

	// Component with both explicit `children` prop and child elements still preserves child elements
	const bothChildren = lowerSource(`import { html } from 'htm/preact'\nexport const c = html\`<\${Box} children=\${x}><span>y</span><//>\``)
	assert.ok(bothChildren.code.includes('"children": (x)'))
	assert.ok(bothChildren.code.includes('__htmEl("span", null, "y")'))
})

test('TS 7.1: valid Preact + JSDoc + Signals + TS fixture passes with zero lint & typecheck errors', async () => {
	const result = await checkProject({
		mode: 'check',
		cwd: validFixtureDir,
		project: 'tsconfig.json',
	})
	assert.match(result.engine || '', /^typescript@7\./)
	assert.deepEqual(result.diagnostics, [])
	assert.equal(result.ok, true)
})

test('TS 7.1: invalid Preact fixture reports all 11 type errors mapped to exact original lines', async () => {
	const result = await typecheckProject({
		cwd: invalidFixtureDir,
		project: 'tsconfig.json',
	})
	assert.match(result.engine, /^typescript@7\./)

	const filePath = path.join(invalidFixtureDir, 'src/type-errors.js')
	const expectedCases = [
		{ snippet: 'badIntrinsicAttr', code: 'TS2322', msg: 'Signalish<boolean | undefined>' },
		{ snippet: 'badSignalAttr', code: 'TS2322', msg: 'Signalish<boolean | undefined>' },
		{ snippet: 'bogusIntrinsicProp', code: 'TS2353', msg: 'bogusProp' },
		{ snippet: 'badCompProp', code: 'TS2322', msg: "not assignable to type 'number'" },
		{ snippet: 'missingCompProp', code: 'TS2345', msg: "'count' is missing" },
		{ snippet: 'missingChildren', code: 'TS2345', msg: "'children' is missing" },
		{ snippet: 'badClassComp', code: 'TS2322', msg: "not assignable to type 'number'" },
		{ snippet: 'badTagHole', code: 'TS2345', msg: "type '123'" },
		{ snippet: 'badEventAccess', code: 'TS2339', msg: 'nonExistentProp' },
		{ snippet: 'badNested', code: 'TS2322', msg: 'Signalish<number | undefined>' },
		{ snippet: 'badOutsideJs', code: 'TS2322', msg: "not assignable to type 'number'" },
	]

	for (const exp of expectedCases) {
		const expectedLine = lineOf(filePath, exp.snippet)
		const found = result.diagnostics.find(
			d => d.filePath === filePath && d.line === expectedLine && d.code === exp.code && d.message.includes(exp.msg),
		)
		assert.ok(
			found,
			`Expected ${exp.code} (${exp.msg}) at line ${expectedLine} (${exp.snippet}). Actual diagnostics:\n${JSON.stringify(result.diagnostics, null, 2)}`,
		)
	}
	assert.equal(result.diagnostics.length, expectedCases.length)
})

test('TS 7.1: jsconfig.json project auto-enables checkJs and checks htm components', async () => {
	const result = await checkProject({
		mode: 'check',
		cwd: jsconfigFixtureDir,
	})
	assert.equal(result.ok, false)
	assert.equal(result.diagnostics.length, 1)
	assert.equal(result.diagnostics[0].code, 'TS2322')
	assert.ok(result.diagnostics[0].message.includes("not assignable to type 'string'"))
})

test('TS 7.1: zero-config direct file target works without tsconfig.json', async () => {
	const result = await typecheckProject({
		cwd: jsconfigFixtureDir,
		targets: ['src/index.js'],
	})
	assert.equal(result.diagnostics.length, 1)
	assert.equal(result.diagnostics[0].code, 'TS2322')
})

test('TS 5.x legacy adapter parity (runs same valid & invalid fixtures on TS 5.9)', async t => {
	if (!fs.existsSync(path.join(legacyTs5Dir, 'package.json'))) {
		t.skip('TS 5.x not installed locally for cross-version test')
		return
	}

	const validResult = await checkProject({
		mode: 'check',
		cwd: validFixtureDir,
		project: 'tsconfig.json',
		typescriptPath: legacyTs5Dir,
	})
	assert.match(validResult.engine || '', /^typescript@5\./)
	assert.deepEqual(validResult.diagnostics, [])
	assert.equal(validResult.ok, true)

	const invalidResult = await typecheckProject({
		cwd: invalidFixtureDir,
		project: 'tsconfig.json',
		typescriptPath: legacyTs5Dir,
	})
	assert.match(invalidResult.engine, /^typescript@5\./)
	assert.equal(invalidResult.diagnostics.length, 11)
	assert.ok(invalidResult.diagnostics.some(d => d.code === 'TS2353' && d.message.includes('bogusProp')))
	assert.ok(invalidResult.diagnostics.some(d => d.code === 'TS2339' && d.message.includes('nonExistentProp')))
})

test('buildPreactHelperDts selects Preact 10 JSXInternal vs Preact 11+ module augmentation', () => {
	const p10 = buildPreactHelperDts('/app/client', { pkgDir: '/app/client/node_modules/preact', major: 10 })
	assert.ok(p10.includes('declare module "./node_modules/preact/src/jsx.js"'))
	assert.ok(p10.includes('namespace JSXInternal'))

	const p11 = buildPreactHelperDts('/app/client', { pkgDir: '/app/client/node_modules/preact', major: 11 })
	assert.ok(p11.includes('declare module "preact"'))
	assert.ok(!p11.includes('namespace JSXInternal'))
})
