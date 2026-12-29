/**
 * dsh-safety 3.0 — merged DSH-Safety and session-improvement host plugin.
 *
 * GitHub backups go to ONE dedicated private repository «РезервDSH»
 * (ASCII GitHub slug RezervDSH): plugins/<plugin>/ + settings/ + manifest.
 *
 * One plugin, two cooperating tools:
 * - offer_session_improvement asks at a completed task, queues the retrospective;
 * - during that retrospective the plugin evaluates ONLY paths touched by this
 *   session against the per-file backup baseline and offers a scoped backup
 *   (partial local archive + GitHub update of only the affected artifacts).
 * - dsh_safety remains the explicit manual tool for full/local/GitHub backups
 *   and status checks. Global background watchers are intentionally removed.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { loadConfig } from './lib/config.mjs'
import { appendLog, nowIso } from './lib/util.mjs'
import {
  computeFingerprint,
  loadState,
  saveState,
} from './lib/fingerprint.mjs'
import {
  getStatusReport,
  reportForFollowup,
  runSafetyAction,
} from './lib/engine.mjs'
import {
  CREDENTIALS_KEY,
  captureAllBaseline,
  ensureArtifactBaseline,
  evaluateSessionScope,
  extractCandidatePaths,
  isArtifactBaselineValid,
  markScopeHandled,
  scopeSummary,
} from './lib/scope.mjs'
import { runScopedSafetyAction } from './lib/scoped-backup.mjs'
import {
  createMemoryVaultBackup,
  memoryVaultBackupReport,
  memoryVaultStatusReport,
} from './lib/memory-vault.mjs'
import { prepareStage2Restore } from './lib/stage2.mjs'
import {
  capturePrechangeFiles,
  classifyImprovementCandidates,
  markPrechangeStatus,
  openPrechangeSnapshot,
  rollbackPrechangeSnapshot,
  testPlanForTarget,
  verifyImprovementSnapshot,
} from './lib/improvement.mjs'

export const name = 'safety'
export const inject = ['tools', 'userQuestions', 'systemPrompt', 'agents']
export const VERSION = '3.4.0'
export const PLUGIN_ID = 'dsh-safety'
export const TOOL_NAME = 'dsh_safety'
export const IMPROVEMENT_TOOL_NAME = 'offer_session_improvement'
export const QUESTION_ID = 'dsh-safety-session-backup'
export const IMPROVEMENT_QUESTION_ID = 'session-improvement'
export const ANSWER_GITHUB = 'Да, локально + GitHub'
export const ANSWER_LOCAL = 'Только локально'
export const ANSWER_LATER = 'Не сейчас'
export const ANSWER_YES = 'Да, улучшить'
export const ANSWER_NO = 'Нет, не сейчас'
export const FOLLOWUP_SOURCE = 'session-improvement'
export const SOURCE_KIND = FOLLOWUP_SOURCE
export const FOLLOWUP_SOURCE_SAFETY = 'dsh-safety'
export const SECTION_NAME = 'dsh-safety:session'
const SESSION_MUTATION_TOOLS = new Set(['write', 'edit', 'delete_file', 'move_file', 'apply_patch'])

export const TOOL_DESCRIPTION =
  'DSH-Safety: manual status check and explicit full backup/GitHub sync. All GitHub backups go to ONE dedicated private repository «РезервDSH» (ASCII GitHub slug RezervDSH) with plugins/<plugin>/ and settings/. ' +
  'Use action "status" when the user asks whether everything is on GitHub or what the backup state is. ' +
  'Use action "backup" only when the user explicitly asks to make a backup or sync now; mode "full" makes a full local snapshot and syncs GitHub, ' +
  '"local" makes only the full local DPAPI snapshot, "github" only commits/pushes all plugins and settings into «РезервDSH». ' +
  'Automatic scoped backups are handled by this same plugin during session improvement; never call action backup on your own for that. ' +
  'The separate encrypted memory+secrets vault lives in private RezervDSH-Memory (not in «РезервDSH»): use action "memory-backup" only on an explicit user request; mode "full" makes an encrypted snapshot in the configured memoryVaultDir and pushes the latest archive to GitHub, "local" keeps it local only, "github" pushes only. Recovery key is separate and never stored in the vault or GitHub. ' +
  'Action "restore-stage2" is only for a freshly bootstrapped client where stage 1 was restored: it prepares memory + full restore and launches a detached helper that waits for DSH to close, applies with pre-restore backup and relaunches DSH. Never invoke restore-stage2 on an ordinary running machine. ' +
  'Available only in ordinary top-level sessions; never call it from subagents or side sessions.'

export const IMPROVEMENT_TOOL_DESCRIPTION =
  'Offer the user to run a session-improvement retrospective after a completed task. Normally you do NOT need to call this tool: dsh-safety shows the «Улучшить сессию?» card automatically at turn end whenever this task made file changes. ' +
  'The manual fallback is non-blocking: it returns status "pending" immediately after showing the card, so call it only after the task is finished and verified, then finish your reply without waiting. Never call it mid-task, during clarification, after a failure, or during a session-improvement pass itself. ' +
  'After the user answers «Да, улучшить», the plugin queues a follow-up retrospective turn in the same session; if the user declines or a new user message cancels the card, nothing else happens. ' +
  'During the retrospective turn the same plugin automatically checks only this session backup-worthy changes and shows a scoped backup card when needed. ' +
  'Available only in ordinary top-level sessions; subagents and side sessions get unavailable.'

export const SYSTEM_SECTION =
  '## DSH-Safety and session improvement (one plugin)\n' +
  'The host plugin dsh-safety contains both session-improvement and backup handling. There are no global background backup offers for unrelated changes.\n' +
  'The host plugin dsh-safety offers «Улучшить сессию?» AUTOMATICALLY at the end of any completed turn whose task changed files in an ordinary top-level session. ' +
  'Do not call offer_session_improvement manually while automatic offers are enabled; the tool remains as a non-blocking fallback (it returns "pending" immediately after showing the card — never wait for the answer inside a tool call). ' +
  'After the user answers «Да, улучшить», the plugin queues a follow-up retrospective turn in this same session; if the user declines or starts a new task before answering, nothing is queued. Never call it mid-task, during clarification, after a failure, or during the retrospective itself.\n' +
  'During the retrospective the plugin deterministically evaluates only changes touched by this session that satisfy the backup rules (custom DSH plugin files and watched DSH settings). ' +
  'During the retrospective DSH-Safety also permits targeted fixes to custom DSH plugins from its config and to agent-preset bundles ("modes") in the workspace. On the first mutating tool call to such a target the plugin automatically takes a local scoped pre-change snapshot of the affected files (SHA-256, no GitHub, no full profile backup). After the retrospective turn it runs the mandatory test gate: syntax checks of changed files, then the full npm run check / npm test of the affected plugin, or the DSH preset validator for a mode. On failure it automatically restores the files from the snapshot and reports; on success the changes remain. A target without tests is refused — never bypass it: record the finding in memory/skill/report and suggest adding tests. After a rollback do not retry; report and record the lesson. ' +
  'If needed it shows ONE scoped backup card automatically in the background — never block a turn waiting for that answer: do not duplicate the card, do not run manual backup checks, and do not check or back up unrelated changes. ' +
  'After «Да, локально + GitHub» or «Только локально» the scoped backup runs in the background and reports back with a follow-up. ' +
  'Only an explicit user request for a full backup, GitHub status, or plugins/settings sync is a reason to call the tool dsh_safety (action "status" or action "backup" with mode "full", "local" or "github"). ' +
  'The encrypted memory/secrets vault (RezervDSH-Memory + configured memoryVaultDir) uses action "memory-backup" only on explicit request; "status" also reports it. On a freshly restored stage-1 client (state/stage1-restored.json exists) only an explicit user request to finish restore allows action "restore-stage2". ' +
  'Do not run DSH-Safety scripts manually. GitHub backups go only to the single private repository «РезервDSH» (ASCII slug RezervDSH); plaintext credentials are never pushed (only a Windows DPAPI-encrypted blob).\n' +
  'This guidance is for ordinary top-level sessions only; subagents and side sessions must ignore it (the tools return unavailable there).'

export const FOLLOWUP_PROMPT = [
  'Пользователь ответил «Да, улучшить» — проведи улучшение этой сессии (ретроспективу только что успешно завершённой задачи).',
  '',
  'Сделай по правилам навыка session-improvement (загрузи его):',
  '1. Разбери по журналу сессии, git и артефактам, что заняло больше всего шагов и времени, где были ошибки, переделки и лишние ожидания. Опирайся на факты и числа, а не на догадки.',
  '2. Запиши выводы в процесс улучшения сессий: новый раздел в ретро-документе Mnemon, 2–4 сжатых правила в долговременную память (mnemon_remember и MEMORY.md) и навык — сначала обнови подходящий существующий, а новый создавай только если подходящего нет.',
  '3. Если сессия выявила конкретный устранимый дефект, можешь внести точечное исправление в код собственного DSH-плагина из рабочей области (cfg.plugins) или в бандл агент-пресета-режима (cordis.patch.yml, package.json, skills/ и т.п.). Это разрешено только в ходе улучшения и только по правилам ниже.',
  '4. Плагин DSH-Safety автоматически при первой изменяющей правке целевого файла создаёт локальный pre-change снимок только затронутых файлов (SHA-256, без GitHub и без полного бэкапа). После завершения хода он сам запускает обязательные тесты затронутой цели: сначала синтаксис изменённых файлов (node --check/JSON), затем полный npm run check / npm test плагина либо валидатор пресета DSH. Все проверки должны пройти.',
  '5. Если у цели нет тестов (нет npm test / npm run check и тестовых файлов, а для режима недоступен валидатор), автоматическая правка запрещена: не обходи запрет, зафиксируй находку в памяти/навыке и предложи пользователю добавить тест.',
  '6. Если тесты после правки упали, плагин сам откатит файлы из снимка. Не повторяй попытку: коротко сообщи пользователю, что пробовали, какие тесты упали и что файлы восстановлены; запиши урок в память/навык.',
  '7. После успешной проверки объединённый плагин сам покажет одну карточку scoped-бэкапа изменений этой сессии. Не запускай полный бэкап и не проверяй посторонние изменения сам.',
  '8. Коротко отчитайся пользователю: что замедлило работу, что записано, какой навык обновлён или создан и какие плагины/режимы исправлены (или почему не менялись).',
  '',
  'Важно: это и есть улучшение сессии — не повторяй основную задачу и не вызывай инструмент offer_session_improvement в этом ходе.',
].join('\n')

export const QUESTION = Object.freeze({
  id: IMPROVEMENT_QUESTION_ID,
  header: 'Задача завершена',
  question: 'Улучшить сессию?',
  options: Object.freeze([
    Object.freeze({
      label: ANSWER_YES,
      description: 'Разобрать сессию: что замедлило работу, сохранить выводы в ретро-документ, память и навык; при конкретном дефекте — точечно исправить плагин или режим после автоматического pre-change снимка и только с прохождением тестов (иначе авто-откат); затем при необходимости предложить бэкап только изменений этой сессии.',
    }),
    Object.freeze({
      label: ANSWER_NO,
      description: 'Не запускать разбор и не предлагать бэкап. После следующей завершённой задачи предложу снова.',
    }),
  ]),
})

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

export function isOfferAllowed(agentOrHeader) {
  const header = agentOrHeader?.session?.header || agentOrHeader
  if (!header) return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
  if (header.origin === 'subagent') return false
  return true
}

function improvementQuestion() {
  return {
    id: QUESTION.id,
    header: QUESTION.header,
    question: QUESTION.question,
    options: QUESTION.options.map(option => ({ ...option })),
  }
}

export function answerIsYes(item) {
  if (item === undefined || item === null) return false
  const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
  if (custom.length > 0) {
    if (/(^|[^а-яёa-z])(нет|no|n)([^а-яёa-z]|$)|не\s*(нужно|надо|хочу|сейчас|запускай)|отмен|позже|потом|later|skip/i.test(custom)) return false
    return /^(да|yes|y|ага|конечно|давай|запуск|поехали|улучш|ок|ok)/i.test(custom)
  }
  return Array.isArray(item.selected) && item.selected.includes(ANSWER_YES)
}

export function buildScopedOfferQuestion(scope, reason = '') {
  const detailParts = []
  if (reason) detailParts.push(reason)
  detailParts.push('Изменения этой сессии, подпадающие под бэкап: ' + scopeSummary(scope) + '.')
  const files = []
  for (const artifact of scope.artifacts || []) {
    for (const file of artifact.files) files.push(artifact.title + ': ' + file.rel)
  }
  if (files.length > 0) {
    detailParts.push('Файлы: ' + files.slice(0, 8).join('; ') + (files.length > 8 ? '; … и ещё ' + (files.length - 8) : '') + '.')
  }
  detailParts.push('«Да» — частичный локальный снимок только этих изменений и GitHub-бэкап только затронутых плагинов/настроек в единый репозиторий «РезервDSH»; «Только локально» — без GitHub; «Не сейчас» — ничего не делать.')
  return {
    id: QUESTION_ID,
    header: 'DSH-Safety · изменения этой сессии',
    question: 'Сделать бэкап изменений этой сессии?',
    detail: detailParts.join(' '),
    options: [
      {
        label: ANSWER_GITHUB + ' (Recommended)',
        description: 'Локальный scoped-снимок + коммит и push только затронутых этой сессией плагинов и/или настроек в единый приватный репозиторий «РезервDSH»; чужие изменения не проверяются и не попадают в бэкап.',
      },
      {
        label: ANSWER_LOCAL,
        description: 'Только локальный scoped-архив изменений этой сессии (manifest + SHA-256); GitHub не трогать.',
      },
      {
        label: ANSWER_LATER,
        description: 'Ничего не делать; эти изменения будут отмечены как обработанные без бэкапа.',
      },
    ],
  }
}

export function decideAnswer(item) {
  if (!item) return { kind: 'none' }
  const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
  if (custom) {
    const lower = custom.toLowerCase()
    const mentionsGithub = /github|гитхаб|гит-хаб|гит\s*хаб/.test(lower)
    const mentionsLocal = /локальн|local|только\s+лок/.test(lower)
    const negativeGithub = /(без|не\s+(пуш|отправ|синхрон|трогай|нужен))\s*(гитхаб|github)/.test(lower) || /без\s+гитхаб/.test(lower)
    const later = /(^|[^а-яa-z])(не\s*сейчас|нет|позже|потом|отмен\w*|skip|later|cancel)([^а-яa-z]|$)/i.test(custom)
    const hasAction = /бэкап|backup|сделай|сделать|провер|синхрон|запус|копи|архив|снимок|push|commit|облак/i.test(custom)
    if (later && !mentionsGithub && !mentionsLocal && !hasAction) return { kind: 'none' }
    if (mentionsGithub && !negativeGithub) return { kind: 'github' }
    if (mentionsLocal) return { kind: 'local' }
    if (later && !hasAction) return { kind: 'none' }
    return { kind: 'custom', text: custom }
  }
  const selected = Array.isArray(item.selected) && item.selected.length > 0 ? String(item.selected[0]) : ''
  const cleaned = selected.replace(/\s*\(Recommended\)\s*$/i, '').trim()
  if (cleaned === ANSWER_GITHUB) return { kind: 'github' }
  if (cleaned === ANSWER_LOCAL) return { kind: 'local' }
  return { kind: 'none' }
}

function buildRollbackReport(snapshot, result, rollback) {
  const lines = []
  lines.push('DSH-Safety: правка плагина/режима не прошла обязательные тесты и автоматически откатана.')
  lines.push('Цели: ' + ((snapshot.targets || []).map(item => item.title).join(', ') || '—'))
  for (const file of result.changedFiles || []) lines.push('- изменён файл: ' + file.targetTitle + ': ' + file.rel)
  lines.push('Проверки:')
  for (const step of result.steps || []) {
    lines.push('- ' + (step.ok ? 'OK' : 'FAIL') + ': ' + step.step + (step.error ? ' — ' + step.error : ''))
    if (step.output) lines.push('  ' + String(step.output).split(/\r?\n/).slice(-12).join('\n  '))
  }
  if (result.error) lines.push('- ошибка проверки: ' + result.error)
  if (rollback.ok) {
    lines.push('Откат: файлы восстановлены из pre-change снимка (восстановлено: ' + rollback.restored + ', удалено созданных: ' + rollback.removed + ').')
  } else {
    lines.push('Откат: ОШИБКА — ' + (rollback.errors || []).join('; '))
  }
  lines.push('Снимок сохранён: ' + snapshot.zipPath)
  lines.push('Повторные попытки правок плагинов/режимов в этой сессии плагин блокирует.')
  lines.push('')
  lines.push('Что сделать теперь: коротко сообщи пользователю, что именно не прошло и что файлы восстановлены; зафиксируй урок в ретро-документе/памяти/навыке без повторных правок кода. Не запускай полный бэкап.')
  return lines.join('\n')
}

function buildBlockedReport(blocked) {
  const lines = ['DSH-Safety: автоматические изменения плагина/режима без тестов запрещены — код не изменён.']
  for (const [key, item] of blocked.entries()) {
    lines.push('- ' + item.title + ' (' + key + '): ' + (item.reason || 'нет обязательных тестов'))
  }
  lines.push('')
  lines.push('Что сделать теперь: зафиксируй находку в ретро-документе/памяти/навыке и предложи пользователю добавить тест для этой цели; не пытайся обходить запрет.')
  return lines.join('\n')
}

class SafetyRuntime {
  constructor(ctx, cfg) {
    this.ctx = ctx
    this.cfg = cfg
    this.abort = new AbortController()
    this.disposed = false
    this.operationInFlight = false
    this.operationPromise = null
    this.lastActiveSessionId = null
    this.sessions = new Map()
    this.pendingOfferAborts = new Set()
    this.agentStops = new WeakMap()
    this.agentDisposers = new Set()
    this.baselineReady = null
    this.baselinePromise = null
  }

  log(message) {
    appendLog(this.cfg.logFile, '[plugin] ' + message)
  }

  sessionState(sessionId) {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = {
        phase: 'active',
        touched: new Set(),
        changedThisTask: false,
        improvementSeen: false,
        improvementAbort: null,
        retroTurnPending: false,
        scopedOfferInFlight: false,
        improvementSnapshot: null,
        improvementSealed: false,
        improvementBlocked: new Map(),
        improvementBlockedReported: false,
        improvementFinalizing: false,
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  ensureBaseline() {
    if (this.baselinePromise) return this.baselinePromise
    this.baselinePromise = (async () => {
      let state = loadState(this.cfg)
      let dirty = false
      if (!isArtifactBaselineValid(state.artifactBaseline)) {
        state.artifactBaseline = captureAllBaseline(this.cfg)
        dirty = true
      }
      if (!state.baselineFingerprint) {
        try {
          state.baselineFingerprint = await computeFingerprint(this.cfg)
          state.baselineSetAt = nowIso()
          dirty = true
        } catch (error) {
          this.log('initial full fingerprint failed: ' + errorText(error))
        }
      }
      if (dirty && !this.disposed) {
        const fresh = loadState(this.cfg)
        if (!isArtifactBaselineValid(fresh.artifactBaseline)) fresh.artifactBaseline = state.artifactBaseline
        if (!fresh.baselineFingerprint && state.baselineFingerprint) fresh.baselineFingerprint = state.baselineFingerprint
        saveState(this.cfg, fresh)
      }
      this.log('per-file session baseline ready')
      return loadState(this.cfg).artifactBaseline
    })()
    return this.baselinePromise
  }

  noteActivity(sessionId) {
    if (sessionId) this.lastActiveSessionId = sessionId
  }

  async onTurnStopping(agent) {
    if (this.disposed) return
    const session = agent && agent.session
    const sessionId = (session && session.id) || (agent && agent.id)
    if (!sessionId) return
    const s = this.sessions.get(sessionId)
    if (!s) return
    try {
      if (s.phase === 'improving' && s.improvementSeen && s.retroTurnPending && !s.scopedOfferInFlight && !s.improvementFinalizing) {
        s.retroTurnPending = false
        this.beginImprovementFinalization(agent, s)
        return
      }
      if (this.cfg.autoOffer && s.phase === 'active' && s.changedThisTask && !s.improvementSeen) {
        this.startImprovementOffer(agent, s, 'auto')
      }
    } catch (error) {
      this.log('turn-stopping offer failed: ' + errorText(error))
    }
  }

  cancelImprovementCard(s) {
    const abort = s && s.improvementAbort
    if (abort) {
      s.improvementAbort = null
      try { abort.abort() } catch {}
    }
    if (s && s.phase === 'asking') s.phase = 'active'
  }

  /**
   * Show «Улучшить сессию?» without blocking the caller. Safe to call both from
   * agent/turn-stopping automatically and from the manual offer_session_improvement
   * tool: the ask() promise is owned by runtime, never by a short-lived tool call.
   */
  startImprovementOffer(agent, s, trigger = 'auto') {
    if (this.disposed || !agent || !isOfferAllowed(agent)) {
      return { result: 'unavailable', message: 'В субагентских и служебных сессиях улучшение сессии не предлагается.' }
    }
    if (!this.ctx.userQuestions || typeof this.ctx.userQuestions.ask !== 'function') {
      return { result: 'unavailable', message: 'Сервис вопросов недоступен; предложение не показано.' }
    }
    if (s.phase === 'asking') {
      return { result: 'skipped', message: 'Вопрос «Улучшить сессию?» уже показан и ждёт ответа пользователя. Не вызывай инструмент снова; заверши ход.' }
    }
    if (s.phase === 'improving') {
      return { result: 'skipped', message: 'Сейчас идёт улучшение сессии; повторно предлагать его нельзя. Заверши текущий ход.' }
    }
    if (s.phase === 'offered') {
      return { result: 'skipped', message: 'Пользователь уже ответил на вопрос для этой задачи. Не вызывай инструмент снова; после следующей завершённой задачи с изменениями предложение появится автоматически.' }
    }
    const abort = new AbortController()
    s.phase = 'asking'
    s.improvementAbort = abort
    this.log('showing session improvement card (' + trigger + ') in ' + agent.id)
    this.runImprovementOffer(agent, s, abort).catch(error => this.log('improvement offer failed: ' + errorText(error)))
    return {
      result: 'pending',
      message: 'Карточка «Улучшить сессию?» показана пользователю. Не жди ответа внутри инструмента и не вызывай его повторно. После ответа «Да, улучшить» плагин сам поставит ретроспективу в эту сессию; после «Нет, не сейчас» или закрытия карточки ничего не произойдёт. Коротко заверши ответ.',
    }
  }

  async runImprovementOffer(agent, s, abort) {
    try {
      const answer = await this.ctx.userQuestions.ask({
        questions: [improvementQuestion()],
        agent,
        signal: abort.signal,
      })
      if (s.improvementAbort !== abort) return
      const item = answer && Array.isArray(answer.answers)
        ? answer.answers.find(entry => entry && entry.id === IMPROVEMENT_QUESTION_ID)
        : undefined
      if (!answerIsYes(item)) {
        s.phase = 'offered'
        this.log('session improvement card declined or skipped in ' + agent.id)
        return
      }
      try {
        agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: FOLLOWUP_PROMPT }],
          source: { kind: FOLLOWUP_SOURCE },
        })
      } catch (error) {
        s.phase = 'active'
        this.log('improvement follow-up failed: ' + errorText(error))
        return
      }
      s.phase = 'improving'
      s.improvementSeen = false
      s.retroTurnPending = false
      s.improvementSnapshot = null
      s.improvementSealed = false
      s.improvementBlocked.clear()
      s.improvementBlockedReported = false
      this.log('session improvement accepted; retrospective follow-up queued in ' + agent.id)
    } catch (error) {
      if (s.improvementAbort !== abort) return
      const code = error && typeof error === 'object' ? error.code : ''
      if (this.disposed || this.abort.signal.aborted) {
        if (s.phase === 'asking') s.phase = 'active'
        return
      }
      if (code === 'ASK_CANCELLED') {
        s.phase = 'offered'
        this.log('session improvement card closed without an answer in ' + agent.id)
        return
      }
      s.phase = 'offered'
      this.log('session improvement card failed: ' + errorText(error))
    } finally {
      if (s.improvementAbort === abort) s.improvementAbort = null
    }
  }

  attachAgent(agent) {
    if (!agent || this.disposed || !isOfferAllowed(agent)) return
    const sessionId = (agent.session && agent.session.id) || agent.id
    if (sessionId) this.sessionState(sessionId).agent = agent
    if (this.lastActiveSessionId === null) this.lastActiveSessionId = agent.id
    if (this.agentStops.has(agent)) return
    if (!agent.ctx || typeof agent.ctx.on !== 'function') return
    const dispose = agent.ctx.on('agent/turn-stopping', async payload => {
      const target = payload && payload.agent ? payload.agent : agent
      this.lastActiveSessionId = target.id
      await this.onTurnStopping(target)
    })
    this.agentStops.set(agent, dispose)
    if (typeof dispose === 'function') this.agentDisposers.add(dispose)
  }

  notify(agent, text, sourceKind = FOLLOWUP_SOURCE_SAFETY) {
    try {
      agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: sourceKind },
      })
      return true
    } catch (error) {
      this.log('followup failed: ' + errorText(error))
      return false
    }
  }

  cancelPendingOffers() {
    for (const controller of [...this.pendingOfferAborts]) {
      try { controller.abort() } catch {}
    }
    if (this.pendingOfferAborts.size > 0) this.log('pending scoped backup card cancelled because a manual action started')
  }

  startOperation(mode, reason, agent) {
    if (this.disposed || this.operationInFlight) return false
    this.cancelPendingOffers()
    this.operationInFlight = true
    const promise = (async () => {
      try {
        const report = await runSafetyAction(mode, this.cfg, {
          reason,
          signal: this.abort.signal,
          onProgress: event => this.log('progress: ' + event.phase + (event.id ? ' ' + event.id : '')),
        })
        if (agent) this.notify(agent, reportForFollowup(report))
        return report
      } catch (error) {
        this.log('operation ' + mode + ' failed: ' + errorText(error))
        if (agent) {
          this.notify(agent, [
            'DSH-Safety: операция «' + mode + '» не выполнена из-за внутренней ошибки.',
            '',
            errorText(error),
            '',
            'Кратко сообщи пользователю об ошибке; не запускай DSH-Safety повторно автоматически.',
          ].join('\n'))
        }
        return { ok: false, error: errorText(error) }
      } finally {
        this.operationInFlight = false
        this.operationPromise = null
      }
    })()
    this.operationPromise = promise
    return true
  }

  startMemoryOperation(mode, reason, agent) {
    if (this.disposed || this.operationInFlight) return false
    this.cancelPendingOffers()
    this.operationInFlight = true
    const promise = (async () => {
      try {
        const report = await createMemoryVaultBackup(this.cfg, { mode, reason, signal: this.abort.signal })
        if (agent) this.notify(agent, memoryVaultBackupReport(report))
        return report
      } catch (error) {
        this.log('memory vault operation failed: ' + errorText(error))
        if (agent) this.notify(agent, memoryVaultBackupReport({ ok: false, error: errorText(error), errors: [errorText(error)] }))
        return { ok: false, error: errorText(error) }
      } finally {
        this.operationInFlight = false
        this.operationPromise = null
      }
    })()
    this.operationPromise = promise
    return true
  }

  startStage2Operation(agent, options = {}) {
    if (this.disposed || this.operationInFlight) return false
    this.cancelPendingOffers()
    this.operationInFlight = true
    const promise = (async () => {
      try {
        const report = await prepareStage2Restore(this.cfg, {
          keyFile: options.keyFile || '',
          repoPath: options.repoPath || '',
          signal: this.abort.signal,
        })
        if (agent) {
          this.notify(agent, [
            'DSH-Safety: этап 2 восстановления подготовлен и проверен.',
            '- Память и секреты расшифрованы в staging: ' + report.memoryDir,
            '- Полный резерв: ' + report.repoPath,
            '- Полный restore и применение памяти выполнит фоновый помощник, как только DSH будет полностью закрыт; затем он перезапустит DSH.',
            '- Журнал применения: ' + report.applyLog,
            '',
            'Кратко скажи пользователю: всё готово, закройте DSH — помощник применит восстановление и откроет DSH заново.',
          ].join('\n'))
        }
        return report
      } catch (error) {
        this.log('stage2 prepare failed: ' + errorText(error))
        if (agent) this.notify(agent, 'DSH-Safety: этап 2 восстановления не подготовлен — ' + errorText(error))
        return { ok: false, error: errorText(error) }
      } finally {
        this.operationInFlight = false
        this.operationPromise = null
      }
    })()
    this.operationPromise = promise
    return true
  }

  startScopedOperation(mode, scope, agent, reason) {
    if (this.disposed || this.operationInFlight) return false
    this.cancelPendingOffers()
    this.operationInFlight = true
    const promise = (async () => {
      try {
        const report = await runScopedSafetyAction(mode, this.cfg, scope, {
          reason,
          signal: this.abort.signal,
          onProgress: event => this.log('progress: ' + event.phase + (event.id ? ' ' + event.id : '')),
        })
        if (agent) this.notify(agent, reportForFollowup(report))
        return report
      } catch (error) {
        this.log('scoped operation ' + mode + ' failed: ' + errorText(error))
        if (agent) {
          this.notify(agent, [
            'DSH-Safety: scoped-бэкап изменений этой сессии не выполнен из-за внутренней ошибки.',
            '',
            errorText(error),
            '',
            'Кратко сообщи пользователю об ошибке; не запускай бэкап повторно автоматически.',
          ].join('\n'))
        }
        return { ok: false, error: errorText(error) }
      } finally {
        this.operationInFlight = false
        this.operationPromise = null
      }
    })()
    this.operationPromise = promise
    return true
  }

  /**
   * Start the scoped backup card in the background from turn-stopping. The
   * turn must finish immediately; the answer is processed when it arrives.
   */
  startScopedBackupOffer(agent, s) {
    if (this.disposed || !agent || !isOfferAllowed(agent)) return false
    if (!this.cfg.autoOffer) return false
    if (this.operationInFlight || s.scopedOfferInFlight) return false
    s.scopedOfferInFlight = true
    this.runScopedBackupOffer(agent, s)
      .catch(error => this.log('scoped offer failed: ' + errorText(error)))
      .finally(() => { s.scopedOfferInFlight = false })
    return true
  }

  async runScopedBackupOffer(agent, s) {
    await this.ensureBaseline()
    if (this.disposed || this.abort.signal.aborted || this.operationInFlight) return false
    const state = loadState(this.cfg)
    const scope = evaluateSessionScope(this.cfg, [...s.touched], state.artifactBaseline)
    if (scope.isEmpty) {
      this.log('retrospective finished: no session backup-worthy changes')
      return false
    }
    const offerAbort = new AbortController()
    this.pendingOfferAborts.add(offerAbort)
    const stopOffer = () => offerAbort.abort()
    if (this.abort.signal.aborted) offerAbort.abort()
    else this.abort.signal.addEventListener('abort', stopOffer, { once: true })
    let answered = false
    try {
      const current = loadState(this.cfg)
      current.lastOfferAt = nowIso()
      saveState(this.cfg, current)
      this.log('showing scoped backup card in ' + agent.id + ': ' + scopeSummary(scope))
      const result = await this.ctx.userQuestions.ask({
        questions: [buildScopedOfferQuestion(scope)],
        agent,
        signal: offerAbort.signal,
      })
      const item = result && Array.isArray(result.answers)
        ? result.answers.find(entry => entry && entry.id === QUESTION_ID)
        : null
      const decision = decideAnswer(item)
      answered = true
      this.log('scoped card answer: ' + decision.kind)
      if (decision.kind === 'github' || decision.kind === 'local') {
        if (this.operationInFlight) {
          this.log('a manual action started while scoped card was pending; skipping duplicate card action')
          markScopeHandled(this.cfg, scope, 'superseded')
          return false
        }
        const mode = decision.kind === 'github' ? 'full' : 'local'
        const reason = mode === 'full'
          ? 'DSH-Safety: изменения этой сессии — scoped локальный снимок + GitHub'
          : 'DSH-Safety: изменения этой сессии — только scoped локальный снимок'
        const started = this.startScopedOperation(mode, scope, agent, reason)
        if (!started) markScopeHandled(this.cfg, scope, 'superseded')
      } else if (decision.kind === 'custom') {
        markScopeHandled(this.cfg, scope, 'custom')
        this.notify(
          agent,
          'Пользователь выбрал свой вариант в карточке DSH-Safety: «' + decision.text + '». Учти это пожелание; ' +
          'для полного бэкапа или синхронизации используй инструмент dsh_safety.',
        )
      } else {
        markScopeHandled(this.cfg, scope, 'none')
      }
      return true
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : ''
      if (this.disposed || this.abort.signal.aborted || offerAbort.signal.aborted || code === 'ASK_ABORTED') return false
      if (code === 'ASK_CANCELLED') {
        this.log('scoped backup card closed without an answer; treating as Not now')
        markScopeHandled(this.cfg, scope, 'closed')
        return false
      }
      this.log('scoped card failed: ' + errorText(error))
      if (answered) markScopeHandled(this.cfg, scope, 'error')
      return false
    } finally {
      this.abort.signal.removeEventListener('abort', stopOffer)
      this.pendingOfferAborts.delete(offerAbort)
    }
  }

  /**
   * Waterfall listener for tools/pre-execute. Runs BEFORE the mutating tool
   * body: during an improvement turn it creates the pre-change snapshot and
   * refuses targets without mandatory tests. Any failure returns a deny
   * decision so the edit never happens without a snapshot.
   */
  async onToolPreExecute(exec, next) {
    let decision = null
    try {
      decision = await this.beforeImprovementMutation(exec)
    } catch (error) {
      this.log('pre-execute improvement guard failed: ' + errorText(error))
      decision = {
        kind: 'deny',
        reason: 'DSH-Safety: не удалось создать/проверить pre-change снимок улучшения (' + errorText(error) + '); изменение не выполнено.',
      }
    }
    if (decision) return decision
    return next()
  }

  async beforeImprovementMutation(exec) {
    if (this.disposed || !exec || !exec.name || !exec.agent) return null
    const agent = exec.agent
    if (!isOfferAllowed(agent)) return null
    const sessionId = (agent.session && agent.session.id) || agent.id
    if (!sessionId) return null
    const s = this.sessions.get(sessionId)
    if (!s || s.phase !== 'improving' || !s.improvementSeen) return null
    const cwd = (agent.session && agent.session.cwd) || this.cfg.workspaceRoot
    const candidates = classifyImprovementCandidates(this.cfg, exec.name, exec.arguments, cwd)
    if (candidates.length === 0) return null
    if (s.improvementSealed) {
      return {
        kind: 'deny',
        reason: 'DSH-Safety: улучшение в этой сессии уже откатано после падения тестов; повторные правки плагинов и режимов запрещены. Зафиксируй урок в памяти/навыке и кратко отчитайся пользователю.',
      }
    }
    const targets = []
    for (const candidate of candidates) {
      if (!targets.some(item => item.key === candidate.target.key)) targets.push(candidate.target)
    }
    for (const target of targets) {
      const plan = await testPlanForTarget(target, this.cfg)
      if (plan.available) continue
      if (!s.improvementBlocked.has(target.key)) {
        s.improvementBlocked.set(target.key, { title: target.title, kind: target.kind, reason: plan.reason, at: nowIso() })
        this.log('improvement target blocked (no tests): ' + target.key + ' — ' + plan.reason)
      }
      return {
        kind: 'deny',
        reason: 'DSH-Safety: автоматические изменения «' + target.title + '» запрещены — у цели нет обязательных тестов (' + (plan.reason || 'npm test / npm run check не найдены') + '). Код не изменён. Зафиксируй находку в памяти/навыке и предложи пользователю добавить тест; обходные пути запрещены.',
      }
    }
    let snapshot = s.improvementSnapshot
    if (!snapshot) {
      snapshot = openPrechangeSnapshot(this.cfg, sessionId, targets[0])
      s.improvementSnapshot = snapshot
      this.log('pre-change snapshot opened before ' + exec.name + ': ' + snapshot.zipPath)
    }
    capturePrechangeFiles(this.cfg, snapshot, candidates)
    this.log('pre-change guard allowed ' + exec.name + ' (' + candidates.length + ' file(s), snapshot ' + snapshot.id + ')')
    return null
  }

  beginImprovementFinalization(agent, s) {
    if (s.improvementFinalizing) return
    s.improvementFinalizing = true
    this.runImprovementFinalization(agent, s)
      .catch(error => this.log('improvement finalization failed: ' + errorText(error)))
      .finally(() => { s.improvementFinalizing = false })
  }

  /**
   * After the retrospective turn: run the mandatory test gate, keep changes
   * on success, or restore the pre-change snapshot on failure. Runs in the
   * background so the turn itself is never blocked by long plugin tests.
   */
  async runImprovementFinalization(agent, s) {
    if (s.improvementSnapshot) {
      const snapshot = s.improvementSnapshot
      let result
      try {
        result = await verifyImprovementSnapshot(this.cfg, snapshot, { signal: this.abort.signal })
      } catch (error) {
        result = { ok: false, changedFiles: [], steps: [{ step: 'проверка тестов', ok: false, error: errorText(error) }] }
      }
      if (this.disposed) return
      if (!result.ok) {
        const rollback = rollbackPrechangeSnapshot(this.cfg, snapshot)
        markPrechangeStatus(this.cfg, snapshot, rollback.ok ? 'rolledBack' : 'rollbackFailed', {
          verification: { ok: result.ok, steps: result.steps, changedFiles: result.changedFiles },
          rollback: { ok: rollback.ok, restored: rollback.restored, removed: rollback.removed, errors: rollback.errors },
        })
        s.improvementSealed = true
        this.log('improvement rolled back (' + (rollback.ok ? 'ok' : 'failed') + '): ' + snapshot.id)
        this.notify(agent, buildRollbackReport(snapshot, result, rollback))
        return
      }
      markPrechangeStatus(this.cfg, snapshot, result.noChanges ? 'nochange' : 'verified', {
        verification: { ok: true, steps: result.steps, changedFiles: result.changedFiles },
      })
      this.log('improvement verification passed: ' + snapshot.id + ' files=' + result.changedFiles.length + ' steps=' + result.steps.length)
    }
    if (s.improvementBlocked.size > 0 && !s.improvementBlockedReported) {
      s.improvementBlockedReported = true
      this.notify(agent, buildBlockedReport(s.improvementBlocked))
    }
    this.startScopedBackupOffer(agent, s)
  }

  makeSafetyTool() {
    const runtime = this
    return {
      name: TOOL_NAME,
      host: 'independent',
      description: TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'backup', 'memory-backup', 'restore-stage2'],
            description: 'status checks pending changes, GitHub and memory vault without writing; backup runs the chosen manual mode; memory-backup runs the separate encrypted memory+secrets vault; restore-stage2 is only for a freshly stage-1-restored client.',
          },
          mode: {
            type: 'string',
            enum: ['full', 'local', 'github'],
            description: 'For action=backup: full (full local snapshot + full GitHub sync to РезервDSH, default), local only, or GitHub (РезервDSH) only.',
          },
          reason: {
            type: 'string',
            description: 'Short reason for the backup manifest/commit report; optional.',
          },
          keyFile: {
            type: 'string',
            description: 'For action=restore-stage2 only: optional path to the separate recovery key file (default <memoryKeyDir>/memory-vault.key). The key is never printed or uploaded.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
          },
          required: ['ok', 'message'],
          additionalProperties: false,
        },
        render(_args, value) {
          return [{ type: 'text', text: String((value && value.message) || '') }]
        },
      },
      async execute(args, exec) {
        const agent = exec && exec.agent
        if (agent && !isOfferAllowed(agent)) {
          return { ok: false, message: 'DSH-Safety доступен только в обычной верхнеуровневой сессии; субагенты и служебные сессии не запускают бэкапы.' }
        }
        const action = args && ['backup', 'memory-backup', 'restore-stage2'].includes(args.action) ? args.action : 'status'
        if (action === 'status') {
          try {
            await runtime.ensureBaseline()
            const report = await getStatusReport(runtime.cfg, { checkRemote: true })
            return { ok: Boolean(report.ok), message: report.message + '\n\n' + memoryVaultStatusReport(runtime.cfg) }
          } catch (error) {
            return { ok: false, message: 'DSH-Safety: не удалось получить статус — ' + errorText(error) }
          }
        }
        if (args && args.action === 'memory-backup') {
          const memoryMode = ['full', 'local', 'github'].includes(args.mode) ? args.mode : 'full'
          const memoryReason = (typeof args.reason === 'string' && args.reason.trim()) || 'DSH-Safety: запрос пользователя на бэкап памяти и секретов'
          const memoryStarted = runtime.startMemoryOperation(memoryMode, memoryReason, agent)
          if (!memoryStarted) return { ok: false, message: 'DSH-Safety: другая операция бэкапа/синхронизации уже выполняется. Дождись её завершения.' }
          return {
            ok: true,
            message: 'DSH-Safety: запущен отдельный зашифрованный бэкап памяти и секретов (режим ' + memoryMode + '). Это фоновая операция; по завершении плагин пришлёт результат отдельным сообщением. Не вызывай инструмент повторно до отчёта.',
          }
        }
        if (args && args.action === 'restore-stage2') {
          const stage2Started = runtime.startStage2Operation(agent, { keyFile: typeof args.keyFile === 'string' ? args.keyFile : '' })
          if (!stage2Started) return { ok: false, message: 'DSH-Safety: другая операция уже выполняется; повтори после её завершения.' }
          return {
            ok: true,
            message: 'DSH-Safety: готовлю этап 2 восстановления памяти и полного профиля. Дождись отдельного отчёта; не запускай повторно и не закрывай DSH до отчёта.',
          }
        }
        const mode = ['full', 'local', 'github'].includes(args && args.mode) ? args.mode : 'full'
        const reason = (args && typeof args.reason === 'string' && args.reason.trim()) || 'DSH-Safety: запрос пользователя через инструмент'
        const started = runtime.startOperation(mode, reason, agent)
        if (!started) {
          return { ok: false, message: 'DSH-Safety: другая операция бэкапа/синхронизации уже выполняется. Дождись её завершения.' }
        }
        const label = mode === 'full' ? 'полный локальный снимок + GitHub' : mode === 'local' ? 'полный локальный снимок' : 'полная GitHub-синхронизация'
        return {
          ok: true,
          message: 'DSH-Safety: запущено (' + label + '). Это фоновая операция; по завершении плагин пришлёт результат в эту сессию отдельным сообщением. Не вызывай инструмент повторно, пока не придёт результат.',
        }
      },
    }
  }

  makeImprovementTool() {
    const runtime = this
    return {
      name: IMPROVEMENT_TOOL_NAME,
      host: 'independent',
      description: IMPROVEMENT_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            result: { type: 'string', enum: ['pending', 'started', 'declined', 'skipped', 'unavailable', 'cancelled', 'failed'] },
            message: { type: 'string' },
          },
          required: ['result', 'message'],
        },
        render(_args, value) {
          return [{ type: 'text', text: String((value && value.message) || '') }]
        },
      },
      async execute(_args, exec) {
        const agent = exec && exec.agent
        if (!agent || typeof agent.followup !== 'function') {
          return { result: 'unavailable', message: 'Инструмент доступен только агенту с живой сессией; предложение не показано.' }
        }
        const session = agent.session
        const header = session && session.header
        if (!isOfferAllowed(header)) {
          return { result: 'unavailable', message: 'В субагентских и служебных сессиях улучшение сессии не предлагается.' }
        }
        const sessionId = (session && session.id) || agent.id
        if (!sessionId) {
          return { result: 'unavailable', message: 'Не удалось определить сессию агента; предложение не показано.' }
        }
        return runtime.startImprovementOffer(agent, runtime.sessionState(sessionId), 'tool')
      },
    }
  }

  dispose() {
    this.disposed = true
    this.abort.abort()
    for (const dispose of this.agentDisposers) {
      try { dispose() } catch {}
    }
    this.agentDisposers.clear()
    for (const s of this.sessions.values()) {
      const abort = s.improvementAbort
      s.improvementAbort = null
      if (abort) {
        try { abort.abort() } catch {}
      }
    }
    this.sessions.clear()
    this.pendingOfferAborts.clear()
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('dsh-safety: tools.register is required')
  }
  if (!ctx.userQuestions || typeof ctx.userQuestions.ask !== 'function') {
    throw new TypeError('dsh-safety: userQuestions.ask is required')
  }
  const cfg = loadConfig({ ...(config || {}), pluginDir: __dirname })
  const runtime = new SafetyRuntime(ctx, cfg)

  ctx.tools.register(runtime.makeSafetyTool())
  ctx.tools.register(runtime.makeImprovementTool())

  try {
    if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      const order = typeof ctx.systemPrompt.getSectionOrder === 'function'
        ? ctx.systemPrompt.getSectionOrder('TOOL_REPORT')
        : 2900
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order,
        text: SYSTEM_SECTION,
        interpolate: false,
      })
    }
  } catch (error) {
    runtime.log('system prompt section failed: ' + errorText(error))
  }

  const disposers = []
  const register = (name, handler, options) => {
    try {
      const dispose = ctx.on(name, handler, options)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      runtime.log('listener ' + name + ' not registered: ' + errorText(error))
    }
  }

  register('session/event', (session, event) => {
    if (!session || !event) return
    const s = runtime.sessionState(session.id)
    if (event.type === 'user/message') {
      const kind = event.data && event.data.source && event.data.source.kind
      if (kind === 'user') {
        runtime.cancelImprovementCard(s)
        s.phase = 'active'
        s.changedThisTask = false
        s.improvementSeen = false
        s.retroTurnPending = false
        s.improvementSnapshot = null
        s.improvementSealed = false
        s.improvementBlocked.clear()
        s.improvementBlockedReported = false
        runtime.noteActivity(session.id)
      } else if (kind === FOLLOWUP_SOURCE) {
        s.phase = 'improving'
        s.improvementSeen = true
        s.retroTurnPending = true
      }
    }
    if (event.type === 'workspace/changes') {
      s.changedThisTask = true
      // dsh-workspace-changes records the diff from its own turn-stopping hook.
      // If that event lands after our turn-stopping hook, offer from here; the
      // phase check makes both orders produce exactly one improvement card.
      if (runtime.cfg.autoOffer && s.agent && s.phase === 'active' && !s.improvementSeen) {
        runtime.startImprovementOffer(s.agent, s, 'workspace-changes')
      }
    }
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      const data = event.data || {}
      const cwd = session.cwd || (session.header && session.header.cwd) || runtime.cfg.workspaceRoot
      try {
        const candidates = extractCandidatePaths(data.name, data.arguments, cwd, runtime.cfg)
        for (const candidate of candidates) s.touched.add(candidate)
        // run_code/pwsh often only READ plugin paths in their source text. A real
        // changed turn is announced by workspace/changes; only explicit file
        // mutation tools may mark it early. This prevents false improvement cards
        // during read-only investigation.
        if (SESSION_MUTATION_TOOLS.has(data.name) && candidates.length > 0) s.changedThisTask = true
      } catch (error) {
        runtime.log('candidate extraction failed: ' + errorText(error))
      }
    }
  }, { global: true })

  register('tools/pre-execute', (exec, next) => runtime.onToolPreExecute(exec, next))

  register('session/disposed', session => {
    if (!session || !session.id) return
    const s = runtime.sessions.get(session.id)
    if (s) runtime.cancelImprovementCard(s)
    runtime.sessions.delete(session.id)
  }, { global: true })

  register('agent/created', payload => {
    const agent = payload && payload.agent
    runtime.attachAgent(agent)
  })

  const agents = ctx.agents
  if (agents && typeof agents.list === 'function') {
    for (const agent of agents.list()) runtime.attachAgent(agent)
  }

  runtime.baselineReady = runtime.ensureBaseline().catch(error => runtime.log('initial baseline failed: ' + errorText(error)))

  const cleanup = () => {
    runtime.dispose()
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch {}
    }
  }
  if (ctx.effect && typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup)
  }
  return cleanup
}
