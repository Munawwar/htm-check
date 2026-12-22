import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const vscodeDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(vscodeDir, '..', '..')
const serverOutDir = path.join(vscodeDir, 'server')

const mode = process.argv[2] || 'prepare'

if (mode === 'prepare') {
	fs.rmSync(serverOutDir, { recursive: true, force: true })
	fs.mkdirSync(path.join(serverOutDir, 'bin'), { recursive: true })
	fs.mkdirSync(path.join(serverOutDir, 'packages'), { recursive: true })

	// Copy minimal package.json with type: module so bundled ESM server runs standalone
	fs.writeFileSync(
		path.join(serverOutDir, 'package.json'),
		JSON.stringify({ name: 'htm-lsp-bundle', private: true, type: 'module' }, null, 2) + '\n',
	)
	fs.copyFileSync(path.join(repoRoot, 'bin', 'htm-check.js'), path.join(serverOutDir, 'bin', 'htm-check.js'))

	for (const pkg of ['htm-parser', 'htm-lint', 'htm-typecheck', 'htm-lsp']) {
		fs.cpSync(path.join(repoRoot, 'packages', pkg), path.join(serverOutDir, 'packages', pkg), {
			recursive: true,
		})
	}
	console.log(`Prepared bundled htm-lsp server at ${serverOutDir}`)
} else if (mode === 'clean') {
	fs.rmSync(serverOutDir, { recursive: true, force: true })
} else {
	console.error(`Unknown mode "${mode}". Usage: node scripts/package.js [prepare|clean]`)
	process.exit(1)
}
