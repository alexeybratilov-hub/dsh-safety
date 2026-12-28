#!/usr/bin/env node
import process from 'node:process'
import { loadConfig } from '../lib/config.mjs'
import {
  formatActionReport,
  getStatusReport,
  runSafetyAction,
} from '../lib/engine.mjs'

function usage() {
  return [
    'Usage: node bin/dsh-safety.mjs <command>',
    '',
    'Commands:',
    '  status [--no-remote]         Show pending changes, last snapshot and the РезервDSH GitHub state',
    '  backup [--full|--local|--github] [--reason "text"]',
    '                               Run a local snapshot, GitHub sync to the single РезервDSH repo, or both (default: full)',
    '  help                         Show this help',
    '',
  ].join('\n')
}

function parseArgs(argv) {
  const args = { command: argv[0] || 'help', flags: new Set(), reason: '' }
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--no-remote') args.flags.add('no-remote')
    else if (arg === '--full') args.flags.add('full')
    else if (arg === '--local') args.flags.add('local')
    else if (arg === '--github') args.flags.add('github')
    else if (arg === '--reason') {
      args.reason = argv[++i] || ''
    } else if (arg.startsWith('--reason=')) args.reason = arg.slice('--reason='.length)
    else if (arg === '--help' || arg === '-h') args.command = 'help'
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const cfg = loadConfig({})

if (args.command === 'help') {
  process.stdout.write(usage())
  process.exit(0)
}

if (args.command === 'status') {
  const report = await getStatusReport(cfg, { checkRemote: !args.flags.has('no-remote') })
  process.stdout.write(`${report.message}\n`)
  process.exit(report.ok ? 0 : 1)
}

if (args.command === 'backup') {
  let mode = 'full'
  if (args.flags.has('local')) mode = 'local'
  else if (args.flags.has('github')) mode = 'github'
  else if (args.flags.has('full')) mode = 'full'
  const report = await runSafetyAction(mode, cfg, {
    reason: args.reason || 'DSH-Safety: ручной запуск из CLI',
    onProgress: event => {
      if (event.phase === 'backup') process.stderr.write('DSH-Safety: локальный снимок…\n')
      else if (event.phase === 'github') process.stderr.write('DSH-Safety: синхронизация с GitHub (единый резерв РезервDSH)…\n')
      else if (event.phase === 'plugin') process.stderr.write(`DSH-Safety: плагин ${event.id}…\n`)
      else if (event.phase === 'settings') process.stderr.write('DSH-Safety: раздел настроек в едином резерве…\n')
    },
  })
  process.stdout.write(`${formatActionReport(report)}\n`)
  process.exit(report.ok ? 0 : 1)
}

process.stderr.write(`Unknown command: ${args.command}\n\n${usage()}`)
process.exit(2)
