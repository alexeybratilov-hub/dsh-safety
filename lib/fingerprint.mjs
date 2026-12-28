import fs from 'node:fs'
import path from 'node:path'
import {
  listFilesRecursive,
  readJsonSync,
  sha256FileSync,
  sha256Text,
  writeJsonAtomicSync,
} from './util.mjs'
import { makeMirrorFilter } from './config.mjs'
import { getHead, getStatus, isGitRepo } from './git.mjs'
import { settingsSourceDigest } from './settings.mjs'

export const STATE_SCHEMA_VERSION = 2

export function loadState(cfg) {
  return readJsonSync(cfg.stateFile, { schemaVersion: STATE_SCHEMA_VERSION }) || { schemaVersion: STATE_SCHEMA_VERSION }
}

export function saveState(cfg, state) {
  writeJsonAtomicSync(cfg.stateFile, { ...state, schemaVersion: STATE_SCHEMA_VERSION })
}

async function pluginFingerprint(cfg, plugin) {
  const dir = path.join(cfg.workspaceRoot, plugin.dir)
  if (!fs.existsSync(dir)) return 'missing'
  const pkgPath = path.join(dir, 'package.json')
  const pkgPart = fs.existsSync(pkgPath) ? sha256FileSync(pkgPath) : ''
  if (isGitRepo(dir)) {
    const head = await getHead(dir)
    const status = await getStatus(dir)
    return sha256Text([head, status, pkgPart].join('\n'))
  }
  // Not a git repo yet (for example before the first sync): hash included
  // file paths, sizes and mtimes without reading heavy binaries.
  const filter = makeMirrorFilter(plugin)
  const rows = []
  for (const rel of listFilesRecursive(dir, rel => filter(rel))) {
    try {
      const st = fs.statSync(path.join(dir, ...rel.split('/')))
      rows.push(`${rel}\0${st.size}\0${Math.round(st.mtimeMs)}`)
    } catch {}
  }
  rows.sort()
  return sha256Text([...rows, pkgPart].join('\n'))
}

/**
 * Local change detector over every custom plugin and every setting that
 * matters to DSH. Committing/pushing rewrites plugin HEADs, so callers
 * recompute the fingerprint and store it as the handled baseline afterwards.
 */
export async function computeFingerprint(cfg) {
  const parts = [`settings:${settingsSourceDigest(cfg, { watchOnly: true })}`]
  for (const plugin of cfg.plugins) {
    parts.push(`plugin:${plugin.id}:${await pluginFingerprint(cfg, plugin)}`)
  }
  return sha256Text(parts.join('\n'))
}

export async function getPendingChange(cfg, state = loadState(cfg)) {
  const fingerprint = await computeFingerprint(cfg)
  return {
    fingerprint,
    hasBaseline: typeof state.baselineFingerprint === 'string' && state.baselineFingerprint.length > 0,
    changed: Boolean(state.baselineFingerprint && state.baselineFingerprint !== fingerprint),
  }
}
