import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { run, ensureDirSync } from './util.mjs'

const GIT_ENV = {
  GCM_INTERACTIVE: 'Never',
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  LC_ALL: 'C',
}

export async function git(args, options = {}) {
  const result = await run('git', args, {
    cwd: options.cwd,
    env: { ...GIT_ENV, ...(options.env || {}) },
    input: options.input,
    timeoutMs: options.timeoutMs ?? 180000,
    signal: options.signal,
    maxOutputBytes: options.maxOutputBytes ?? 4 * 1024 * 1024,
  })
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-6).join(' | ')
    throw new Error(`git ${args.slice(0, 2).join(' ')} завершился с кодом ${result.code}${result.timedOut ? ' (таймаут)' : ''}${detail ? `: ${detail}` : ''}`)
  }
  return result.stdout.trim()
}

export async function gitResult(args, options = {}) {
  return run('git', args, {
    cwd: options.cwd,
    env: { ...GIT_ENV, ...(options.env || {}) },
    input: options.input,
    timeoutMs: options.timeoutMs ?? 180000,
    signal: options.signal,
  })
}

export function isGitRepo(dir) {
  try {
    return fs.existsSync(path.join(dir, '.git'))
  } catch {
    return false
  }
}

export async function getHead(dir) {
  try {
    return await git(['rev-parse', 'HEAD'], { cwd: dir, timeoutMs: 30000 })
  } catch {
    return ''
  }
}

export async function getStatus(dir) {
  try {
    return await git(['status', '--porcelain', '--untracked-files=all'], { cwd: dir, timeoutMs: 120000 })
  } catch {
    return ''
  }
}

export async function ensureIdentity(dir, cfg) {
  await git(['config', 'user.name', cfg.gitAuthorName || 'DSH User'], { cwd: dir, timeoutMs: 30000 })
  await git(['config', 'user.email', cfg.gitAuthorEmail || 'dsh-user@localhost'], { cwd: dir, timeoutMs: 30000 })
}

export async function ensureRemote(dir, remoteUrl) {
  const current = await gitResult(['remote', 'get-url', 'origin'], { cwd: dir, timeoutMs: 30000 })
  if (current.code === 0) {
    if (current.stdout.trim() !== remoteUrl) await git(['remote', 'set-url', 'origin', remoteUrl], { cwd: dir, timeoutMs: 30000 })
  } else {
    await git(['remote', 'add', 'origin', remoteUrl], { cwd: dir, timeoutMs: 30000 })
  }
}

/**
 * Initialize an empty checkout and point it at the remote.
 * When cloning an existing repository is requested, a failed clone falls back
 * to a fresh checkout (the remote may be empty).
 */
