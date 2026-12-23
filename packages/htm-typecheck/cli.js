import fs from 'node:fs'
import path from 'node:path'

const HELP_TEXT = `htm-tools — HTML structural linter, zero-build TypeScript type-checker & LSP for htm + Preact

Usage:
  htm-tools [check] [options] [files...]  Run both HTML/htm linting and TypeScript type-checking (default)
  htm-tools lint [options] [files...]     Run HTML/htm structural linter only (zero TS overhead)
  htm-tools types [options] [files...]    Run TypeScript type-checking only
  htm-tools lsp [options]                 Start the Language Server (LSP over stdio)

Options:
  -p, --project <path>        Path to tsconfig.json or jsconfig.json
  --tag <name>                Additional htm tag identifier (repeatable, default: html)
  --disable-rule <ruleId>     Disable a specific htm/* lint rule (repeatable)
  --format <text|json>        Output format (default: text)
  --stdio                     LSP transport flag (default for \`htm-tools lsp\`)
  -h, --help                  Show this help message
`

const SUBCOMMANDS = new Set(['check', 'lint', 'types', 'lsp'])

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
	/** @type {'check' | 'lint' | 'types' | 'lsp'} */
	let mode = 'check'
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
	if (argv[0] && SUBCOMMANDS.has(argv[0])) {
		mode = /** @type {'check' | 'lint' | 'types' | 'lsp'} */ (argv[0])
		i = 1
	}

	for (; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === '-h' || arg === '--help') {
			help = true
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
			// Accepted for editor LSP launch conventions (`htm-tools lsp --stdio`)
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
		parsed = parseCliArgs(argv)
	} catch (err) {
		stderr.write(`htm-tools: ${err.message}\n`)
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
		let result
		if (parsed.mode === 'lint') {
			// Pure-JS fast path: avoid loading TypeScript/typecheck modules in lint-only mode
			const { collectLintFiles, lintFiles } = await import('../htm-lint/index.js')
			let lintTargets = parsed.targets
			let lintCwd = cwd
			if (parsed.targets.length === 0 && parsed.project) {
				const resolved = path.resolve(cwd, parsed.project)
				if (!fs.existsSync(resolved)) throw new Error(`Project config not found: ${resolved}`)
				lintCwd = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved)
				lintTargets = ['.']
			}
			const files = collectLintFiles(lintTargets, lintCwd)
			const diagnostics = lintFiles(files, {
				tags: parsed.tags.length ? ['html', ...parsed.tags] : undefined,
				disabledRules: parsed.disabledRules,
			}).map(d => ({
				source: /** @type {'lint'} */ ('lint'),
				filePath: d.filePath,
				code: d.ruleId,
				severity: d.severity,
				message: d.message,
				start: d.start,
				end: d.end,
				line: d.line,
				column: d.column,
			}))
			result = {
				ok: diagnostics.every(d => d.severity !== 'error'),
				mode: /** @type {'lint'} */ ('lint'),
				engine: null,
				diagnostics,
			}
		} else {
			const { checkProject } = await import('./index.js')
			result = await checkProject({
				mode: parsed.mode,
				cwd,
				project: parsed.project,
				targets: parsed.targets,
				tags: parsed.tags.length ? ['html', ...parsed.tags] : undefined,
				disabledRules: parsed.disabledRules,
				typescriptPath: io.typescriptPath,
			})
		}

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
				stdout.write(`\nhtm-tools found ${count} issue${count === 1 ? '' : 's'}.\n`)
			}
		}

		return result.ok ? 0 : 1
	} catch (err) {
		stderr.write(`htm-tools: ${err.message}\n`)
		return 2
	}
}
