import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { runCli } from '../packages/htm-typecheck/cli.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const validFixtureDir = path.join(__dirname, 'fixtures/valid-preact')
const invalidFixtureDir = path.join(__dirname, 'fixtures/invalid-preact')

function createBufferIo(extra = {}) {
	const out = []
	const err = []
	return {
		io: {
			stdout: { write: chunk => out.push(String(chunk)) },
			stderr: { write: chunk => err.push(String(chunk)) },
			...extra,
		},
		stdout: () => out.join(''),
		stderr: () => err.join(''),
	}
}

test('CLI default mode runs both lint + typecheck and exits 0 on valid project', async () => {
	const buf = createBufferIo({ cwd: validFixtureDir })
	const code = await runCli(['--project', 'tsconfig.json'], buf.io)
	assert.equal(code, 0)
	assert.equal(buf.stderr(), '')
	assert.equal(buf.stdout(), '')
})

test('CLI default mode runs both lint + typecheck and deduplicates overlapping errors', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'htm-tools-cli-'))
	try {
		// Symlink node_modules from repoRoot so preact resolves
		fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(tmpDir, 'node_modules'))
		fs.writeFileSync(
			path.join(tmpDir, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					allowJs: true,
					checkJs: true,
					strict: true,
					noEmit: true,
					skipLibCheck: true,
					module: 'ESNext',
					moduleResolution: 'Bundler',
					target: 'ES2022',
				},
				include: ['app.js'],
			}),
		)
		fs.writeFileSync(
			path.join(tmpDir, 'app.js'),
			`
import { html } from 'htm/preact'
/** @param {{ count: number }} props */
function Counter({ count }) { return html\`<div>\${count}</div>\` }
export const a = html\`<Counter count=\${1} />\`
export const b = html\`<input type="text"><button>Go</button>\`
export const c = html\`<\${Counter} count=\${'bad'} />\`
`,
		)

		const buf = createBufferIo({ cwd: tmpDir })
		const code = await runCli(['--format', 'json'], buf.io)
		assert.equal(code, 1)
		const parsed = JSON.parse(buf.stdout())
		assert.equal(parsed.ok, false)
		assert.equal(parsed.mode, 'check')
		const codes = parsed.diagnostics.map(d => d.code)
		assert.ok(codes.includes('htm/uninterpolated-component'))
		assert.ok(codes.includes('htm/void-element-not-self-closed'))
		assert.ok(codes.includes('TS2322'))
		// Overlapping TS error on `<Counter />` should be suppressed in favor of htm/uninterpolated-component
		assert.equal(parsed.diagnostics.filter(d => d.line === 5).length, 1)
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true })
	}
})

test('CLI lint subcommand runs standalone without Preact or TypeScript installed', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'htm-tools-lint-only-'))
	try {
		fs.writeFileSync(
			path.join(tmpDir, 'page.js'),
			`export const page = html\`<table><tr><td>Hi</td></tr></table>\``,
		)
		const buf = createBufferIo({ cwd: tmpDir })
		const code = await runCli(['lint', 'page.js'], buf.io)
		assert.equal(code, 1)
		assert.ok(buf.stdout().includes('htm/implicit-tbody'))
		assert.ok(buf.stdout().includes('htm-tools found 1 issue.'))

		// Same file with --disable-rule passes
		const buf2 = createBufferIo({ cwd: tmpDir })
		const code2 = await runCli(['lint', '--disable-rule', 'htm/implicit-tbody', 'page.js'], buf2.io)
		assert.equal(code2, 0)
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true })
	}
})

test('CLI types subcommand runs typecheck only', async () => {
	const buf = createBufferIo({ cwd: invalidFixtureDir })
	const code = await runCli(['types', '--project', 'tsconfig.json', '--format', 'json'], buf.io)
	assert.equal(code, 1)
	const parsed = JSON.parse(buf.stdout())
	assert.equal(parsed.mode, 'types')
	assert.ok(parsed.diagnostics.every(d => d.source === 'types'))
	assert.equal(parsed.errorCount, 11)
})

test('CLI help and invalid options return expected exit codes', async () => {
	const helpBuf = createBufferIo()
	assert.equal(await runCli(['--help'], helpBuf.io), 0)
	assert.ok(helpBuf.stdout().includes('htm-tools lint'))
	assert.ok(helpBuf.stdout().includes('htm-tools types'))
	assert.ok(helpBuf.stdout().includes('htm-tools lsp'))

	const badBuf = createBufferIo()
	assert.equal(await runCli(['--not-a-flag'], badBuf.io), 2)
	assert.ok(badBuf.stderr().includes('Unknown option'))
})

test('Executable bin script `htm-tools` supports default, check, lint, and types subcommands', () => {
	const bin = path.join(repoRoot, 'bin/htm-tools.js')
	const outDefault = execFileSync(process.execPath, [bin, '-p', 'tsconfig.json'], {
		cwd: validFixtureDir,
		encoding: 'utf8',
	})
	assert.equal(outDefault, '')

	const outCheck = execFileSync(process.execPath, [bin, 'check', '-p', 'tsconfig.json'], {
		cwd: validFixtureDir,
		encoding: 'utf8',
	})
	assert.equal(outCheck, '')

	const outLint = execFileSync(process.execPath, [bin, 'lint', 'src'], {
		cwd: validFixtureDir,
		encoding: 'utf8',
	})
	assert.equal(outLint, '')

	const outTypes = execFileSync(process.execPath, [bin, 'types', '-p', 'tsconfig.json'], {
		cwd: validFixtureDir,
		encoding: 'utf8',
	})
	assert.equal(outTypes, '')
})
