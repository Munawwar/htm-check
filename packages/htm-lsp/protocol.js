import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * Zero-dependency JSON-RPC 2.0 LSP stdio framing transport.
 * Works over process.stdin/stdout or any Node Readable/Writable streams (for tests).
 */

/**
 * Convert an LSP file:// URI to a filesystem path (or return as-is if not file://).
 * @param {string} uri
 * @returns {string}
 */
export function uriToFilePath(uri) {
	if (typeof uri === 'string' && uri.startsWith('file://')) {
		return fileURLToPath(uri)
	}
	return uri
}

/**
 * Convert a filesystem path to an LSP file:// URI.
 * @param {string} filePath
 * @returns {string}
 */
export function filePathToUri(filePath) {
	return pathToFileURL(filePath).href
}

/**
 * Convert a 0-based UTF-16 character offset to LSP `{ line, character }` (both 0-based).
 * @param {string} text
 * @param {number} offset
 * @returns {{ line: number, character: number }}
 */
export function offsetToLspPosition(text, offset) {
	const clamped = Math.max(0, Math.min(offset, text.length))
	let line = 0
	let lastLineStart = 0
	for (let i = 0; i < clamped; i++) {
		if (text.charCodeAt(i) === 10) {
			line++
			lastLineStart = i + 1
		}
	}
	return { line, character: clamped - lastLineStart }
}

/**
 * Convert an LSP `{ line, character }` (0-based) to a 0-based UTF-16 character offset.
 * @param {string} text
 * @param {{ line: number, character: number }} pos
 * @returns {number}
 */
export function lspPositionToOffset(text, pos) {
	const targetLine = Math.max(0, pos.line)
	const targetChar = Math.max(0, pos.character)
	let line = 0
	let i = 0
	while (i < text.length && line < targetLine) {
		if (text.charCodeAt(i) === 10) line++
		i++
	}
	let lineEnd = i
	while (lineEnd < text.length && text.charCodeAt(lineEnd) !== 10 && text.charCodeAt(lineEnd) !== 13) {
		lineEnd++
	}
	return Math.min(i + targetChar, lineEnd)
}

/**
 * Convert [start, end] offsets to an LSP Range.
 * @param {string} text
 * @param {number} start
 * @param {number} end
 */
export function offsetsToLspRange(text, start, end) {
	const safeStart = Math.max(0, Math.min(start, text.length))
	const safeEnd = Math.max(safeStart, Math.min(end, text.length))
	return {
		start: offsetToLspPosition(text, safeStart),
		end: offsetToLspPosition(text, safeEnd),
	}
}

/**
 * Create a JSON-RPC 2.0 LSP message connection over input/output streams.
 * @param {import('node:stream').Readable} input
 * @param {import('node:stream').Writable} output
 * @param {(message: any) => void | Promise<void>} onMessage
 */
export function createLspConnection(input, output, onMessage) {
	let buffer = Buffer.alloc(0)
	let closed = false

	function send(message) {
		if (closed || output.destroyed) return
		const json = JSON.stringify({ jsonrpc: '2.0', ...message })
		const byteLen = Buffer.byteLength(json, 'utf8')
		output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`, 'utf8')
	}

	function sendResponse(id, result) {
		send({ id, result })
	}

	function sendError(id, code, message) {
		send({ id, error: { code, message } })
	}

	function sendNotification(method, params) {
		send({ method, params })
	}

	const pendingQueue = []
	let processing = false

	async function drainQueue() {
		if (processing) return
		processing = true
		try {
			while (pendingQueue.length > 0) {
				const msg = pendingQueue.shift()
				try {
					await onMessage(msg)
				} catch (err) {
					if (msg && msg.id !== undefined) {
						sendError(msg.id, -32603, err?.message || String(err))
					}
				}
			}
		} finally {
			processing = false
		}
	}

	function parseBuffer() {
		while (true) {
			const headerEnd = buffer.indexOf('\r\n\r\n')
			if (headerEnd === -1) return
			const headerText = buffer.slice(0, headerEnd).toString('ascii')
			const match = headerText.match(/Content-Length:\s*(\d+)/i)
			if (!match) {
				buffer = buffer.slice(headerEnd + 4)
				continue
			}
			const contentLength = Number(match[1])
			const bodyStart = headerEnd + 4
			if (buffer.length < bodyStart + contentLength) return
			const bodyText = buffer.slice(bodyStart, bodyStart + contentLength).toString('utf8')
			buffer = buffer.slice(bodyStart + contentLength)
			try {
				const parsed = JSON.parse(bodyText)
				pendingQueue.push(parsed)
				void drainQueue()
			} catch {
				// Ignore malformed JSON frame
			}
		}
	}

	const onData = chunk => {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
		buffer = Buffer.concat([buffer, buf])
		parseBuffer()
	}

	input.on('data', onData)

	return {
		send,
		sendResponse,
		sendError,
		sendNotification,
		dispose() {
			closed = true
			input.off('data', onData)
		},
	}
}
