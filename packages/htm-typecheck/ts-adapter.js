import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

/**
 * Resolve the TypeScript package directory starting from `projectDir` (then falling back to htm-check).
 * @param {string} projectDir
 * @param {string} [explicitTsDir]
 * @returns {{ pkgDir: string, pkg: any, isTs7: boolean }}
 */
export function resolveTypeScriptPackage(projectDir, explicitTsDir) {
	if (explicitTsDir) {
		const pkgJsonPath = path.join(path.resolve(explicitTsDir), 'package.json')
		const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
		const isTs7 = Boolean(pkg.exports?.['./sync'] && pkg.exports?.['./fs'])
		return { pkgDir: path.dirname(pkgJsonPath), pkg, isTs7 }
	}

	const candidates = [
		path.join(projectDir, 'package.json'),
		new URL('../../package.json', import.meta.url).pathname,
	]

	for (const anchor of candidates) {
		try {
			const req = createRequire(anchor)
			const pkgJsonPath = req.resolve('typescript/package.json')
			const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
			const isTs7 = Boolean(pkg.exports?.['./sync'] && pkg.exports?.['./fs'])
			return { pkgDir: path.dirname(pkgJsonPath), pkg, isTs7 }
		} catch {
			// try next candidate
		}
	}

	throw new Error(
		'Could not resolve "typescript". Install TypeScript (>=5.5 or 7.1+) in your project to run type-checking.',
	)
}

/**
 * Check whether `preact` is resolvable from `projectDir` (or fallback).
 * @param {string} projectDir
 * @returns {boolean}
 */
export function canResolvePreact(projectDir) {
	try {
		const req = createRequire(path.join(projectDir, 'package.json'))
		req.resolve('preact/package.json')
		return true
	} catch {
		return false
	}
}

/**
 * Run TypeScript diagnostics over a layered virtual filesystem using either:
 * - TypeScript 7.1+ (`typescript/sync` + `typescript/fs`)
 * - TypeScript 5.x / 6.x (classic `CompilerHost` + `createProgram`)
 *
 * @param {{
 *   projectDir: string,
 *   configPath: string | null,
 *   rootFiles: string[],
 *   virtualFiles: Map<string, string>,
 *   helperPath: string,
 *   typescriptPath?: string,
 * }} params
 * @returns {Promise<{
 *   engine: string,
 *   diagnostics: {
 *     fileName: string | null,
 *     start: number,
 *     end: number,
 *     code: number,
 *     category: 'error' | 'warning' | 'suggestion' | 'message',
 *     message: string,
 *   }[],
 * }>}
 */
export async function runTypeScriptCheck(params) {
	const resolved = resolveTypeScriptPackage(params.projectDir, params.typescriptPath)
	if (resolved.isTs7) {
		return runTs7Check(resolved, params)
	}
	return runTsLegacyCheck(resolved, params)
}

function mapCategory(categoryNum) {
	if (categoryNum === 0) return 'warning'
	if (categoryNum === 1) return 'error'
	if (categoryNum === 2) return 'suggestion'
	return 'message'
}

/**
 * Resolve export path from package.json `exports` map.
 * @param {string} pkgDir
 * @param {any} pkg
 * @param {string} subpath
 */
function resolveExportFile(pkgDir, pkg, subpath) {
	const entry = pkg.exports?.[subpath]
	const rel = typeof entry === 'string' ? entry : entry?.import || entry?.default
	if (!rel) throw new Error(`TypeScript package at ${pkgDir} does not export "${subpath}".`)
	return path.resolve(pkgDir, rel)
}

/**
 * TypeScript 7.1+ backend using `typescript/sync` + `typescript/fs` (`createFileSystemLayer`).
 */
