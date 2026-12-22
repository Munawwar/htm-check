import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createLspConnection, filePathToUri, offsetToLspPosition, startLspServer } from '../packages/htm-lsp/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const validFixtureDir = path.join(__dirname, 'fixtures/valid-preact')
const legacyTs5Dir = '/home/webdev/Projects/personal/Pepper/node_modules/typescript'

/**
 * Create a lightweight test client wired to a pair of Node streams.
 */
function createTestLspHarness(serverOptions = {}) {
	const clientToServer = new PassThrough()
	const serverToClient = new PassThrough()
	const server = startLspServer({
		input: clientToServer,
		output: serverToClient,
		debounceMs: 0,
		...serverOptions,
	})

	const client = createClientOverStreams(serverToClient, clientToServer)
	return {
		...client,
		async close() {
			await client.request('shutdown', null)
			client.notify('exit', null)
			client.dispose()
			await server.dispose()
		},
	}
}

function createClientOverStreams(readable, writable) {
	let nextId = 1
	const pending = new Map()
	const notifications = []
	const notificationWaiters = []

	const conn = createLspConnection(readable, writable, msg => {
		if (msg.id !== undefined && pending.has(msg.id)) {
			const entry = pending.get(msg.id)
			pending.delete(msg.id)
			if (msg.error) entry.reject(new Error(msg.error.message))
			else entry.resolve(msg.result)
			return
		}
		if (msg.method) {
			notifications.push(msg)
			for (let i = notificationWaiters.length - 1; i >= 0; i--) {
				const waiter = notificationWaiters[i]
				if (waiter.predicate(msg)) {
					notificationWaiters.splice(i, 1)
					waiter.resolve(msg)
				}
			}
		}
	})

	function request(method, params) {
		const id = nextId++
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject })
			conn.send({ id, method, params })
		})
	}

	function notify(method, params) {
		conn.sendNotification(method, params)
	}

	function waitForNotification(predicate, timeoutMs = 8000) {
		const existing = notifications.find(predicate)
		if (existing) return Promise.resolve(existing)
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error(`Timed out waiting for LSP notification. Seen: ${JSON.stringify(notifications.slice(-5))}`))
			}, timeoutMs)
			notificationWaiters.push({
				predicate,
				resolve: msg => {
					clearTimeout(timer)
					resolve(msg)
				},
			})
		})
	}

	return {
		request,
		notify,
		notifications,
		waitForNotification,
		dispose: () => conn.dispose(),
	}
}

function posOf(text, snippet, delta = 0) {
	const idx = text.indexOf(snippet)
	assert.notEqual(idx, -1, `Snippet not found: ${snippet}`)
	return offsetToLspPosition(text, idx + delta)
}

