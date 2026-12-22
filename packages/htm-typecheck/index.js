import fs from 'node:fs'
import path from 'node:path'
import { offsetToLineColumn } from '../htm-parser/index.js'
import { collectLintFiles, lintFiles } from '../htm-lint/index.js'
import { lowerSource, mapGeneratedSpan, PREACT_HELPER_DTS } from './lower.js'
import { canResolvePreact, resolveTypeScriptPackage, runTypeScriptCheck } from './ts-adapter.js'

export { lowerSource, mapGeneratedSpan, PREACT_HELPER_DTS } from './lower.js'
export { resolveTypeScriptPackage } from './ts-adapter.js'

/**
 * @typedef {{
 *   source: 'lint' | 'typecheck',
 *   filePath: string | null,
 *   code: string,
 *   severity: 'error' | 'warning' | 'suggestion' | 'message',
 *   message: string,
 *   start: number,
 *   end: number,
 *   line: number,
 *   column: number,
 * }} CheckDiagnostic
 */

/**
 * Discover tsconfig.json / jsconfig.json from options or cwd.
 * @param {string} cwd
 * @param {string | null | undefined} explicitProject
 * @returns {{ configPath: string | null, projectDir: string }}
 */
export function resolveProjectConfig(cwd, explicitProject) {
	if (explicitProject) {
		const resolved = path.resolve(cwd, explicitProject)
		if (!fs.existsSync(resolved)) {
			throw new Error(`Project config not found: ${resolved}`)
		}
		if (fs.statSync(resolved).isDirectory()) {
			const tsCfg = path.join(resolved, 'tsconfig.json')
			const jsCfg = path.join(resolved, 'jsconfig.json')
			if (fs.existsSync(tsCfg)) return { configPath: tsCfg, projectDir: resolved }
			if (fs.existsSync(jsCfg)) return { configPath: jsCfg, projectDir: resolved }
			throw new Error(`No tsconfig.json or jsconfig.json found in ${resolved}`)
		}
		return { configPath: resolved, projectDir: path.dirname(resolved) }
	}

	const defaultTs = path.join(cwd, 'tsconfig.json')
	if (fs.existsSync(defaultTs)) return { configPath: defaultTs, projectDir: cwd }
	const defaultJs = path.join(cwd, 'jsconfig.json')
	if (fs.existsSync(defaultJs)) return { configPath: defaultJs, projectDir: cwd }
	return { configPath: null, projectDir: cwd }
}

/**
 * Discover candidate project source files from tsconfig/jsconfig or explicit targets
 * so we know which files to pre-lower into the virtual filesystem.
 * @param {{
 *   projectDir: string,
 *   configPath: string | null,
 *   targets: string[],
 *   typescriptPath?: string,
 * }} params
 * @returns {Promise<string[]>}
 */
async function discoverProjectFiles(params) {
	if (params.targets.length > 0) {
		return collectLintFiles(params.targets, params.projectDir)
	}
	if (!params.configPath) {
		return collectLintFiles(['.'], params.projectDir)
	}

	// Ask the resolved TS package to parse config file names accurately (respecting include/exclude/extends)
	const resolved = resolveTypeScriptPackage(params.projectDir, params.typescriptPath)
	if (resolved.isTs7) {
		const entry = resolved.pkg.exports['./sync']
		const rel = typeof entry === 'string' ? entry : entry.import || entry.default
		const { pathToFileURL } = await import('node:url')
		const { API } = await import(pathToFileURL(path.resolve(resolved.pkgDir, rel)).href)
		const api = new API({ cwd: params.projectDir })
		try {
			const parsed = api.parseConfigFile(params.configPath)
			return (parsed.fileNames || []).filter(f => !f.endsWith('.d.ts'))
		} finally {
			api.close()
		}
	}

	const { createRequire } = await import('node:module')
	const req = createRequire(path.join(resolved.pkgDir, 'package.json'))
	const ts = req(path.join(resolved.pkgDir, resolved.pkg.main || 'lib/typescript.js'))
	const readResult = ts.readConfigFile(params.configPath, ts.sys.readFile)
	if (readResult.error) return collectLintFiles(['.'], params.projectDir)
	const parsed = ts.parseJsonConfigFileContent(
		readResult.config,
		ts.sys,
		path.dirname(params.configPath),
		undefined,
		params.configPath,
	)
	return (parsed.fileNames || []).filter(f => !f.endsWith('.d.ts'))
}