async function runTs7Check(resolved, params) {
	const syncFile = resolveExportFile(resolved.pkgDir, resolved.pkg, './sync')
	const fsFile = resolveExportFile(resolved.pkgDir, resolved.pkg, './fs')
	const tsSync = await import(pathToFileURL(syncFile).href)
	const tsFs = await import(pathToFileURL(fsFile).href)

	const { API, flattenDiagnosticMessage, ModuleKind, ModuleResolutionKind, ScriptTarget } = tsSync
	const { createFileSystemLayer } = tsFs

	const api = new API({ cwd: params.projectDir })
	try {
		let fileNames = [...params.rootFiles]
		let compilerOptions = {
			allowJs: true,
			checkJs: true,
			noEmit: true,
			skipLibCheck: true,
			module: ModuleKind.ESNext,
			moduleResolution: ModuleResolutionKind.Bundler,
			target: ScriptTarget.ES2022,
		}

		if (params.configPath) {
			const parsed = api.parseConfigFile(params.configPath)
			if (parsed.errors && parsed.errors.length > 0) {
				return {
					engine: `typescript@${resolved.pkg.version} (ts7-sync)`,
					diagnostics: parsed.errors.map(d => ({
						fileName: d.fileName || params.configPath,
						start: d.pos ?? 0,
						end: d.end ?? (d.pos ?? 0),
						code: d.code,
						category: mapCategory(d.category),
						message: flattenDiagnosticMessage(d, '\n'),
					})),
				}
			}
			fileNames = [...parsed.fileNames]
			compilerOptions = {
				...parsed.options,
				noEmit: true,
			}
			// For jsconfig.json without explicit checkJs, enable checkJs so JS files are checked
			if (path.basename(params.configPath) === 'jsconfig.json' && compilerOptions.checkJs === undefined) {
				compilerOptions.checkJs = true
				compilerOptions.allowJs = true
			}
		}

		if (!fileNames.includes(params.helperPath)) {
			fileNames.push(params.helperPath)
		}

		/** @type {[string, string][]} */
		const layerEntries = []
		for (const [filePath, content] of params.virtualFiles.entries()) {
			layerEntries.push([filePath, content])
		}

		const snapshot = api.createSnapshot({
			fileSystem: createFileSystemLayer(layerEntries),
			createPrograms: [
				{
					rootFiles: fileNames,
					compilerOptions,
				},
			],
		})

		try {
			const program = snapshot.operation.createdPrograms[0]
			const rawDiagnostics = [
				...program.getSyntacticDiagnostics(),
				...program.getSemanticDiagnostics(),
				...program.getGlobalDiagnostics(),
			]

			const diagnostics = rawDiagnostics
				.filter(d => d.fileName !== params.helperPath)
				.map(d => ({
					fileName: d.fileName || null,
					start: d.pos ?? 0,
					end: d.end ?? (d.pos ?? 0),
					code: d.code,
					category: mapCategory(d.category),
					message: flattenDiagnosticMessage(d, '\n'),
				}))

			return {
				engine: `typescript@${resolved.pkg.version} (ts7-sync)`,
				diagnostics,
			}
		} finally {
			snapshot.dispose()
		}
	} finally {
		api.close()
	}
}

/**
 * TypeScript 5.x / 6.x backend using classic `CompilerHost` + `createProgram`.
 */
async function runTsLegacyCheck(resolved, params) {
	const req = createRequire(path.join(resolved.pkgDir, 'package.json'))
	const ts = req(path.join(resolved.pkgDir, resolved.pkg.main || 'lib/typescript.js'))

	let fileNames = [...params.rootFiles]
	let compilerOptions = {
		allowJs: true,
		checkJs: true,
		noEmit: true,
		skipLibCheck: true,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		target: ts.ScriptTarget.ES2022,
	}

	if (params.configPath) {
		const readResult = ts.readConfigFile(params.configPath, ts.sys.readFile)
		if (readResult.error) {
			return {
				engine: `typescript@${resolved.pkg.version} (legacy)`,
				diagnostics: [formatLegacyDiagnostic(ts, readResult.error, params.configPath)],
			}
		}
		const parsed = ts.parseJsonConfigFileContent(
			readResult.config,
			ts.sys,
			path.dirname(params.configPath),
			undefined,
			params.configPath,
		)
		if (parsed.errors && parsed.errors.length > 0) {
			return {
				engine: `typescript@${resolved.pkg.version} (legacy)`,
				diagnostics: parsed.errors.map(d => formatLegacyDiagnostic(ts, d, params.configPath)),
			}
		}
		fileNames = [...parsed.fileNames]
		compilerOptions = {
			...parsed.options,
			noEmit: true,
		}
		if (path.basename(params.configPath) === 'jsconfig.json' && compilerOptions.checkJs === undefined) {
			compilerOptions.checkJs = true
			compilerOptions.allowJs = true
		}
	}

	if (!fileNames.includes(params.helperPath)) {
		fileNames.push(params.helperPath)
	}

	const host = ts.createCompilerHost(compilerOptions)
	const origFileExists = host.fileExists.bind(host)
	const origReadFile = host.readFile.bind(host)
	const origGetSourceFile = host.getSourceFile.bind(host)

	host.fileExists = fileName => params.virtualFiles.has(fileName) || origFileExists(fileName)
	host.readFile = fileName =>
		params.virtualFiles.has(fileName) ? params.virtualFiles.get(fileName) : origReadFile(fileName)
	host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
		if (params.virtualFiles.has(fileName)) {
			return ts.createSourceFile(fileName, params.virtualFiles.get(fileName), languageVersionOrOptions, true)
		}
		return origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile)
	}

	const program = ts.createProgram({
		rootNames: fileNames,
		options: compilerOptions,
		host,
	})

	const rawDiagnostics = [
		...program.getSyntacticDiagnostics(),
		...program.getSemanticDiagnostics(),
		...program.getGlobalDiagnostics(),
	]

	const diagnostics = rawDiagnostics
		.filter(d => d.file?.fileName !== params.helperPath)
		.map(d => formatLegacyDiagnostic(ts, d, null))

	return {
		engine: `typescript@${resolved.pkg.version} (legacy)`,
		diagnostics,
	}
}

function formatLegacyDiagnostic(ts, d, fallbackFile) {
	const start = typeof d.start === 'number' ? d.start : 0
	const length = typeof d.length === 'number' ? d.length : 0
	return {
		fileName: d.file?.fileName || fallbackFile,
		start,
		end: start + length,
		code: d.code,
		category: mapCategory(d.category),
		message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
	}
}