test('LSP (TS 7.1): diagnostics publish lint + template-scoped TS errors without duplicating outer JS errors', async () => {
	const harness = createTestLspHarness()
	try {
		const initRes = await harness.request('initialize', {
			rootUri: filePathToUri(validFixtureDir),
			capabilities: {},
		})
		assert.equal(initRes.serverInfo.name, 'htm-tools-lsp')
		assert.equal(initRes.capabilities.hoverProvider, true)
		harness.notify('initialized', {})

		const docPath = path.join(validFixtureDir, 'src/__lsp_diag_test.js')
		const docUri = filePathToUri(docPath)
		const text = `import { html } from 'htm/preact'
import { Counter } from './components.js'

// Outer JS error — must NOT be duplicated by htm-lsp (tsc --lsp handles outer JS!)
/** @type {number} */
export const outerErr = 'not-a-number'

// Template type error + HTML lint error + overlapping uninterpolated component
export const badProp = html\`<\${Counter} label="Hi" count=\${'oops'} onIncrement=\${() => {}} />\`
export const badHtml = html\`<table><tr><td>cell</td></tr></table>\`
export const uninterp = html\`<Counter label="Hi" />\`
`
		harness.notify('textDocument/didOpen', {
			textDocument: { uri: docUri, languageId: 'javascript', version: 1, text },
		})

		// Wait for the semantic diagnostic pass (which includes TS2322 alongside htm/* lint)
		const pub = await harness.waitForNotification(
			m =>
				m.method === 'textDocument/publishDiagnostics' &&
				m.params.uri === docUri &&
				m.params.diagnostics.some(d => d.code === 'TS2322'),
		)

		const codes = pub.params.diagnostics.map(d => d.code)
		assert.ok(codes.includes('TS2322'), `Expected TS2322 in ${JSON.stringify(codes)}`)
		assert.ok(codes.includes('htm/implicit-tbody'), `Expected htm/implicit-tbody in ${JSON.stringify(codes)}`)
		assert.ok(
			codes.includes('htm/uninterpolated-component'),
			`Expected htm/uninterpolated-component in ${JSON.stringify(codes)}`,
		)
		// Outer JS error on line 5 (0-based) must NOT be reported by htm-lsp
		assert.ok(
			!pub.params.diagnostics.some(d => d.range.start.line === 5),
			`Outer JS error should not be duplicated by htm-lsp: ${JSON.stringify(pub.params.diagnostics)}`,
		)
		// Overlapping TS error on `<Counter />` line should be suppressed
		assert.equal(pub.params.diagnostics.filter(d => d.range.start.line === 10).length, 1)

		// Closing document clears diagnostics
		harness.notifications.length = 0
		harness.notify('textDocument/didClose', { textDocument: { uri: docUri } })
		const cleared = await harness.waitForNotification(
			m =>
				m.method === 'textDocument/publishDiagnostics' &&
				m.params.uri === docUri &&
				m.params.diagnostics.length === 0,
		)
		assert.deepEqual(cleared.params.diagnostics, [])
	} finally {
		await harness.close()
	}
})

test('LSP (TS 7.1): completions cover HTML/SVG tags, Preact attributes, component props (including unclosed tags), and spreads', async () => {
	const harness = createTestLspHarness()
	try {
		await harness.request('initialize', { rootUri: filePathToUri(validFixtureDir), capabilities: {} })
		harness.notify('initialized', {})

		const docPath = path.join(validFixtureDir, 'src/__lsp_ac_test.js')
		const docUri = filePathToUri(docPath)
		const text = `import { html } from 'htm/preact'
import { Counter } from './components.js'

export const t1 = html\`<in\`
export const t2 = html\`<svg><linearG\`
export const t3 = html\`<input dis />\`
export const t4 = html\`<\${Counter}  />\`
export const t5 = html\`<\${Counter} label="Hi" cou\`
export const t5b = html\`<\${Counter}  count=\${1} />\`
export const t6 = html\`<\${Counter} ...\${{  }} />\`
export const outside = 123
`
		harness.notify('textDocument/didOpen', {
			textDocument: { uri: docUri, languageId: 'javascript', version: 1, text },
		})

		// 1. HTML tag completion
		const c1 = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '<in`', 3),
		})
		assert.ok(c1?.items?.some(i => i.label === 'input' && i.detail?.includes('void')))

		// 2. SVG tag completion
		const c2 = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '<linearG`', 8),
		})
		assert.ok(c2?.items?.some(i => i.label === 'linearGradient'))

		// 3. Preact intrinsic attribute completion (and no trailing `?`)
		const c3 = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '<input dis />', 10),
		})
		assert.ok(c3?.items?.some(i => i.label === 'disabled' && i.textEdit?.newText === 'disabled'))
		assert.ok(!c3?.items?.some(i => i.label.endsWith('?')))

		// 4. Component prop completion (required sorted before optional, `jsx` excluded)
		const c4 = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '<${Counter}  />', 12),
		})
		const labels4 = c4?.items?.map(i => i.label) || []
		assert.ok(labels4.includes('label'))
		assert.ok(labels4.includes('count'))
		assert.ok(labels4.includes('disabled'))
		assert.ok(labels4.includes('onIncrement'))
		assert.ok(!labels4.includes('jsx'))
		const countItem = c4.items.find(i => i.label === 'count')
		const disabledItem = c4.items.find(i => i.label === 'disabled')
		assert.ok(countItem.sortText < disabledItem.sortText)

		// 5. Partial component prop completion on unclosed tag while typing
		const c5 = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, 'label="Hi" cou`', 14),
		})
		const labels5 = c5?.items?.map(i => i.label) || []
		assert.ok(labels5.includes('count'))
		assert.ok(!labels5.includes('label'))

		// 5b. Completion BEFORE a later interpolated attribute (tag closes in a later quasi)
		const c5b = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '<${Counter}  count=${1} />', 12),
		})
		const labels5b = c5b?.items?.map(i => i.label) || []
		assert.ok(labels5b.includes('label'))
		assert.ok(labels5b.includes('onIncrement'))
		assert.ok(!labels5b.includes('count'))

		// 6. Spread object literal prop completion
		const c6 = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '...${{  }}', 7),
		})
		const labels6 = c6?.items?.map(i => i.label) || []
		assert.ok(labels6.includes('label'))
		assert.ok(labels6.includes('count'))

		// 7. Outside template returns null
		const cOut = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, 'outside = 123', 3),
		})
		assert.equal(cOut, null)
	} finally {
		await harness.close()
	}
})

