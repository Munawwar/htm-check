import { lintSource } from '../htm-lint/index.js'
import { getTemplateCompletions, getTemplateHover } from './analysis.js'
import {
	createLspConnection,
	lspPositionToOffset,
	offsetsToLspRange,
	uriToFilePath,
} from './protocol.js'
import { WorkspaceTsService } from './ts-service.js'

const LINT_RULES_THAT_SUPPRESS_OVERLAPPING_TS = new Set([
	'htm/duplicate-attribute',
	'htm/uninterpolated-component',
	'htm/invalid-element-name',
	'htm/jsx-curly-syntax',
	'htm/string-event-handler',
])

/**
 * Create and start an htm-check LSP server over the given input/output streams.
 *
 * @param {{
 *   input?: import('node:stream').Readable,
 *   output?: import('node:stream').Writable,
 *   debounceMs?: number,
 *   typescriptPath?: string,
 *   tags?: string[],
 *   disabledRules?: string[],
 * }} [options]
 */
export function startLspServer(options = {}) {
	const input = options.input || process.stdin
	const output = options.output || process.stdout
	const debounceMs = options.debounceMs ?? 120

	/** @type {Map<string, { uri: string, filePath: string, text: string, version: number }>} */
	const documents = new Map()
	/** @type {Map<string, ReturnType<typeof setTimeout>>} */
	const pendingTimers = new Map()
	/** @type {WorkspaceTsService | null} */
	let tsService = null
	let workspaceRoot = process.cwd()
	let isShutdown = false
	/** @type {(exitCode: number) => void} */
	let resolveDone = () => {}
	const done = new Promise(resolve => {
		resolveDone = resolve
	})

	const conn = createLspConnection(input, output, handleMessage)
	input.once('end', () => resolveDone(isShutdown ? 0 : 0))
	input.once('close', () => resolveDone(isShutdown ? 0 : 0))

	function toLspDiagnostic(text, d) {
		return {
			range: offsetsToLspRange(text, d.start, d.end),
			severity: d.severity === 'warning' ? 2 : 1,
			code: d.code,
			source: 'htm-check',
			message: d.message,
		}
	}

	function computeLintDiagnostics(doc) {
		return lintSource(doc.text, doc.filePath, {
			tags: options.tags,
			disabledRules: options.disabledRules,
		}).map(d => ({
			code: d.ruleId,
			severity: d.severity,
			message: d.message,
			start: d.start,
			end: d.end,
		}))
	}

	function publishDiagnostics(doc, lintDiags, typeDiags) {
		const suppressing = lintDiags.filter(d => LINT_RULES_THAT_SUPPRESS_OVERLAPPING_TS.has(d.code))
		const filteredType = suppressing.length
			? typeDiags.filter(td => !suppressing.some(ld => td.start <= ld.end && td.end >= ld.start))
			: typeDiags

		const combined = [...lintDiags, ...filteredType]
			.sort((a, b) => a.start - b.start)
			.map(d => toLspDiagnostic(doc.text, d))

		conn.sendNotification('textDocument/publishDiagnostics', {
			uri: doc.uri,
			version: doc.version,
			diagnostics: combined,
		})
	}

	async function runSemanticDiagnostics(uri, expectedVersion) {
		const doc = documents.get(uri)
		if (!doc || doc.version !== expectedVersion) return
		const lintDiags = computeLintDiagnostics(doc)
		let typeDiags = []
		if (tsService) {
			try {
				typeDiags = await tsService.getTemplateDiagnostics(doc.filePath, doc.text)
			} catch {
				typeDiags = []
			}
		}
		// Re-check document version in case the user kept typing while TS ran
		const latest = documents.get(uri)
		if (!latest || latest.version !== expectedVersion) return
		publishDiagnostics(latest, lintDiags, typeDiags)
	}

	function scheduleValidation(uri, immediateSemantic = false) {
		const doc = documents.get(uri)
		if (!doc) return

		// Pass 1: instant pure-JS HTML/htm lint diagnostics
		const lintDiags = computeLintDiagnostics(doc)
		publishDiagnostics(doc, lintDiags, [])

		// Pass 2: virtual-JS TypeScript diagnostics (immediate on open/save, debounced on change)
		const existingTimer = pendingTimers.get(uri)
		if (existingTimer) {
			clearTimeout(existingTimer)
			pendingTimers.delete(uri)
		}

		const version = doc.version
		if (immediateSemantic || debounceMs <= 0) {
			void runSemanticDiagnostics(uri, version)
		} else {
			const timer = setTimeout(() => {
				pendingTimers.delete(uri)
				void runSemanticDiagnostics(uri, version)
			}, debounceMs)
			pendingTimers.set(uri, timer)
		}
	}

	async function handleMessage(msg) {
		const { id, method, params } = msg

		if (method === 'initialize') {
			const rootUri = params?.rootUri || params?.workspaceFolders?.[0]?.uri
			if (rootUri) workspaceRoot = uriToFilePath(rootUri)
			else if (params?.rootPath) workspaceRoot = params.rootPath

			tsService = new WorkspaceTsService({
				workspaceRoot,
				tags: options.tags,
				typescriptPath: options.typescriptPath,
			})

			conn.sendResponse(id, {
				capabilities: {
					textDocumentSync: 1, // Full
					completionProvider: {
						triggerCharacters: ['<', ' ', '.', '"', "'"],
						resolveProvider: false,
					},
					hoverProvider: true,
				},
				serverInfo: {
					name: 'htm-lsp',
					version: '0.1.0',
				},
			})
			return
		}

		if (method === 'initialized') return

		if (method === 'shutdown') {
			isShutdown = true
			for (const timer of pendingTimers.values()) clearTimeout(timer)
			pendingTimers.clear()
			if (tsService) await tsService.dispose()
			conn.sendResponse(id, null)
			return
		}

		if (method === 'exit') {
			conn.dispose()
			resolveDone(isShutdown ? 0 : 1)
			return
		}

		if (method === 'textDocument/didOpen') {
			const td = params?.textDocument
			if (!td?.uri) return
			const filePath = uriToFilePath(td.uri)
			const doc = { uri: td.uri, filePath, text: td.text || '', version: td.version ?? 0 }
			documents.set(td.uri, doc)
			if (tsService) tsService.updateDocument(filePath, doc.text)
			scheduleValidation(td.uri, true)
			return
		}

		if (method === 'textDocument/didChange') {
			const td = params?.textDocument
			if (!td?.uri) return
			const existing = documents.get(td.uri)
			if (!existing) return
			const lastChange = params.contentChanges?.[params.contentChanges.length - 1]
			if (!lastChange || typeof lastChange.text !== 'string') return
			existing.text = lastChange.text
			existing.version = td.version ?? existing.version + 1
			if (tsService) tsService.updateDocument(existing.filePath, existing.text)
			scheduleValidation(td.uri, false)
			return
		}

		if (method === 'textDocument/didSave') {
			const td = params?.textDocument
			if (!td?.uri) return
			const existing = documents.get(td.uri)
			if (!existing) return
			if (typeof params.text === 'string') {
				existing.text = params.text
				existing.version++
				if (tsService) tsService.updateDocument(existing.filePath, existing.text)
			}
			scheduleValidation(td.uri, true)
			return
		}

		if (method === 'textDocument/didClose') {
			const td = params?.textDocument
			if (!td?.uri) return
			const existing = documents.get(td.uri)
			documents.delete(td.uri)
			const timer = pendingTimers.get(td.uri)
			if (timer) {
				clearTimeout(timer)
				pendingTimers.delete(td.uri)
			}
			if (existing && tsService) tsService.closeDocument(existing.filePath)
			conn.sendNotification('textDocument/publishDiagnostics', {
				uri: td.uri,
				diagnostics: [],
			})
			return
		}

		if (method === 'textDocument/completion') {
			const uri = params?.textDocument?.uri
			const position = params?.position
			const doc = uri ? documents.get(uri) : null
			if (!doc || !position) {
				conn.sendResponse(id, null)
				return
			}
			const offset = lspPositionToOffset(doc.text, position)
			const result = await getTemplateCompletions(doc.text, offset, doc.filePath, tsService, {
				tags: options.tags,
			})
			if (!result || !result.items.length) {
				conn.sendResponse(id, null)
				return
			}
			const replaceRange = offsetsToLspRange(doc.text, result.replaceStart, result.replaceEnd)
			conn.sendResponse(id, {
				isIncomplete: false,
				items: result.items.map(item => ({
					label: item.label,
					kind: item.kind,
					detail: item.detail,
					sortText: item.sortText,
					textEdit: {
						range: replaceRange,
						newText: item.insertText,
					},
				})),
			})
			return
		}

		if (method === 'textDocument/hover') {
			const uri = params?.textDocument?.uri
			const position = params?.position
			const doc = uri ? documents.get(uri) : null
			if (!doc || !position) {
				conn.sendResponse(id, null)
				return
			}
			const offset = lspPositionToOffset(doc.text, position)
			const hover = await getTemplateHover(doc.text, offset, doc.filePath, tsService, {
				tags: options.tags,
			})
			if (!hover) {
				conn.sendResponse(id, null)
				return
			}
			conn.sendResponse(id, {
				contents: {
					kind: 'markdown',
					value: hover.markdown,
				},
				range: offsetsToLspRange(doc.text, hover.start, hover.end),
			})
			return
		}

		// Unknown request with an id -> MethodNotFound
		if (id !== undefined) {
			conn.sendError(id, -32601, `Method not found: ${method}`)
		}
	}

	return {
		done,
		dispose: async () => {
			for (const timer of pendingTimers.values()) clearTimeout(timer)
			pendingTimers.clear()
			conn.dispose()
			if (tsService) await tsService.dispose()
			resolveDone(0)
		},
	}
}
