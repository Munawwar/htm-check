import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { lowerSource, mapGeneratedSpan, PREACT_HELPER_DTS } from '../htm-typecheck/lower.js'
import { canResolvePreact, resolveTypeScriptPackage } from '../htm-typecheck/ts-adapter.js'

/**
 * Find the nearest directory containing tsconfig.json or jsconfig.json,
 * or fall back to workspaceRoot / file's directory.
 * @param {string} filePath
 * @param {string} workspaceRoot
 * @returns {{ configPath: string | null, projectDir: string }}
 */
function findNearestProject(filePath, workspaceRoot) {
	let dir = path.dirname(path.resolve(filePath))
	const rootLimit = path.resolve(workspaceRoot || path.parse(dir).root)

	while (true) {
		const tsCfg = path.join(dir, 'tsconfig.json')
		if (fs.existsSync(tsCfg)) return { configPath: tsCfg, projectDir: dir }
		const jsCfg = path.join(dir, 'jsconfig.json')
		if (fs.existsSync(jsCfg)) return { configPath: jsCfg, projectDir: dir }
		if (dir === rootLimit || dir === path.dirname(dir)) break
		dir = path.dirname(dir)
	}

	const fallbackDir = workspaceRoot && fs.existsSync(workspaceRoot) ? path.resolve(workspaceRoot) : path.dirname(path.resolve(filePath))
	return { configPath: null, projectDir: fallbackDir }
}

/**
 * Resolve subpath export file from TypeScript package.json.
 */
function resolveExportFile(pkgDir, pkg, subpath) {
	const entry = pkg.exports?.[subpath]
	const rel = typeof entry === 'string' ? entry : entry?.import || entry?.default
	if (!rel) throw new Error(`TypeScript package at ${pkgDir} does not export "${subpath}".`)
	return path.resolve(pkgDir, rel)
}

/**
 * Stateful per-project TypeScript Language Service wrapper for htm-lsp.
 * Supports:
 * - TypeScript 7.1+ via `typescript/async` + `typescript/fs` (`createFileSystemLayer` + incremental snapshots)
 * - TypeScript 5.x/6.x via `ts.createLanguageService`
 */
class ProjectTsSession {
	/**
	 * @param {{
	 *   projectDir: string,
	 *   configPath: string | null,
	 *   resolvedTs: { pkgDir: string, pkg: any, isTs7: boolean },
	 *   tags?: string[],
	 * }} opts
	 */
	constructor(opts) {
		this.projectDir = opts.projectDir
		this.configPath = opts.configPath
		this.resolvedTs = opts.resolvedTs
		this.tags = opts.tags
		this.helperPath = path.join(this.projectDir, '__htm_check_helpers.d.ts')

		/** @type {Map<string, { source: string, lowered: ReturnType<typeof lowerSource>, version: number }>} */
		this.openDocs = new Map()
		/** @type {Map<string, string>} */
		this.diskLoweredCache = new Map()

		// TS 7.1 state
		this.ts7Mod = null
		this.ts7Fs = null
		this.api = null
		this.snapshot = null
		this.baseRootFiles = []
		this.compilerOptions = null

		// TS 5/6 state
		this.tsLegacy = null
		this.legacyLs = null
		this.legacyHost = null
		this.legacyVersions = new Map()
		this.probeOverlay = null

		this.initialized = false
		this.initPromise = null
		this.opChain = Promise.resolve()
	}

	/** Serialize async mutations on the project session so snapshots never race. */
	enqueue(fn) {
		const next = this.opChain.then(fn, fn)
		this.opChain = next.then(
			() => {},
			() => {},
		)
		return next
	}

	async ensureInitialized() {
		if (this.initialized) return
		if (!this.initPromise) {
			this.initPromise = this.resolvedTs.isTs7 ? this._initTs7() : this._initLegacy()
		}
		await this.initPromise
		this.initialized = true
	}