test('LSP (TS 7.1): hover works on HTML tags and component props', async () => {
	const harness = createTestLspHarness()
	try {
		await harness.request('initialize', { rootUri: filePathToUri(validFixtureDir), capabilities: {} })
		harness.notify('initialized', {})

		const docPath = path.join(validFixtureDir, 'src/__lsp_hover_test.js')
		const docUri = filePathToUri(docPath)
		const text = `import { html } from 'htm/preact'
import { Counter } from './components.js'

export const a = html\`<input type="text" />\`
export const b = html\`<\${Counter} label="Hi" count=\${42} onIncrement=\${() => {}} />\`
`
		harness.notify('textDocument/didOpen', {
			textDocument: { uri: docUri, languageId: 'javascript', version: 1, text },
		})

		const hTag = await harness.request('textDocument/hover', {
			textDocument: { uri: docUri },
			position: posOf(text, '<input', 2),
		})
		assert.ok(hTag?.contents?.value?.includes('<input>'))
		assert.ok(hTag?.contents?.value?.includes('void'))

		const hProp = await harness.request('textDocument/hover', {
			textDocument: { uri: docUri },
			position: posOf(text, 'count=${42}', 2),
		})
		assert.ok(hProp?.contents?.value?.includes('count'))
		assert.ok(hProp?.contents?.value?.includes('number'))

		// Edit document (shift lines + add new prop) and verify hover snapshot refreshes immediately
		const updatedText = `// shifted line 1\n// shifted line 2\n${text.replace('count=${42}', 'label="Updated" count=${99}')}`
		harness.notify('textDocument/didChange', {
			textDocument: { uri: docUri, version: 2 },
			contentChanges: [{ text: updatedText }],
		})
		const hAfterEdit = await harness.request('textDocument/hover', {
			textDocument: { uri: docUri },
			position: posOf(updatedText, 'count=${99}', 2),
		})
		assert.ok(hAfterEdit?.contents?.value?.includes('count'))
		assert.ok(hAfterEdit?.contents?.value?.includes('number'))
	} finally {
		await harness.close()
	}
})