/**
 * Run Virtual Typed-JS type-checking over a project.
 *
 * @param {{
 *   cwd?: string,
 *   project?: string | null,
 *   targets?: string[],
 *   tags?: string[],
 *   strictTags?: boolean,
 *   typescriptPath?: string,
 * }} [options]
 * @returns {Promise<{ engine: string, filesChecked: number, diagnostics: CheckDiagnostic[] }>}
 */
export async function typecheckProject(options = {}) {
	const cwd = path.resolve(options.cwd || process.cwd())
	const { configPath, projectDir } = resolveProjectConfig(cwd, options.project)
	const targets = options.targets || []

	if (!canResolvePreact(projectDir)) {
		throw new Error(
			`Cannot resolve "preact" types from ${projectDir}. Install "preact" so htm-check can validate Preact JSX elements and components.`,
		)
	}

	const candidateFiles = await discoverProjectFiles({
		projectDir,
		configPath,
		targets,
		typescriptPath: options.typescriptPath,
	})

	/** @type {Map<string, string>} */
	const virtualFiles = new Map()
	/** @type {Map<string, { source: string, lowered: ReturnType<typeof lowerSource> }>} */
	const loweredByFile = new Map()

	const helperPath = path.join(projectDir, '__htm_check_helpers.d.ts')
	virtualFiles.set(helperPath, PREACT_HELPER_DTS)

	for (const filePath of candidateFiles) {
		if (!fs.existsSync(filePath)) continue
		const source = fs.readFileSync(filePath, 'utf8')
		const lowered = lowerSource(source, { tags: options.tags, strictTags: options.strictTags })
		if (lowered.changed) {
			virtualFiles.set(filePath, lowered.code)
			loweredByFile.set(filePath, { source, lowered })
		}
	}

	const tsResult = await runTypeScriptCheck({
		projectDir,
		configPath: targets.length > 0 ? null : configPath,
		rootFiles: candidateFiles,
		virtualFiles,
		helperPath,
		typescriptPath: options.typescriptPath,
	})

	/** @type {CheckDiagnostic[]} */
	const diagnostics = tsResult.diagnostics.map(d => {
		const filePath = d.fileName || null
		let start = d.start
		let end = d.end
		let line = 1
		let column = 1

		if (filePath) {
			const entry = loweredByFile.get(filePath)
			if (entry) {
				const mapped = mapGeneratedSpan(entry.lowered.segments, d.start, d.end)
				start = mapped.start
				end = mapped.end
				const lc = offsetToLineColumn(entry.source, start)
				line = lc.line
				column = lc.column
			} else if (fs.existsSync(filePath)) {
				const raw = fs.readFileSync(filePath, 'utf8')
				const lc = offsetToLineColumn(raw, start)
				line = lc.line
				column = lc.column
			}
		}

		// Clean internal helper names if TS ever echoes them in messages
		const cleanMessage = d.message
			.replace(/__HtmDataAttrs/g, 'HtmDataAttributes')
			.replace(/__HtmElProps<[^>]+>/g, 'IntrinsicElementProps')
			.replace(/__HtmCompProps<[^>]+>/g, 'ComponentProps')

		return {
			source: 'typecheck',
			filePath,
			code: `TS${d.code}`,
			severity: d.category,
			message: cleanMessage,
			start,
			end,
			line,
			column,
		}
	})

	diagnostics.sort(compareDiagnostics)

	return {
		engine: tsResult.engine,
		filesChecked: candidateFiles.length,
		files: candidateFiles,
		diagnostics,
	}
}