	async _initTs7() {
		const asyncFile = resolveExportFile(this.resolvedTs.pkgDir, this.resolvedTs.pkg, './async')
		const fsFile = resolveExportFile(this.resolvedTs.pkgDir, this.resolvedTs.pkg, './fs')
		this.ts7Mod = await import(pathToFileURL(asyncFile).href)
		this.ts7Fs = await import(pathToFileURL(fsFile).href)

		const { API, ModuleKind, ModuleResolutionKind, ScriptTarget } = this.ts7Mod
		this.api = new API({ cwd: this.projectDir })

		this.compilerOptions = {
			allowJs: true,
			checkJs: true,
			noEmit: true,
			skipLibCheck: true,
			module: ModuleKind.ESNext,
			moduleResolution: ModuleResolutionKind.Bundler,
			target: ScriptTarget.ES2022,
		}

		if (this.configPath) {
			const parsed = await this.api.parseConfigFile(this.configPath)
			if (!parsed.errors?.length) {
				this.baseRootFiles = [...parsed.fileNames]
				this.compilerOptions = { ...parsed.options, noEmit: true }
				if (path.basename(this.configPath) === 'jsconfig.json' && this.compilerOptions.checkJs === undefined) {
					this.compilerOptions.checkJs = true
					this.compilerOptions.allowJs = true
				}
			}
		}

		// Pre-lower other project files on disk so cross-file component types stay accurate
		for (const filePath of this.baseRootFiles) {
			if (filePath.endsWith('.d.ts') || !fs.existsSync(filePath)) continue
			const raw = fs.readFileSync(filePath, 'utf8')
			const lowered = lowerSource(raw, { tags: this.tags })
			if (lowered.changed) this.diskLoweredCache.set(filePath, lowered.code)
		}
	}

	async _initLegacy() {
		const req = createRequire(path.join(this.resolvedTs.pkgDir, 'package.json'))
		const ts = req(path.join(this.resolvedTs.pkgDir, this.resolvedTs.pkg.main || 'lib/typescript.js'))
		this.tsLegacy = ts

		this.compilerOptions = {
			allowJs: true,
			checkJs: true,
			noEmit: true,
			skipLibCheck: true,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			target: ts.ScriptTarget.ES2022,
		}

		if (this.configPath) {
			const readRes = ts.readConfigFile(this.configPath, ts.sys.readFile)
			if (!readRes.error) {
				const parsed = ts.parseJsonConfigFileContent(
					readRes.config,
					ts.sys,
					path.dirname(this.configPath),
					undefined,
					this.configPath,
				)
				if (!parsed.errors?.length) {
					this.baseRootFiles = [...parsed.fileNames]
					this.compilerOptions = { ...parsed.options, noEmit: true }
					if (path.basename(this.configPath) === 'jsconfig.json' && this.compilerOptions.checkJs === undefined) {
						this.compilerOptions.checkJs = true
						this.compilerOptions.allowJs = true
					}
				}
			}
		}

		for (const filePath of this.baseRootFiles) {
			if (filePath.endsWith('.d.ts') || !fs.existsSync(filePath)) continue
			const raw = fs.readFileSync(filePath, 'utf8')
			const lowered = lowerSource(raw, { tags: this.tags })
			if (lowered.changed) this.diskLoweredCache.set(filePath, lowered.code)
		}

		const self = this
		this.legacyHost = {
			getCompilationSettings: () => self.compilerOptions,
			getCurrentDirectory: () => self.projectDir,
			getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
			getScriptFileNames: () => self._getRootFiles(),
			getScriptVersion: fileName => {
				if (self.probeOverlay && self.probeOverlay.filePath === fileName) {
					return `probe-${self.probeOverlay.version}`
				}
				const open = self.openDocs.get(fileName)
				if (open) return String(open.version)
				return String(self.legacyVersions.get(fileName) || 0)
			},
			getScriptSnapshot: fileName => {
				const text = self._readVirtualOrDisk(fileName)
				return text !== undefined ? ts.ScriptSnapshot.fromString(text) : undefined
			},
			fileExists: fileName => self._fileExists(fileName),
			readFile: fileName => self._readVirtualOrDisk(fileName),
			readDirectory: ts.sys.readDirectory,
			directoryExists: ts.sys.directoryExists,
			getDirectories: ts.sys.getDirectories,
		}
		this.legacyLs = ts.createLanguageService(this.legacyHost)
	}

