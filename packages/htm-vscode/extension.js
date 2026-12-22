'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const vscode = require('vscode')

const DOCUMENT_SELECTOR = [
	{ scheme: 'file', language: 'javascript' },
	{ scheme: 'file', language: 'typescript' },
	{ scheme: 'file', language: 'javascriptreact' },
	{ scheme: 'file', language: 'typescriptreact' },
]

const SUPPORTED_LANGUAGES = new Set(['javascript', 'typescript', 'javascriptreact', 'typescriptreact'])

/**
 * Resolve the htm-tools CLI entrypoint (launched with `lsp --stdio`):
 * 1. Bundled copy inside this extension (`./server/bin/htm-tools.js` after `vscode:prepare`)
 * 2. Monorepo sibling (`../../bin/htm-tools.js` during local dev)
 * 3. Workspace `node_modules/htm-tools/bin/htm-tools.js`
 * @param {string} extensionPath
 * @param {string | undefined} workspaceRoot
 */
function resolveServerPath(extensionPath, workspaceRoot) {
	const candidates = [
		path.join(extensionPath, 'server', 'bin', 'htm-tools.js'),
		path.resolve(extensionPath, '..', '..', 'bin', 'htm-tools.js'),
	]
	if (workspaceRoot) {
		candidates.push(path.join(workspaceRoot, 'node_modules', 'htm-tools', 'bin', 'htm-tools.js'))
	}
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) return candidate
	}
	return null
}

/**
 * Minimal zero-dependency JSON-RPC 2.0 LSP client over stdio for VS Code.
 */
class StdioLspClient {
	constructor(serverPath, args, workspaceRoot, diagnosticCollection) {
		this.serverPath = serverPath
		this.args = args
		this.workspaceRoot = workspaceRoot
		this.diagnosticCollection = diagnosticCollection
		this.nextId = 1
		this.pending = new Map()
		this.buffer = Buffer.alloc(0)
		this.proc = null
		this.readyPromise = null
	}

	start() {
		this.proc = spawn(process.execPath, [this.serverPath, 'lsp', '--stdio', ...this.args], {
			cwd: this.workspaceRoot || process.cwd(),
			// Inside VS Code's Electron Extension Host, process.execPath is Electron — run it as Node!
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
			stdio: ['pipe', 'pipe', 'pipe'],
		})

		this.proc.stderr.resume()
		this.proc.stdout.on('data', chunk => {
			this.buffer = Buffer.concat([this.buffer, chunk])
			this._drainBuffer()
		})

		const rejectAllPending = err => {
			for (const [, entry] of this.pending) {
				entry.reject(err)
			}
			this.pending.clear()
		}

		this.proc.on('error', err => rejectAllPending(err))
		this.proc.on('exit', () => rejectAllPending(new Error('htm-tools lsp exited unexpectedly')))

		this.readyPromise = this.request('initialize', {
			processId: process.pid,
			rootUri: this.workspaceRoot ? vscode.Uri.file(this.workspaceRoot).toString() : null,
			capabilities: {
				textDocument: {
					completion: { completionItem: { snippetSupport: false } },
					hover: { contentFormat: ['markdown', 'plaintext'] },
				},
			},
		}).then(() => {
			this.notify('initialized', {})
		})

		return this.readyPromise
	}

	_send(payload) {
		if (!this.proc || this.proc.killed || !this.proc.stdin.writable) return
		const json = JSON.stringify({ jsonrpc: '2.0', ...payload })
		const len = Buffer.byteLength(json, 'utf8')
		this.proc.stdin.write(`Content-Length: ${len}\r\n\r\n${json}`, 'utf8')
	}

	request(method, params) {
		const id = this.nextId++
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject })
			this._send({ id, method, params })
		})
	}

	notify(method, params) {
		this._send({ method, params })
	}

	_drainBuffer() {
		while (true) {
			const headerEnd = this.buffer.indexOf('\r\n\r\n')
			if (headerEnd === -1) return
			const header = this.buffer.slice(0, headerEnd).toString('ascii')
			const match = header.match(/Content-Length:\s*(\d+)/i)
			if (!match) {
				this.buffer = this.buffer.slice(headerEnd + 4)
				continue
			}
			const contentLen = Number(match[1])
			const bodyStart = headerEnd + 4
			if (this.buffer.length < bodyStart + contentLen) return
			const body = this.buffer.slice(bodyStart, bodyStart + contentLen).toString('utf8')
			this.buffer = this.buffer.slice(bodyStart + contentLen)

			let msg
			try {
				msg = JSON.parse(body)
			} catch {
				continue
			}

			if (msg.id !== undefined && this.pending.has(msg.id)) {
				const entry = this.pending.get(msg.id)
				this.pending.delete(msg.id)
				if (msg.error) entry.reject(new Error(msg.error.message || 'LSP error'))
				else entry.resolve(msg.result)
			} else if (msg.method === 'textDocument/publishDiagnostics') {
				this._applyDiagnostics(msg.params)
			}
		}
	}

	_applyDiagnostics(params) {
		if (!params?.uri) return
		const uri = vscode.Uri.parse(params.uri)
		const diags = (params.diagnostics || []).map(d => {
			const range = new vscode.Range(
				new vscode.Position(d.range.start.line, d.range.start.character),
				new vscode.Position(d.range.end.line, d.range.end.character),
			)
			const severity =
				d.severity === 2
					? vscode.DiagnosticSeverity.Warning
					: d.severity === 3
						? vscode.DiagnosticSeverity.Information
						: vscode.DiagnosticSeverity.Error
			const diag = new vscode.Diagnostic(range, d.message, severity)
			diag.source = d.source || 'htm-tools'
			if (d.code !== undefined) diag.code = d.code
			return diag
		})
		this.diagnosticCollection.set(uri, diags)
	}

	async stop() {
		if (!this.proc || this.proc.killed) return
		try {
			await Promise.race([
				this.request('shutdown', null),
				new Promise(resolve => setTimeout(resolve, 1000)),
			])
			this.notify('exit', null)
		} catch {
			// ignore shutdown errors
		} finally {
			if (!this.proc.killed) this.proc.kill()
		}
	}
}

