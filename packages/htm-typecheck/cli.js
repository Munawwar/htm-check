import path from 'node:path'
import { checkProject } from './index.js'

const HELP_TEXT = `htm-check — HTML structural linter & zero-build TypeScript type-checker for htm + Preact

Usage:
  htm-check [options] [files...]            Run both HTML/htm linting and TypeScript type-checking
  htm-check lint [options] [files...]       Run HTML/htm structural linter only (zero TS overhead)
  htm-check typecheck [options] [files...]  Run TypeScript type-checking only
  htm-check lsp [options]                   Start the htm-check Language Server (LSP over stdio)

Options:
  -p, --project <path>        Path to tsconfig.json or jsconfig.json
  --lint-only                 Run HTML/htm linting only
  --typecheck-only            Run TypeScript type-checking only
  --tag <name>                Additional htm tag identifier (repeatable, default: html)
  --disable-rule <ruleId>     Disable a specific htm/* lint rule (repeatable)
  --format <text|json>        Output format (default: text)
  --stdio                     LSP transport flag (default for \`htm-check lsp\`)
  -h, --help                  Show this help message
`

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 * @param {'all' | 'lint' | 'typecheck'} defaultMode
 */
export function parseCliArgs(argv, defaultMode = 'all') {
	/** @type {'all' | 'lint' | 'typecheck' | 'lsp'} */
	let mode = defaultMode
	/** @type {string | null} */
	let project = null
	/** @type {'text' | 'json'} */
	let format = 'text'
	/** @type {string[]} */
	const targets = []
	/** @type {string[]} */
	const tags = []
	/** @type {string[]} */
	const disabledRules = []
	let help = false

	let i = 0
	if (defaultMode === 'all' && argv[0] && !argv[0].startsWith('-')) {
		if (argv[0] === 'lint') {
			mode = 'lint'
			i = 1
		} else if (argv[0] === 'typecheck' || argv[0] === 'type-check') {
			mode = 'typecheck'
			i = 1
		} else if (argv[0] === 'check') {
			mode = 'all'
			i = 1
		} else if (argv[0] === 'lsp') {
			mode = 'lsp'
			i = 1
		}
	}

	for (; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === '-h' || arg === '--help') {
			help = true
		} else if (arg === '--lint-only') {
			mode = 'lint'
		} else if (arg === '--typecheck-only' || arg === '--type-check-only') {
			mode = 'typecheck'
		} else if (arg === '-p' || arg === '--project') {
			project = argv[++i] || null
			if (!project) throw new Error(`Missing path after ${arg}`)
		} else if (arg.startsWith('--project=')) {
			project = arg.slice('--project='.length)
		} else if (arg === '--format') {
			const val = argv[++i]
			if (val !== 'text' && val !== 'json') throw new Error(`Invalid --format value: ${val} (expected text or json)`)
			format = val
		} else if (arg.startsWith('--format=')) {
			const val = arg.slice('--format='.length)
			if (val !== 'text' && val !== 'json') throw new Error(`Invalid --format value: ${val} (expected text or json)`)
			format = val
		} else if (arg === '--tag') {
			const val = argv[++i]
			if (!val) throw new Error('Missing tag name after --tag')
			tags.push(val)
		} else if (arg === '--disable-rule') {
			const val = argv[++i]
			if (!val) throw new Error('Missing rule ID after --disable-rule')
			disabledRules.push(val)
		} else if (arg === '--stdio') {
			// Accepted for editor LSP launch conventions (e.g. `htm-check lsp --stdio`)
		} else if (arg.startsWith('-')) {
			throw new Error(`Unknown option: ${arg}`)
		} else {
			targets.push(arg)
		}
	}

	return { mode, project, format, targets, tags, disabledRules, help }
}

/**
 * Execute the CLI and return exit code (0 = clean, 1 = diagnostics found, 2 = fatal/usage error).
 * @param {string[]} argv
 * @param {{
 *   defaultMode?: 'all' | 'lint' | 'typecheck',
 *   cwd?: string,
 *   stdout?: { write(chunk: string): void },
 *   stderr?: { write(chunk: string): void },
 *   typescriptPath?: string,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv, io = {}) {
	const stdout = io.stdout || process.stdout
	const stderr = io.stderr || process.stderr
	const cwd = path.resolve(io.cwd || process.cwd())

	let parsed
	try {
		parsed = parseCliArgs(argv, io.defaultMode || 'all')
	} catch (err) {
		stderr.write(`htm-check: ${err.message}\n`)
		return 2
	}

	if (parsed.help) {
		stdout.write(HELP_TEXT)
		return 0
	}

	if (parsed.mode === 'lsp') {
		const { startLspServer } = await import('../htm-lsp/index.js')
		const server = startLspServer({
			tags: parsed.tags.length ? ['html', ...parsed.tags] : undefined,
			disabledRules: parsed.disabledRules.length ? parsed.disabledRules : undefined,
			typescriptPath: io.typescriptPath,
		})
		return await server.done
	}

	try {
		const result = await checkProject({
			mode: parsed.mode,
			cwd,
			project: parsed.project,
			targets: parsed.targets,
			tags: parsed.tags.length ? ['html', ...parsed.tags] : undefined,
			disabledRules: parsed.disabledRules,
			typescriptPath: io.typescriptPath,
		})

		if (parsed.format === 'json') {
			const payload = {
				ok: result.ok,
				mode: result.mode,
				engine: result.engine,
				errorCount: result.diagnostics.filter(d => d.severity === 'error').length,
				diagnostics: result.diagnostics.map(d => ({
					...d,
					file: d.filePath ? path.relative(cwd, d.filePath) : null,
				})),
			}
			stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
		} else {
			for (const d of result.diagnostics) {
				const relFile = d.filePath ? path.relative(cwd, d.filePath) : '<project>'
				stdout.write(`${relFile}:${d.line}:${d.column} - ${d.severity} ${d.code}: ${d.message}\n`)
			}
			const count = result.diagnostics.length
			if (count > 0) {
				stdout.write(`\nhtm-check found ${count} issue${count === 1 ? '' : 's'}.\n`)
			}
		}

		return result.ok ? 0 : 1
	} catch (err) {
		stderr.write(`htm-check: ${err.message}\n`)
		return 2
	}
}