	_getRootFiles(extraFile) {
		const set = new Set(this.baseRootFiles)
		set.add(this.helperPath)
		for (const fp of this.openDocs.keys()) set.add(fp)
		if (extraFile) set.add(extraFile)
		return [...set]
	}

	_fileExists(fileName) {
		if (fileName === this.helperPath) return true
		if (this.probeOverlay && this.probeOverlay.filePath === fileName) return true
		if (this.openDocs.has(fileName)) return true
		if (this.diskLoweredCache.has(fileName)) return true
		return fs.existsSync(fileName)
	}

	_readVirtualOrDisk(fileName) {
		if (fileName === this.helperPath) return PREACT_HELPER_DTS
		if (this.probeOverlay && this.probeOverlay.filePath === fileName) return this.probeOverlay.code
		const open = this.openDocs.get(fileName)
		if (open) return open.lowered.code
		if (this.diskLoweredCache.has(fileName)) return this.diskLoweredCache.get(fileName)
		return fs.existsSync(fileName) ? fs.readFileSync(fileName, 'utf8') : undefined
	}

	_buildLayerEntries(probeOverride = null) {
		/** @type {[string, string][]} */
		const entries = [[this.helperPath, PREACT_HELPER_DTS]]
		const added = new Set([this.helperPath])

		if (probeOverride) {
			entries.push([probeOverride.filePath, probeOverride.code])
			added.add(probeOverride.filePath)
		}

		for (const [fp, doc] of this.openDocs.entries()) {
			if (added.has(fp)) continue
			entries.push([fp, doc.lowered.code])
			added.add(fp)
		}

		for (const [fp, code] of this.diskLoweredCache.entries()) {
			if (added.has(fp)) continue
			entries.push([fp, code])
			added.add(fp)
		}

		return entries
	}

	/**
	 * Update open document contents in memory.
	 * @param {string} filePath
	 * @param {string} source
	 */
	updateDocument(filePath, source) {
		const prev = this.openDocs.get(filePath)
		const lowered = lowerSource(source, { tags: this.tags })
		this.openDocs.set(filePath, {
			source,
			lowered,
			version: (prev?.version || 0) + 1,
		})
	}

	/**
	 * Close document (revert to disk copy if present).
	 * @param {string} filePath
	 */
	closeDocument(filePath) {
		this.openDocs.delete(filePath)
		if (fs.existsSync(filePath)) {
			const raw = fs.readFileSync(filePath, 'utf8')
			const lowered = lowerSource(raw, { tags: this.tags })
			if (lowered.changed) this.diskLoweredCache.set(filePath, lowered.code)
			else this.diskLoweredCache.delete(filePath)
		} else {
			this.diskLoweredCache.delete(filePath)
		}
		this.legacyVersions.set(filePath, (this.legacyVersions.get(filePath) || 0) + 1)
	}