test('LSP degrades gracefully without Preact/TypeScript (instant HTML lint + static completions)', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'htm-lsp-no-preact-'))
	const harness = createTestLspHarness()
	try {
		await harness.request('initialize', { rootUri: filePathToUri(tmpDir), capabilities: {} })
		harness.notify('initialized', {})

		const docPath = path.join(tmpDir, 'plain.js')
		const docUri = filePathToUri(docPath)
		const text = `export const v = html\`<input class="x"><div onC />\`\n`
		harness.notify('textDocument/didOpen', {
			textDocument: { uri: docUri, languageId: 'javascript', version: 1, text },
		})

		const pub = await harness.waitForNotification(
			m =>
				m.method === 'textDocument/publishDiagnostics' &&
				m.params.uri === docUri &&
				m.params.diagnostics.some(d => d.code === 'htm/void-element-not-self-closed'),
		)
		assert.ok(pub.params.diagnostics.some(d => d.code === 'htm/void-element-not-self-closed'))

		const comp = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '<div onC />', 8),
		})
		assert.ok(comp?.items?.some(i => i.label === 'onClick'))
	} finally {
		await harness.close()
		fs.rmSync(tmpDir, { recursive: true, force: true })
	}
})

test('LSP works over real child-process stdio via `htm-tools lsp --stdio`', async () => {
	const proc = spawn(process.execPath, [path.join(repoRoot, 'bin/htm-tools.js'), 'lsp', '--stdio'], {
		cwd: validFixtureDir,
		stdio: ['pipe', 'pipe', 'pipe'],
	})
	const client = createClientOverStreams(proc.stdout, proc.stdin)
	try {
		const init = await client.request('initialize', {
			rootUri: filePathToUri(validFixtureDir),
			capabilities: {},
		})
		assert.equal(init.serverInfo.name, 'htm-tools-lsp')
		client.notify('initialized', {})

		const docPath = path.join(validFixtureDir, 'src/__lsp_proc_test.js')
		const docUri = filePathToUri(docPath)
		const text = `import { html } from 'htm/preact'\nimport { Counter } from './components.js'\nexport const x = html\`<\${Counter}  />\`\n`
		client.notify('textDocument/didOpen', {
			textDocument: { uri: docUri, languageId: 'javascript', version: 1, text },
		})

		const comp = await client.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '<${Counter}  />', 12),
		})
		assert.ok(comp?.items?.some(i => i.label === 'count'))

		await client.request('shutdown', null)
		client.notify('exit', null)
		const exitCode = await new Promise(resolve => proc.once('exit', resolve))
		assert.equal(exitCode, 0)
	} finally {
		client.dispose()
		if (!proc.killed) proc.kill()
	}
})

test('LSP legacy TS 5.x adapter parity (completions + diagnostics)', async t => {
	if (!fs.existsSync(path.join(legacyTs5Dir, 'package.json'))) {
		t.skip('TS 5.x not installed locally')
		return
	}
	const harness = createTestLspHarness({ typescriptPath: legacyTs5Dir })
	try {
		await harness.request('initialize', { rootUri: filePathToUri(validFixtureDir), capabilities: {} })
		harness.notify('initialized', {})

		const docPath = path.join(validFixtureDir, 'src/__lsp_ts5_test.js')
		const docUri = filePathToUri(docPath)
		const text = `import { html } from 'htm/preact'
import { Counter } from './components.js'
export const a = html\`<\${Counter}  />\`
export const b = html\`<\${Counter} label="Hi" count=\${'bad'} onIncrement=\${() => {}} />\`
`
		harness.notify('textDocument/didOpen', {
			textDocument: { uri: docUri, languageId: 'javascript', version: 1, text },
		})

		const pub = await harness.waitForNotification(
			m =>
				m.method === 'textDocument/publishDiagnostics' &&
				m.params.uri === docUri &&
				m.params.diagnostics.some(d => d.code === 'TS2322'),
		)
		assert.ok(pub.params.diagnostics.some(d => d.code === 'TS2322'))

		const comp = await harness.request('textDocument/completion', {
			textDocument: { uri: docUri },
			position: posOf(text, '<${Counter}  />', 12),
		})
		assert.ok(comp?.items?.some(i => i.label === 'count'))
		assert.ok(comp?.items?.some(i => i.label === 'onIncrement'))
	} finally {
		await harness.close()
	}
})
