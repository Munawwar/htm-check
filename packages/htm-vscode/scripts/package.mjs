#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const vscodeDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(vscodeDir, '..', '..')
const serverOutDir = path.join(vscodeDir, 'server')
const vsixPath = path.join(vscodeDir, 'htm-vscode.vsix')
const fixtureDir = path.join(repoRoot, 'test', 'fixtures', 'valid-preact')
const codeCandidates =
	process.platform === 'win32'
		? ['code.cmd', 'code-insiders.cmd', 'codium.cmd', 'cursor.cmd']
		: ['code', 'code-insiders', 'codium', 'cursor']

const mode = process.argv[2]
if (!mode || !['prepare', 'package', 'install', 'dev', 'clean'].includes(mode)) {
	console.error('Usage: node packages/htm-vscode/scripts/package.mjs <prepare|package|install|dev|clean>')
	process.exit(1)
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd || repoRoot,
		stdio: 'inherit',
		shell: false,
	})
	if (result.status !== 0) process.exit(result.status || 1)
}

function prepareServerBundle() {
	fs.rmSync(serverOutDir, { recursive: true, force: true })
	fs.mkdirSync(path.join(serverOutDir, 'bin'), { recursive: true })
	fs.mkdirSync(path.join(serverOutDir, 'packages'), { recursive: true })

	fs.writeFileSync(
		path.join(serverOutDir, 'package.json'),
		`${JSON.stringify({ name: 'htm-lsp-bundle', private: true, type: 'module' }, null, 2)}\n`,
	)
	fs.copyFileSync(path.join(repoRoot, 'bin', 'htm-check.js'), path.join(serverOutDir, 'bin', 'htm-check.js'))

	for (const pkg of ['htm-parser', 'htm-lint', 'htm-typecheck', 'htm-lsp']) {
		fs.cpSync(path.join(repoRoot, 'packages', pkg), path.join(serverOutDir, 'packages', pkg), {
			recursive: true,
			filter: src => !src.includes(`${path.sep}node_modules${path.sep}`),
		})
	}
}

if (mode === 'clean') {
	fs.rmSync(serverOutDir, { recursive: true, force: true })
	process.exit(0)
}

if (mode === 'prepare' || mode === 'package' || mode === 'install') {
	prepareServerBundle()
	if (mode === 'prepare') {
		console.log(`Prepared bundled htm-check LSP server at ${serverOutDir}`)
	}
}

if (mode === 'package' || mode === 'install') {
	if (fs.existsSync(vsixPath)) fs.rmSync(vsixPath)
	try {
		run(
			process.platform === 'win32' ? 'npx.cmd' : 'npx',
			['--yes', '@vscode/vsce', 'package', '--no-dependencies', '--out', vsixPath],
			{ cwd: vscodeDir },
		)
	} finally {
		fs.rmSync(serverOutDir, { recursive: true, force: true })
	}
}

if (mode === 'install' || mode === 'dev') {
	const code = codeCandidates.find(candidate => {
		const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore', shell: false })
		return probe.status === 0
	})
	if (!code) {
		console.error(`Could not find a VS Code CLI binary. Expected one of: ${codeCandidates.join(', ')}`)
		process.exit(1)
	}
	if (mode === 'install') run(code, ['--install-extension', vsixPath, '--force'])
	else run(code, ['--new-window', `--extensionDevelopmentPath=${vscodeDir}`, fixtureDir])
}