	/**
	 * Get template-scoped TypeScript diagnostics for a file, mapped back to original source offsets.
	 * Only returns errors whose mapped start falls inside an htm template range so we never
	 * duplicate errors outside templates that the editor's primary TS server already reports.
	 *
	 * @param {string} filePath
	 * @param {string} source
	 */
	getTemplateDiagnostics(filePath, source) {
		return this.enqueue(async () => {
			await this.ensureInitialized()
			this.updateDocument(filePath, source)
			const doc = this.openDocs.get(filePath)
			if (!doc || !doc.lowered.changed) return []

			let rawDiags = []
			if (this.resolvedTs.isTs7) {
				const { createFileSystemLayer } = this.ts7Fs
				const { flattenDiagnosticMessage } = this.ts7Mod
				const nextSnapshot = await this.api.createSnapshot({
					fileSystem: createFileSystemLayer(this._buildLayerEntries()),
					createPrograms: [
						{
							rootFiles: this._getRootFiles(filePath),
							compilerOptions: this.compilerOptions,
						},
					],
				})
				const oldSnapshot = this.snapshot
				this.snapshot = nextSnapshot
				if (oldSnapshot) await oldSnapshot.dispose()

				const program = nextSnapshot.operation.createdPrograms[0]
				const [syntactic, semantic] = await Promise.all([
					program.getSyntacticDiagnostics(filePath),
					program.getSemanticDiagnostics(filePath),
				])
				rawDiags = [...syntactic, ...semantic].map(d => ({
					start: d.pos ?? 0,
					end: d.end ?? (d.pos ?? 0),
					code: `TS${d.code}`,
					severity: d.category === 0 ? 'warning' : 'error',
					message: flattenDiagnosticMessage(d, '\n'),
				}))
			} else {
				const ts = this.tsLegacy
				const diags = [
					...this.legacyLs.getSyntacticDiagnostics(filePath),
					...this.legacyLs.getSemanticDiagnostics(filePath),
				]
				rawDiags = diags.map(d => {
					const s = typeof d.start === 'number' ? d.start : 0
					const len = typeof d.length === 'number' ? d.length : 0
					return {
						start: s,
						end: s + len,
						code: `TS${d.code}`,
						severity: d.category === 0 ? 'warning' : 'error',
						message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
					}
				})
			}

			const ranges = doc.lowered.templateRanges
			const mapped = []
			for (const d of rawDiags) {
				const pos = mapGeneratedSpan(doc.lowered.segments, d.start, d.end)
				const insideTemplate = ranges.some(r => pos.start >= r.start && pos.start <= r.end)
				if (!insideTemplate) continue
				mapped.push({
					code: d.code,
					severity: d.severity,
					message: d.message
						.replace(/__HtmDataAttrs/g, 'HtmDataAttributes')
						.replace(/__HtmElProps<[^>]+>/g, 'IntrinsicElementProps')
						.replace(/__HtmCompProps<[^>]+>/g, 'ComponentProps'),
					start: pos.start,
					end: pos.end,
				})
			}
			return mapped
		})
	}

	/**
	 * Query TypeScript completions at `virtualPos` inside a temporary lowered probe string.
	 * @param {string} filePath
	 * @param {string} probeCode
	 * @param {number} virtualPos
	 * @returns {Promise<{ name: string, optional: boolean }[] | null>}
	 */
	getCompletionsAtVirtualPosition(filePath, probeCode, virtualPos) {
		return this.enqueue(async () => {
			await this.ensureInitialized()

			if (this.resolvedTs.isTs7) {
				const { createFileSystemLayer } = this.ts7Fs
				const probeSnap = await this.api.createSnapshot({
					fileSystem: createFileSystemLayer(this._buildLayerEntries({ filePath, code: probeCode })),
					createPrograms: [
						{
							rootFiles: this._getRootFiles(filePath),
							compilerOptions: this.compilerOptions,
						},
					],
				})
				try {
					const project = probeSnap.operation.createdPrograms[0].getProject()
					const info = await project.languageService.getCompletionsAtPosition(filePath, virtualPos)
					if (!info?.entries?.length) return []
					return info.entries.map(e => ({
						name: e.name.replace(/\?$/, ''),
						optional: e.name.endsWith('?'),
					}))
				} finally {
					await probeSnap.dispose()
				}
			} else {
				const prevVer = this.probeOverlay?.version || 0
				this.probeOverlay = { filePath, code: probeCode, version: prevVer + 1 }
				try {
					const info = this.legacyLs.getCompletionsAtPosition(filePath, virtualPos, {})
					if (!info?.entries?.length) return []
					return info.entries.map(e => ({
						name: e.name.replace(/\?$/, ''),
						optional: Boolean(e.kindModifiers?.includes('optional') || e.name.endsWith('?')),
					}))
				} finally {
					this.probeOverlay = null
				}
			}
		})
	}

