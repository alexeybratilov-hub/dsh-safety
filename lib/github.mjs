import { run } from './util.mjs'

export class GitHubAuthError extends Error {
  constructor(message) {
    super(message)
    this.name = 'GitHubAuthError'
    this.code = 'GITHUB_AUTH_MISSING'
  }
}

/**
 * Read the already configured GitHub credential from Git Credential Manager.
 * The token is kept in memory and never written to logs, remotes or files.
 */
export async function getGitHubCredential() {
  const result = await run('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    env: { GCM_INTERACTIVE: 'Never', GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: 30000,
  })
  const lines = (result.stdout || '').split(/\r?\n/)
  const get = key => {
    const line = lines.find(item => item.startsWith(`${key}=`))
    return line ? line.slice(key.length + 1) : ''
  }
  const password = get('password')
  if (result.code !== 0 || !password) {
    const detail = (result.stderr || '').trim().split(/\r?\n/).slice(-3).join(' | ')
    throw new GitHubAuthError(
      'GitHub-доступ не найден в Git Credential Manager. Войдите в GitHub (git credential fill / GCM) и повторите.' +
      (detail ? ` Детали: ${detail}` : ''),
    )
  }
  return { username: get('username'), password }
}

export class GitHubClient {
  constructor(token, options = {}) {
    this.token = token
    this.owner = options.owner || 'alexeybratilov-hub'
    this.fetchImpl = options.fetchImpl || globalThis.fetch
  }

  async request(method, apiPath, body) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch недоступен в этой среде Node.js')
    let response
    try {
      response = await this.fetchImpl(`https://api.github.com${apiPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'dsh-safety/1.0',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
    } catch (error) {
      throw new Error(`GitHub API недоступен: ${error instanceof Error ? error.message : String(error)}`)
    }
    const text = await response.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = null }
    return { status: response.status, ok: response.ok, data, text }
  }

  async getRepo(repo) {
    const result = await this.request('GET', `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(repo)}`)
    if (result.status === 404) return null
    if (!result.ok) {
      throw new Error(`GitHub: не удалось получить ${this.owner}/${repo}: ${result.status} ${result.data?.message || ''}`.trim())
    }
    return result.data
  }

  async ensureRepo({ repo, isPrivate = false, description = '' }) {
    let data = await this.getRepo(repo)
    let created = false
    let visibilityChanged = false
    if (!data) {
      const result = await this.request('POST', '/user/repos', {
        name: repo,
        private: Boolean(isPrivate),
        description,
        auto_init: false,
      })
      if (result.status === 422) {
        data = await this.getRepo(repo)
        if (!data) throw new Error(`GitHub: не удалось создать ${this.owner}/${repo}: ${result.data?.message || result.status}`)
      } else if (!result.ok) {
        throw new Error(`GitHub: не удалось создать ${this.owner}/${repo}: ${result.status} ${result.data?.message || ''}`.trim())
      } else {
        data = result.data
        created = true
      }
    }
    if (Boolean(data.private) !== Boolean(isPrivate)) {
      const patch = await this.request('PATCH', `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(repo)}`, {
        private: Boolean(isPrivate),
      })
      if (!patch.ok) {
        throw new Error(
          `GitHub: репозиторий ${this.owner}/${repo} имеет неверную видимость и её не удалось изменить: ` +
          `${patch.status} ${patch.data?.message || ''}`.trim(),
        )
      }
      data = patch.data
      visibilityChanged = true
    }
    return { repo, data, created, visibilityChanged }
  }

  async branchHead(repo, branch = 'main') {
    const result = await this.request('GET', `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(branch)}`)
    if (result.status === 404 || result.status === 409) return null
    if (!result.ok) {
      throw new Error(`GitHub: не удалось получить ${this.owner}/${repo}@${branch}: ${result.status} ${result.data?.message || ''}`.trim())
    }
    return result.data
  }
}

export async function openGitHub(cfg) {
  const credential = await getGitHubCredential()
  return new GitHubClient(credential.password, { owner: cfg.githubOwner })
}
