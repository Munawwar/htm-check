#!/usr/bin/env node
import { startLspServer } from '../packages/htm-lsp/index.js'

const argv = process.argv.slice(2)
const tags = []
const disabledRules = []

for (let i = 0; i < argv.length; i++) {
	const arg = argv[i]
	if (arg === '--tag' && argv[i + 1]) tags.push(argv[++i])
	else if (arg === '--disable-rule' && argv[i + 1]) disabledRules.push(argv[++i])
}

const server = startLspServer({
	tags: tags.length ? ['html', ...tags] : undefined,
	disabledRules: disabledRules.length ? disabledRules : undefined,
})
const exitCode = await server.done
process.exit(exitCode)