	/**
	 * Query TypeScript symbol/type info at `virtualPos` in the lowered file for hover tooltips.
	 * @param {string} filePath
	 * @param {string} source
	 * @param {number} virtualPos
	 * @returns {Promise<{ name: string, typeText: string } | null>}
	 */
	getHoverAtVirtualPosition(filePath, source, virtualPos) {
		return this.enqueue(async () => {
			await this.ensureInitialized()
			this.updateDocument(filePath, source)

			if (this.resolvedTs.isTs7) {
				if (!this.snapshot) {
					const { createFileSystemLayer } = this.ts7Fs
					this.snapshot = await this.api.createSnapshot({
						fileSystem: createFileSystemLayer(this._buildLayerEntries()),
						createPrograms: [
							{
								rootFiles: this._getRootFiles(filePath),
								compilerOptions: this.compilerOptions,
							},
						],
					})
				}
				const project = this.snapshot.operation.createdPrograms[0].getProject()
				const sym = await project.checker.getSymbolAtPosition(filePath, virtualPos)
				if (!sym) return null
				const type = await project.checker.getTypeOfSymbol(sym)
				if (!type) return null
				const typeText = await project.checker.typeToString(type)
				return { name: sym.name, typeText }
			} else {
				const quickInfo = this.legacyLs.getQuickInfoAtPosition(filePath, virtualPos)
				if (!quickInfo?.displayParts?.length) return null
				const display = this.tsLegacy.displayPartsToString(quickInfo.displayParts)
				return { name: '', typeText: display }
			}
		})
	}

	async dispose() {
		await this.enqueue(async () => {
			if (this.snapshot) {
				await this.snapshot.dispose()
				this.snapshot = null
			}
			if (this.api) {
				await this.api.close()
				this.api = null
			}
			if (this.legacyLs) {
				this.legacyLs.dispose()
				this.legacyLs = null
			}
		})
	}
}

/**
 * Multi-project Workspace TypeScript Service manager for htm-lsp.
 */
export class WorkspaceTsService {
	/**
	 * @param {{ workspaceRoot?: string, tags?: string[], typescriptPath?: string }} [options]
	 */
	constructor(options = {}) {
		this.workspaceRoot = options.workspaceRoot ? path.resolve(options.workspaceRoot) : process.cwd()
		this.tags = options.tags
		this.typescriptPath = options.typescriptPath
		/** @type {Map<string, ProjectTsSession | null>} */
		this.sessions = new Map()
	}

	/**
	 * Return (or lazily create) the TS session for `filePath`, or `null` if TS/Preact isn't available.
	 * @param {string} filePath
	 * @returns {ProjectTsSession | null}
	 */
	getSession(filePath) {
		const { configPath, projectDir } = findNearestProject(filePath, this.workspaceRoot)
		const key = configPath || projectDir
		if (this.sessions.has(key)) return this.sessions.get(key)

		if (!canResolvePreact(projectDir)) {
			this.sessions.set(key, null)
			return null
		}

		let resolvedTs
		try {
			resolvedTs = resolveTypeScriptPackage(projectDir, this.typescriptPath)
		} catch {
			this.sessions.set(key, null)
			return null
		}

		const session = new ProjectTsSession({
			projectDir,
			configPath,
			resolvedTs,
			tags: this.tags,
		})
		this.sessions.set(key, session)
		return session
	}

	updateDocument(filePath, source) {
		const session = this.getSession(filePath)
		if (session) session.updateDocument(filePath, source)
	}

	closeDocument(filePath) {
		const session = this.getSession(filePath)
		if (session) session.closeDocument(filePath)
	}

	async getTemplateDiagnostics(filePath, source) {
		const session = this.getSession(filePath)
		if (!session) return []
		return session.getTemplateDiagnostics(filePath, source)
	}

	async getCompletionsAtVirtualPosition(filePath, probeCode, virtualPos) {
		const session = this.getSession(filePath)
		if (!session) return null
		return session.getCompletionsAtVirtualPosition(filePath, probeCode, virtualPos)
	}

	async getHoverAtVirtualPosition(filePath, source, virtualPos) {
		const session = this.getSession(filePath)
		if (!session) return null
		return session.getHoverAtVirtualPosition(filePath, source, virtualPos)
	}

	async dispose() {
		const jobs = []
		for (const session of this.sessions.values()) {
			if (session) jobs.push(session.dispose())
		}
		this.sessions.clear()
		await Promise.all(jobs)
	}
}
