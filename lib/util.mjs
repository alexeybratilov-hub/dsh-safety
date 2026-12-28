import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

export function nowIso() {
  return new Date().toISOString()
}

export function toPosix(value) {
  return String(value).split(path.sep).join('/')
}

export function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true })
}

export function pathExists(file) {
  try {
    return fs.existsSync(file)
  } catch {
    return false
  }
}

export function readJsonSync(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonAtomicSync(file, value) {
  ensureDirSync(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

export function sha256Text(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

export function sha256Buffer(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function sha256FileSync(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (!read) break
      hash.update(buffer.subarray(0, read))
    }
    return hash.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}

export async function sha256File(file) {
  const hash = crypto.createHash('sha256')
  const stream = fs.createReadStream(file)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

/**
 * Run a child process without a shell. stdout/stderr are bounded so a noisy
 * command cannot exhaust memory; commands used here never need more output.
 */
export function run(command, args, options = {}) {
  const {
    cwd,
    input,
    env,
    timeoutMs = 120000,
    maxOutputBytes = 8 * 1024 * 1024,
    signal,
  } = options
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let outputBytes = 0
    let truncated = false
    let timedOut = false
    let aborted = false
    let settled = false

    const append = (chunk, stream) => {
      const text = chunk.toString('utf8')
      outputBytes += Buffer.byteLength(text)
      if (outputBytes > maxOutputBytes) {
        truncated = true
        return
      }
      if (stream === 'stdout') stdout += text
      else stderr += text
    }

    const kill = () => {
      try { child.kill() } catch {}
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, Math.max(1, timeoutMs))

    const onAbort = () => {
      aborted = true
      kill()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const finish = (code, exitSignal, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (error) {
        reject(error)
        return
      }
      resolve({ code: code ?? -1, signal: exitSignal ?? null, stdout, stderr, timedOut, aborted, truncated })
    }

    child.on('error', error => finish(-1, null, error))
    child.on('close', (code, exitSignal) => finish(code, exitSignal))
    child.stdout.on('data', chunk => append(chunk, 'stdout'))
    child.stderr.on('data', chunk => append(chunk, 'stderr'))
    try {
      if (input !== undefined) child.stdin.end(input)
      else child.stdin.end()
    } catch {}
  })
}

/** Recursively copy regular files accepted by filter; symlinks are skipped. */
export function copyTree(srcRoot, destRoot, filter = null) {
  ensureDirSync(destRoot)
  const walk = (srcDir, relDir) => {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (filter && !filter(rel, entry)) continue
      const src = path.join(srcDir, entry.name)
      const dest = path.join(destRoot, ...rel.split('/'))
      if (entry.isDirectory()) {
        ensureDirSync(dest)
        walk(src, rel)
      } else if (entry.isFile()) {
        ensureDirSync(path.dirname(dest))
        fs.copyFileSync(src, dest)
      }
    }
  }
  walk(srcRoot, '')
}

export function listFilesRecursive(root, filter = null) {
  const out = []
  if (!fs.existsSync(root)) return out
  const walk = (dir, relDir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (filter && !filter(rel, entry)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, rel)
      else if (entry.isFile()) out.push(rel)
    }
  }
  walk(root, '')
  return out
}

export function clearDirectoryContents(dir, { except = [] } = {}) {
  if (!fs.existsSync(dir)) return
  const keep = new Set(except)
  for (const name of fs.readdirSync(dir)) {
    if (keep.has(name)) continue
    fs.rmSync(path.join(dir, name), { recursive: true, force: true })
  }
}

export function appendLog(logFile, message) {
  try {
    const line = `[${nowIso()}] ${String(message).replace(/\r?\n/g, ' ')}\n`
    fs.appendFileSync(logFile, line, 'utf8')
  } catch {}
}

export function shortSha(value) {
  const text = String(value || '')
  return text.length > 10 ? text.slice(0, 10) : text
}

export function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '?'
  if (n < 1024) return `${n} Б`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`
  return `${(n / 1024 / 1024).toFixed(1)} МБ`
}