/**
 * Run unified check: lint + typecheck (or either mode independently).
 *
 * @param {{
 *   mode?: 'all' | 'lint' | 'typecheck',
 *   cwd?: string,
 *   project?: string | null,
 *   targets?: string[],
 *   tags?: string[],
 *   strictTags?: boolean,
 *   disabledRules?: string[],
 *   typescriptPath?: string,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   mode: 'all' | 'lint' | 'typecheck',
 *   engine: string | null,
 *   diagnostics: CheckDiagnostic[],
 * }>}
 */
export async function checkProject(options = {}) {
	const mode = options.mode || 'all'
	const cwd = path.resolve(options.cwd || process.cwd())
	const targets = options.targets || []

	/** @type {CheckDiagnostic[]} */
	let lintDiagnostics = []
	/** @type {CheckDiagnostic[]} */
	let typeDiagnostics = []
	let engine = null

	if (mode === 'lint') {
		let lintTargets = targets
		let lintCwd = cwd
		if (targets.length === 0 && options.project) {
			const { projectDir } = resolveProjectConfig(cwd, options.project)
			lintCwd = projectDir
			lintTargets = ['.']
		}
		const files = collectLintFiles(lintTargets, lintCwd)
		lintDiagnostics = lintFiles(files, {
			tags: options.tags,
			strictTags: options.strictTags,
			disabledRules: options.disabledRules,
		}).map(d => ({
			source: 'lint',
			filePath: d.filePath,
			code: d.ruleId,
			severity: d.severity,
			message: d.message,
			start: d.start,
			end: d.end,
			line: d.line,
			column: d.column,
		}))
	}

	if (mode === 'typecheck' || mode === 'all') {
		const typeResult = await typecheckProject({
			cwd,
			project: options.project,
			targets,
			tags: options.tags,
			strictTags: options.strictTags,
			typescriptPath: options.typescriptPath,
		})
		engine = typeResult.engine
		typeDiagnostics = typeResult.diagnostics

		if (mode === 'all') {
			lintDiagnostics = lintFiles(typeResult.files, {
				tags: options.tags,
				strictTags: options.strictTags,
				disabledRules: options.disabledRules,
			}).map(d => ({
				source: 'lint',
				filePath: d.filePath,
				code: d.ruleId,
				severity: d.severity,
				message: d.message,
				start: d.start,
				end: d.end,
				line: d.line,
				column: d.column,
			}))
		}
	}

	// Deduplicate noisy TS secondary errors that overlap a more specific htm/* lint error on the same span
	const filteredTypeDiagnostics =
		mode === 'all' ? deduplicateOverlappingTypeErrors(lintDiagnostics, typeDiagnostics) : typeDiagnostics

	const diagnostics = [...lintDiagnostics, ...filteredTypeDiagnostics].sort(compareDiagnostics)

	return {
		ok: diagnostics.every(d => d.severity !== 'error'),
		mode,
		engine,
		diagnostics,
	}
}

const LINT_RULES_THAT_SUPPRESS_OVERLAPPING_TS = new Set([
	'htm/duplicate-attribute',
	'htm/uninterpolated-component',
	'htm/invalid-element-name',
	'htm/jsx-curly-syntax',
	'htm/string-event-handler',
])

function deduplicateOverlappingTypeErrors(lintDiagnostics, typeDiagnostics) {
	const suppressing = lintDiagnostics.filter(d => LINT_RULES_THAT_SUPPRESS_OVERLAPPING_TS.has(d.code))
	if (!suppressing.length) return typeDiagnostics

	return typeDiagnostics.filter(td => {
		if (!td.filePath) return true
		return !suppressing.some(
			ld =>
				ld.filePath === td.filePath &&
				td.start <= ld.end &&
				td.end >= ld.start,
		)
	})
}

function compareDiagnostics(a, b) {
	const fileCmp = (a.filePath || '').localeCompare(b.filePath || '')
	if (fileCmp !== 0) return fileCmp
	if (a.start !== b.start) return a.start - b.start
	if (a.source !== b.source) return a.source === 'lint' ? -1 : 1
	return a.code.localeCompare(b.code)
}