/** @type {StdioLspClient | null} */
let activeClient = null

/**
 * @param {vscode.ExtensionContext} context
 */
async function activate(context) {
	const config = vscode.workspace.getConfiguration('htmTools')
	if (!config.get('enable', true)) return

	const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	const serverPath = resolveServerPath(context.extensionPath, workspaceRoot)
	if (!serverPath) return

	const extraArgs = []
	for (const tag of config.get('tags', ['html'])) {
		if (tag && tag !== 'html') extraArgs.push('--tag', tag)
	}
	for (const rule of config.get('disabledRules', [])) {
		if (rule) extraArgs.push('--disable-rule', rule)
	}

	const diagnosticCollection = vscode.languages.createDiagnosticCollection('htm-tools')
	context.subscriptions.push(diagnosticCollection)

	const client = new StdioLspClient(serverPath, extraArgs, workspaceRoot, diagnosticCollection)
	activeClient = client
	await client.start()

	function isTracked(doc) {
		return doc.uri.scheme === 'file' && SUPPORTED_LANGUAGES.has(doc.languageId)
	}

	function sendDidOpen(doc) {
		if (!isTracked(doc)) return
		client.notify('textDocument/didOpen', {
			textDocument: {
				uri: doc.uri.toString(),
				languageId: doc.languageId,
				version: doc.version,
				text: doc.getText(),
			},
		})
	}

	for (const doc of vscode.workspace.textDocuments) sendDidOpen(doc)

	context.subscriptions.push(
		vscode.workspace.onDidOpenTextDocument(sendDidOpen),
		vscode.workspace.onDidChangeTextDocument(event => {
			if (!isTracked(event.document)) return
			client.notify('textDocument/didChange', {
				textDocument: {
					uri: event.document.uri.toString(),
					version: event.document.version,
				},
				contentChanges: [{ text: event.document.getText() }],
			})
		}),
		vscode.workspace.onDidSaveTextDocument(doc => {
			if (!isTracked(doc)) return
			client.notify('textDocument/didSave', {
				textDocument: { uri: doc.uri.toString() },
				text: doc.getText(),
			})
		}),
		vscode.workspace.onDidCloseTextDocument(doc => {
			if (!isTracked(doc)) return
			client.notify('textDocument/didClose', {
				textDocument: { uri: doc.uri.toString() },
			})
		}),
		vscode.languages.registerCompletionItemProvider(
			DOCUMENT_SELECTOR,
			{
				async provideCompletionItems(document, position) {
					await client.readyPromise
					const res = await client.request('textDocument/completion', {
						textDocument: { uri: document.uri.toString() },
						position: { line: position.line, character: position.character },
					})
					if (!res?.items?.length) return undefined
					return res.items.map(item => {
						const ci = new vscode.CompletionItem(
							item.label,
							item.kind === 7 ? vscode.CompletionItemKind.Class : vscode.CompletionItemKind.Property,
						)
						if (item.detail) ci.detail = item.detail
						if (item.sortText) ci.sortText = item.sortText
						if (item.textEdit) {
							ci.range = new vscode.Range(
								new vscode.Position(item.textEdit.range.start.line, item.textEdit.range.start.character),
								new vscode.Position(item.textEdit.range.end.line, item.textEdit.range.end.character),
							)
							ci.insertText = item.textEdit.newText
						}
						return ci
					})
				},
			},
			'<',
			' ',
			'.',
			'"',
			"'",
		),
		vscode.languages.registerHoverProvider(DOCUMENT_SELECTOR, {
			async provideHover(document, position) {
				await client.readyPromise
				const res = await client.request('textDocument/hover', {
					textDocument: { uri: document.uri.toString() },
					position: { line: position.line, character: position.character },
				})
				if (!res?.contents) return undefined
				const md = new vscode.MarkdownString(
					typeof res.contents === 'string' ? res.contents : res.contents.value,
				)
				const range = res.range
					? new vscode.Range(
							new vscode.Position(res.range.start.line, res.range.start.character),
							new vscode.Position(res.range.end.line, res.range.end.character),
						)
					: undefined
				return new vscode.Hover(md, range)
			},
		}),
	)
}

async function deactivate() {
	if (activeClient) {
		await activeClient.stop()
		activeClient = null
	}
}

module.exports = { activate, deactivate }