export async function prepareMirror(dir, remoteUrl, branch, { cloneFirst = false } = {}) {
  ensureDirSync(path.dirname(dir))
  if (!isGitRepo(dir) && cloneFirst) {
    const parent = path.dirname(dir)
    fs.rmSync(dir, { recursive: true, force: true })
    const clone = await gitResult(['clone', '--branch', branch, '--single-branch', remoteUrl, dir], {
      cwd: parent,
      timeoutMs: 5 * 60 * 1000,
    })
    if (clone.code !== 0) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  if (!isGitRepo(dir)) {
    ensureDirSync(dir)
    await git(['init', '-b', branch], { cwd: dir, timeoutMs: 30000 })
  } else {
    // Keep a clean mirror based on the remote branch when it already exists.
    const fetch = await gitResult(['fetch', 'origin', branch], { cwd: dir, timeoutMs: 5 * 60 * 1000 })
    if (fetch.code === 0) {
      const verify = await gitResult(['rev-parse', '--verify', 'FETCH_HEAD'], { cwd: dir, timeoutMs: 30000 })
      if (verify.code === 0) {
        await git(['reset', '--hard', 'FETCH_HEAD'], { cwd: dir, timeoutMs: 120000 })
        await git(['clean', '-fdx'], { cwd: dir, timeoutMs: 120000 })
      }
    }
  }
  await ensureRemote(dir, remoteUrl)
}

export async function checkLargeStagedFiles(dir, limitBytes = 100_000_000) {
  const listed = await gitResult(['diff', '--cached', '--name-only', '-z'], { cwd: dir, timeoutMs: 30000 })
  if (listed.code !== 0) return []
  const bad = []
  for (const name of listed.stdout.split('\0')) {
    if (!name) continue
    const full = path.join(dir, ...name.split('/'))
    try {
      const st = fs.statSync(full)
      if (st.isFile() && st.size > limitBytes) bad.push({ name, bytes: st.size })
    } catch {}
  }
  return bad
}

/**
 * Stage, commit when needed, and push HEAD to origin/<branch>.
 * Never force-pushes and never rewrites existing history.
 */
export async function commitAndPush(dir, cfg, { remoteUrl, branch = 'main', message, signal }) {
  await ensureRemote(dir, remoteUrl)
  await ensureIdentity(dir, cfg)
  await git(['add', '-A'], { cwd: dir, timeoutMs: 5 * 60 * 1000, signal })
  const staged = await gitResult(['diff', '--cached', '--quiet'], { cwd: dir, timeoutMs: 30000, signal })
  let committed = false
  if (staged.code === 1) {
    const bad = await checkLargeStagedFiles(dir)
    if (bad.length > 0) {
      throw new Error(`файлы больше 100 МБ нельзя отправить в GitHub: ${bad.map(item => `${item.name} (${item.bytes} байт)`).join(', ')}`)
    }
    await git(['commit', '-m', message], { cwd: dir, timeoutMs: 5 * 60 * 1000, signal })
    committed = true
  } else if (staged.code !== 0 && staged.code !== 1) {
    throw new Error(`git diff --cached завершился с кодом ${staged.code}: ${(staged.stderr || '').trim()}`)
  }
  const headline = await getHead(dir)
  if (!headline) throw new Error('в репозитории нет коммитов для отправки')
  const push = await gitResult(['push', '-u', 'origin', `HEAD:refs/heads/${branch}`], {
    cwd: dir,
    timeoutMs: cfg.gitTimeoutMs || 10 * 60 * 1000,
    signal,
  })
  if (push.code !== 0) {
    const detail = (push.stderr || push.stdout || '').trim().split(/\r?\n/).slice(-10).join(' | ')
    throw new Error(`git push в ${branch} не удался: ${detail}`)
  }
  return { commit: headline, committed, branch, pushed: true, message }
}

/**
 * Commit and push ONLY the listed workspace-relative paths. Uses a temporary
 * Git index so unrelated staged/unstaged changes in the same repository are
 * never included in the commit. The real index is refreshed only for those
 * paths afterwards. Never force-pushes.
 */
export async function commitPathsAndPush(dir, cfg, { remoteUrl, branch = 'main', message, paths, signal }) {
  const unique = [...new Set((paths || []).map(p => String(p).replace(/\\\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')).filter(Boolean))]
  if (unique.length === 0) throw new Error('commitPathsAndPush: список путей пуст')
  await ensureRemote(dir, remoteUrl)
  await ensureIdentity(dir, cfg)
  for (const rel of unique) {
    const full = path.join(dir, ...rel.split('/'))
    try {
      const st = fs.statSync(full)
      if (st.isFile() && st.size > 100_000_000) throw new Error('файл больше 100 МБ нельзя отправить в GitHub: ' + rel + ' (' + st.size + ' байт)')
    } catch (error) {
      if (error && /больше 100/.test(String(error.message))) throw error
    }
  }
  const oldHead = await getHead(dir)
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safety-index-'))
  const tempIndex = path.join(tempDir, 'index')
  try {
    const env = { GIT_INDEX_FILE: tempIndex }
    if (oldHead) await git(['read-tree', 'HEAD'], { cwd: dir, env, timeoutMs: 60000, signal })
    else await git(['read-tree', '--empty'], { cwd: dir, env, timeoutMs: 60000, signal })
    await git(['add', '-A', '--', ...unique], { cwd: dir, env, timeoutMs: 5 * 60 * 1000, signal })
    const newTree = await git(['write-tree'], { cwd: dir, env, timeoutMs: 60000, signal })
    let oldTree = ''
    if (oldHead) {
      const oldTreeResult = await gitResult(['rev-parse', 'HEAD^{tree}'], { cwd: dir, timeoutMs: 30000, signal })
      if (oldTreeResult.code === 0) oldTree = oldTreeResult.stdout.trim()
    }
    let committed = false
    let newCommit = null
    if (!oldHead || newTree !== oldTree) {
      const args = ['commit-tree', newTree]
      if (oldHead) args.push('-p', oldHead)
      args.push('-m', message)
      newCommit = await git(args, { cwd: dir, env, timeoutMs: 5 * 60 * 1000, signal })
      if (oldHead) await git(['update-ref', 'HEAD', newCommit, oldHead], { cwd: dir, timeoutMs: 30000, signal })
      else await git(['update-ref', 'HEAD', newCommit], { cwd: dir, timeoutMs: 30000, signal })
      await git(['reset', '-q', newCommit, '--', ...unique], { cwd: dir, timeoutMs: 5 * 60 * 1000, signal })
      committed = true
    }
    const headline = await getHead(dir)
    if (!headline) throw new Error('в репозитории нет коммитов для отправки')
    const push = await gitResult(['push', '-u', 'origin', 'HEAD:refs/heads/' + branch], {
      cwd: dir,
      timeoutMs: cfg.gitTimeoutMs || 10 * 60 * 1000,
      signal,
    })
    if (push.code !== 0) {
      const detail = (push.stderr || push.stdout || '').trim().split(/\r?\n/).slice(-10).join(' | ')
      throw new Error('git push в ' + branch + ' не удался: ' + detail)
    }
    return { commit: headline, committed, branch, pushed: true, message, paths: unique }
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}
