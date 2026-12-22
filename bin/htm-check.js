#!/usr/bin/env node
import { runCli } from '../packages/htm-typecheck/cli.js'

const exitCode = await runCli(process.argv.slice(2), { defaultMode: 'all' })
process.exit(exitCode)
