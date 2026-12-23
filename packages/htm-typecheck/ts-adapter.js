import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * Resolve the TypeScript package directory starting from `projectDir` (then falling back to htm-tools).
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
		fileURLToPath(new URL('../../package.json', import.meta.url)),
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
 * Resolve export path from package.json `exports` map.
 * @param {string} pkgDir
 * @param {any} pkg
 * @param {string} subpath
 */
export function resolveExportFile(pkgDir, pkg, subpath) {
	const entry = pkg.exports?.[subpath]
	const rel = typeof entry === 'string' ? entry : entry?.import || entry?.default
	if (!rel) throw new Error(`TypeScript package at ${pkgDir} does not export "${subpath}".`)
	return path.resolve(pkgDir, rel)
}

/**
 * Normalize parsed compiler options for htm-tools (always `noEmit: true`; enable `checkJs`
 * by default for `jsconfig.json` when not explicitly configured).
 * @param {any} options
 * @param {string | null} configPath
 */
export function normalizeConfigOptions(options, configPath) {
	const normalized = { ...options, noEmit: true }
	if (configPath && path.basename(configPath) === 'jsconfig.json' && normalized.checkJs === undefined) {
		normalized.checkJs = true
		normalized.allowJs = true
	}
	return normalized
}

/**
 * Resolve installed `preact` package metadata from `projectDir`, or `null` if unavailable.
 * @param {string} projectDir
 * @returns {{ pkgDir: string, version: string, major: number } | null}
 */
export function resolvePreactPackage(projectDir) {
	try {
		const req = createRequire(path.join(projectDir, 'package.json'))
		const pkgJsonPath = req.resolve('preact/package.json')
		const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
		const version = String(pkg.version || '10.0.0')
		const major = Number.parseInt(version.split('.')[0], 10) || 10
		return { pkgDir: path.dirname(pkgJsonPath), version, major }
	} catch {
		return null
	}
}

/**
 * Check whether `preact` is resolvable from `projectDir`.
 * @param {string} projectDir
 * @returns {boolean}
 */
export function canResolvePreact(projectDir) {
	return resolvePreactPackage(projectDir) !== null
}

/**
 * Run TypeScript diagnostics in a single compiler pass over a layered virtual filesystem:
 * - TypeScript 7.1+ (`typescript/sync` + `typescript/fs`)
 * - TypeScript 5.x / 6.x (classic `CompilerHost` + `createProgram`)
 *
 * `prepareVirtualFiles(fileNames)` is invoked once with the resolved project file list
 * so the caller can lower templates in memory without spawning TypeScript twice.
 *
 * @param {{
 *   projectDir: string,
 *   configPath: string | null,
 *   rootFiles: string[],
 *   helperPath: string,
 *   prepareVirtualFiles: (fileNames: string[]) => Map<string, string>,
 *   typescriptPath?: string,
 * }} params
 * @returns {Promise<{
 *   engine: string,
 *   files: string[],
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
	return resolved.isTs7 ? runTs7Check(resolved, params) : runTsLegacyCheck(resolved, params)
}

function mapCategory(categoryNum) {
	if (categoryNum === 0) return 'warning'
	if (categoryNum === 1) return 'error'
	if (categoryNum === 2) return 'suggestion'
	return 'message'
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
	const engine = `typescript@${resolved.pkg.version} (ts7-sync)`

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
					engine,
					files: [],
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
			compilerOptions = normalizeConfigOptions(parsed.options, params.configPath)
		}

		const sourceFiles = fileNames.filter(f => !f.endsWith('.d.ts'))
		const virtualFiles = params.prepareVirtualFiles(sourceFiles)

		if (!fileNames.includes(params.helperPath)) {
			fileNames.push(params.helperPath)
		}

		const snapshot = api.createSnapshot({
			fileSystem: createFileSystemLayer([...virtualFiles.entries()]),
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

			return { engine, files: sourceFiles, diagnostics }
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
	const engine = `typescript@${resolved.pkg.version} (legacy)`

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
				engine,
				files: [],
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
				engine,
				files: [],
				diagnostics: parsed.errors.map(d => formatLegacyDiagnostic(ts, d, params.configPath)),
			}
		}
		fileNames = [...parsed.fileNames]
		compilerOptions = normalizeConfigOptions(parsed.options, params.configPath)
	}

	const sourceFiles = fileNames.filter(f => !f.endsWith('.d.ts'))
	const virtualFiles = params.prepareVirtualFiles(sourceFiles)

	if (!fileNames.includes(params.helperPath)) {
		fileNames.push(params.helperPath)
	}

	const host = ts.createCompilerHost(compilerOptions)
	const origFileExists = host.fileExists.bind(host)
	const origReadFile = host.readFile.bind(host)
	const origGetSourceFile = host.getSourceFile.bind(host)

	host.fileExists = fileName => virtualFiles.has(fileName) || origFileExists(fileName)
	host.readFile = fileName => (virtualFiles.has(fileName) ? virtualFiles.get(fileName) : origReadFile(fileName))
	host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
		if (virtualFiles.has(fileName)) {
			return ts.createSourceFile(fileName, virtualFiles.get(fileName), languageVersionOrOptions, true)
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

	return { engine, files: sourceFiles, diagnostics }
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
