import fs from 'node:fs'
import path from 'node:path'
import { offsetToLineColumn } from '../htm-parser/index.js'
import { collectLintFiles, lintFiles, lintSource } from '../htm-lint/index.js'
import {
	buildPreactHelperDts,
	cleanTsDiagnosticMessage,
	deduplicateOverlappingTypeErrors,
	lowerSource,
	mapGeneratedSpan,
} from './lower.js'
import { resolvePreactPackage, runTypeScriptCheck } from './ts-adapter.js'

export {
	buildPreactHelperDts,
	cleanTsDiagnosticMessage,
	deduplicateOverlappingTypeErrors,
	lowerSource,
	mapGeneratedSpan,
} from './lower.js'
export { resolvePreactPackage, resolveTypeScriptPackage } from './ts-adapter.js'

/**
 * @typedef {{
 *   source: 'lint' | 'types',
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
 * Run Virtual Typed-JS type-checking over a project in a single TypeScript pass.
 *
 * @param {{
 *   cwd?: string,
 *   project?: string | null,
 *   targets?: string[],
 *   tags?: string[],
 *   strictTags?: boolean,
 *   typescriptPath?: string,
 * }} [options]
 * @returns {Promise<{ engine: string, filesChecked: number, files: string[], diagnostics: CheckDiagnostic[] }>}
 */
export async function typecheckProject(options = {}) {
	const cwd = path.resolve(options.cwd || process.cwd())
	const { configPath, projectDir } = resolveProjectConfig(cwd, options.project)
	const targets = options.targets || []

	const preactInfo = resolvePreactPackage(projectDir)
	if (!preactInfo) {
		throw new Error(
			`Cannot resolve "preact" types from ${projectDir}. Install "preact" so htm-tools can validate Preact JSX elements and components.`,
		)
	}

	const effectiveConfigPath = targets.length > 0 ? null : configPath
	const explicitRootFiles =
		targets.length > 0
			? collectLintFiles(targets, projectDir)
			: effectiveConfigPath
				? []
				: collectLintFiles(['.'], projectDir)

	const helperPath = path.join(projectDir, '__htm_tools_helpers.d.ts')
	const helperDts = buildPreactHelperDts(projectDir, preactInfo)
	/** @type {Map<string, { source: string, lowered: ReturnType<typeof lowerSource> }>} */
	const loweredByFile = new Map()
	/** @type {Map<string, string>} */
	const rawFileCache = new Map()

	const tsResult = await runTypeScriptCheck({
		projectDir,
		configPath: effectiveConfigPath,
		rootFiles: explicitRootFiles,
		helperPath,
		typescriptPath: options.typescriptPath,
		prepareVirtualFiles(fileNames) {
			/** @type {Map<string, string>} */
			const virtualFiles = new Map([[helperPath, helperDts]])
			for (const filePath of fileNames) {
				if (!fs.existsSync(filePath)) continue
				const source = fs.readFileSync(filePath, 'utf8')
				rawFileCache.set(filePath, source)
				const lowered = lowerSource(source, { tags: options.tags, strictTags: options.strictTags })
				if (lowered.changed) {
					virtualFiles.set(filePath, lowered.code)
					loweredByFile.set(filePath, { source, lowered })
				}
			}
			return virtualFiles
		},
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
				let raw = rawFileCache.get(filePath)
				if (raw === undefined) {
					raw = fs.readFileSync(filePath, 'utf8')
					rawFileCache.set(filePath, raw)
				}
				const lc = offsetToLineColumn(raw, start)
				line = lc.line
				column = lc.column
			}
		}

		return {
			source: 'types',
			filePath,
			code: `TS${d.code}`,
			severity: d.category,
			message: cleanTsDiagnosticMessage(d.message),
			start,
			end,
			line,
			column,
		}
	})

	diagnostics.sort(compareDiagnostics)

	return {
		engine: tsResult.engine,
		filesChecked: tsResult.files.length,
		files: tsResult.files,
		diagnostics,
		_loweredByFile: loweredByFile,
	}
}

/**
 * Map LintDiagnostic entries to unified CheckDiagnostic objects.
 * @param {import('../htm-lint/index.js').LintDiagnostic[]} diags
 * @returns {CheckDiagnostic[]}
 */
function mapLintDiagnostics(diags) {
	return diags.map(d => ({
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

/**
 * Lint a list of files and map results to unified CheckDiagnostic objects.
 * @param {string[]} files
 * @param {{ tags?: string[], strictTags?: boolean, disabledRules?: string[] }} options
 * @returns {CheckDiagnostic[]}
 */
function toCheckLintDiagnostics(files, options) {
	return mapLintDiagnostics(
		lintFiles(files, {
			tags: options.tags,
			strictTags: options.strictTags,
			disabledRules: options.disabledRules,
		}),
	)
}

/**
 * Run unified check: lint + typecheck (or either mode independently).
 *
 * @param {{
 *   mode?: 'check' | 'lint' | 'types',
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
 *   mode: 'check' | 'lint' | 'types',
 *   engine: string | null,
 *   diagnostics: CheckDiagnostic[],
 * }>}
 */
export async function checkProject(options = {}) {
	const mode = options.mode || 'check'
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
		lintDiagnostics = toCheckLintDiagnostics(files, options)
	}

	if (mode === 'types' || mode === 'check') {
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

		if (mode === 'check') {
			/** @type {import('../htm-lint/index.js').LintDiagnostic[]} */
			const rawLint = []
			for (const [filePath, entry] of typeResult._loweredByFile.entries()) {
				rawLint.push(
					...lintSource(entry.source, filePath, {
						tags: options.tags,
						strictTags: options.strictTags,
						disabledRules: options.disabledRules,
						parsedTemplates: entry.lowered.parsedTemplates,
					}),
				)
			}
			lintDiagnostics = mapLintDiagnostics(rawLint)
		}
	}

	const filteredTypeDiagnostics =
		mode === 'check' ? deduplicateOverlappingTypeErrors(lintDiagnostics, typeDiagnostics) : typeDiagnostics

	const diagnostics = [...lintDiagnostics, ...filteredTypeDiagnostics].sort(compareDiagnostics)

	return {
		ok: diagnostics.every(d => d.severity !== 'error'),
		mode,
		engine,
		diagnostics,
	}
}

function compareDiagnostics(a, b) {
	const fileCmp = (a.filePath || '').localeCompare(b.filePath || '')
	if (fileCmp !== 0) return fileCmp
	if (a.start !== b.start) return a.start - b.start
	if (a.source !== b.source) return a.source === 'lint' ? -1 : 1
	return a.code.localeCompare(b.code)
}
