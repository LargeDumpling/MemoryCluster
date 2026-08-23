/**
 * L2 证据 Worker（四阶段闭环 ③：任务证据检查点）。
 *
 * 在每轮 turn 结束时，定期把该会话最近的对话片段交给 Merithra 子代理提炼候选记忆：
 * - 用户纠正 / 明确偏好、失败的命令或工具结果、可复现的环境事实、可复用的经验规则；
 * - 提炼结果以 candidate（source=agent，初始 3 分）直接落库，走既有审阅门与动态分数
 *   （真规律会因实践加分留下，假规律会因证伪减分淘汰）；
 * - 频率受控：每 evidenceEveryTurns 轮检查一次（默认 10），避免每轮烧 token；
 * - 全程 fail-open：任何异常只记日志；跳过所有子代理自身的回合。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NoteStore } from './store.js'
import type { Config } from './config.js'
import type { MerithraAgent } from './merithra-agent.js'

/** 每次提炼的最大消息条数上限（实测 p90 ≈255 条事件，取 200 留余量；工具结果仅失败项计入）。 */
const WINDOW_MAX_MESSAGES = 200
/** 证据状态（回合计数 + 增量窗口起点）持久化文件（机器区，重启不归零）。 */
const STATE_FILE = '_system/evidence-state.json'

/** 我们自己的注入块标记：窗口绝不收插件注入的内容（防自产自销/重复提炼）。 */
const PLUGIN_MARKERS = ['<memory-context>', '<standing-instructions>', '<guardian-report>']

/** 只提取内容块中的纯文本（跳过 tool-call 参数、reasoning 等噪音）。 */
function textOnly(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((c) => c && typeof c === 'object' && (c as { type?: string }).type === 'text')
    .map((c) => (c as { text?: string }).text ?? '')
    .join('')
}

/** P2：用户纠正特征（命中即触发即时提取）。 */
const CORRECTION_RE = /(?:不对|错了|别这样|纠正|应该改|不是这样|不该|不应该|不要这样|别那么做|说错了|理解错了|搞错了|改一下|修正)/

/** 标题分词（ASCII 词 + CJK 双字窗口）。 */
function titleTokens(title: string): Set<string> {
  const ascii = title.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []
  const cjk = title.replace(/[^\u4e00-\u9fff]/g, '')
  const bigrams: string[] = []
  for (let i = 0; i + 1 < cjk.length; i++) bigrams.push(cjk.slice(i, i + 2))
  return new Set([...ascii, ...bigrams])
}

/** 标题相似度：重叠词元 / 较小标题词元数（P1 去重阈值 0.5）。 */
export function titleSimilarity(a: string, b: string): number {
  const ta = titleTokens(a)
  const tb = titleTokens(b)
  if (ta.size === 0 || tb.size === 0) return 0
  let overlap = 0
  for (const t of ta) if (tb.has(t)) overlap++
  return overlap / Math.min(ta.size, tb.size)
}

/** P1 去重相似度阈值。 */
export const DEDUP_THRESHOLD = 0.5

/** 工具结果失败特征（error 字段缺失时按文本兜底判断）。 */
const TOOL_FAILURE_RE = /error|fail|denied|permission|not found|exception|EACCES|EPERM|ENOENT|exit code [1-9]|command not found|cannot|unable|不存在|失败|拒绝|超时|无法/i

/** 是否值得收录的工具结果：只有带失败信息的才算证据（成功结果由助手消息概括，不进窗口）。 */
function isFailureToolResult(ev: { data?: unknown }): boolean {
  const d = (ev.data ?? {}) as { error?: { name?: string; code?: string }; message?: { content?: unknown } }
  if (d.error && (d.error.name || d.error.code)) return true
  const text = textOnly(d.message?.content)
  return TOOL_FAILURE_RE.test(text)
}

interface RecentText {
  text: string
  userCount: number
  /** 本窗口最后一条消息的 seq（供下次增量窗口记录）。 */
  lastSeq: number
}

function messageLabel(type: string): string {
  return type === 'user/message' ? '用户' : type === 'assistant/message' ? '助手' : '工具结果'
}

/**
 * 提取窗口内消息：自上次检查以来（seq > sinceSeq）的全部消息；首次（无 sinceSeq）取最近 N 条。
 * 与"每 evidenceEveryTurns 轮检查一次"严格对应——窗口正好覆盖两次检查之间的全部对话。
 */
export function extractMessagesSince(events: Array<{ seq?: number; type: string }>, sinceSeq: number | undefined, max: number): RecentText {
  const candidate: Array<{ seq: number; type: string; text: string }> = []
  let lastSeq = 0
  for (const ev of events) {
    const seq = ev.seq ?? 0
    if (seq > lastSeq) lastSeq = seq
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message' && ev.type !== 'tool/result') continue
    if (ev.type === 'tool/result' && !isFailureToolResult(ev as { data?: unknown })) continue
    // 只取内容块里的纯文本（跳过 tool-call 参数等噪音）
    const d = (ev as { data?: { content?: unknown; message?: { content?: unknown } } }).data ?? {}
    const content = ev.type === 'user/message' ? d.content : d.message?.content
    const raw = textOnly(content)
    if (raw.trim() === '') continue
    // 问题 A：跳过插件注入块（<memory-context> 等），防自产自销
    if (PLUGIN_MARKERS.some((m) => raw.includes(m))) continue
    candidate.push({ seq, type: ev.type, text: raw.trim().slice(0, 500) })
  }
  let chosen = sinceSeq === undefined ? candidate.slice(-max) : candidate.filter((c) => c.seq > sinceSeq)
  if (chosen.length > max) chosen = chosen.slice(-max)
  const parts = chosen.map((c) => `${messageLabel(c.type)}：${c.text}`)
  const userCount = chosen.filter((c) => c.type === 'user/message').length
  return { text: parts.join('\n---\n'), userCount, lastSeq }
}

interface EvidenceState {
  counters: Record<string, number>
  lastSeqs: Record<string, number>
}

export function registerEvidence(ctx: Context, store: NoteStore, config: Config, merithraAgent: MerithraAgent): void {
  /** agentId -> 距上次检查的回合计数。 */
  const counters = new Map<string, number>()
  /** agentId -> 上次检查时的最后事件 seq（增量窗口起点）。 */
  const lastSeqs = new Map<string, number>()
  /** agentId -> 最近一次纠正触发的回合（冷却用）。 */
  const lastCorrectionTurns = new Map<string, number>()
  /** agentId -> 最新用户消息文本（P2 纠正检测；session/event 订阅维护，零扫描）。 */
  const lastUserTexts = new Map<string, string>()

  // 启动加载持久化状态（重启不归零）
  void (async () => {
    if (!store.configured) return
    try {
      const raw = await readFile(join(store.memoryDir, STATE_FILE), 'utf8')
      const state = JSON.parse(raw) as EvidenceState
      for (const [k, v] of Object.entries(state.counters ?? {})) counters.set(k, v)
      for (const [k, v] of Object.entries(state.lastSeqs ?? {})) lastSeqs.set(k, v)
    } catch {
      // 无状态文件 = 首次运行
    }
  })()

  /** 防抖持久化状态。 */
  let saveTimer: NodeJS.Timeout | null = null
  const persistState = (): void => {
    if (!store.configured) return
    if (saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      const state: EvidenceState = { counters: {}, lastSeqs: {} }
      for (const [k, v] of counters) state.counters[k] = v
      for (const [k, v] of lastSeqs) state.lastSeqs[k] = v
      void (async () => {
        try {
          const file = join(store.memoryDir, STATE_FILE)
          await mkdir(join(store.memoryDir, '_system'), { recursive: true })
          await writeFile(file, JSON.stringify(state, null, 2), 'utf8')
        } catch {
          // 状态持久化失败不影响主流程
        }
      })()
    }, 200)
  }

  // P2：实时记录最新用户消息文本（供纠正检测，零扫描）
  ctx.on('session/event', (session: { id?: unknown }, event: { type?: string }) => {
    if (event.type !== 'user/message') return
    const sessionId = String(session?.id ?? '')
    if (!sessionId) return
    try {
      const d = (event as { data?: { content?: unknown } }).data ?? {}
      const text = textOnly(d.content)
      if (text.trim()) lastUserTexts.set(sessionId, text)
    } catch {
      // 忽略解析失败
    }
  })

  ctx.on('agent/turn-stopping', async (payload: { agent: { id: string }; turn: number }) => {
    if (!config.evidenceEnabled || !store.configured) return
    const agentId = payload.agent?.id
    if (!agentId) return
    if (merithraAgent.isChild(agentId)) return // 跳过子代理自身的回合

    const count = (counters.get(agentId) ?? 0) + 1
    counters.set(agentId, count)
    let trigger = count >= config.evidenceEveryTurns
    if (trigger) counters.set(agentId, 0)
    // P2：纠正即时触发（含纠正特征 + 冷却已过 → 立即提炼，不等周期）
    if (!trigger && config.evidenceCorrectionTrigger) {
      const userText = lastUserTexts.get(agentId) ?? ''
      const lastCorrection = lastCorrectionTurns.get(agentId) ?? -999
      if (CORRECTION_RE.test(userText) && payload.turn - lastCorrection >= config.correctionCooldownTurns) {
        trigger = true
        lastCorrectionTurns.set(agentId, payload.turn)
      }
    }
    persistState()
    if (!trigger) return

    try {
      const snapshot = await ctx.sessionQuery.readSession(agentId as never)
      const events = snapshot.events as Array<{ seq?: number; type: string }>
      // 窗口 = 自上次检查以来的全部消息（首次退化为最近 WINDOW_MAX_MESSAGES 条）
      const recent = extractMessagesSince(events, lastSeqs.get(agentId), WINDOW_MAX_MESSAGES)
      if (recent.userCount === 0) {
        // 无用户消息也要推进窗口，避免同一段空窗口反复读取
        lastSeqs.set(agentId, recent.lastSeq)
        persistState()
        return
      }

      // 先提取判读，**成功（或明确失败）后才推进 lastSeq**：崩溃/重启时窗口保持未消费，下次检查点重试（at-least-once）
      const { candidates, usageObservations } = await merithraAgent.extractEvidence(payload.agent as unknown as Agent, recent.text)
      lastSeqs.set(agentId, recent.lastSeq)
      persistState()
      // 使用观察：helpful/unhelpful 落 usage 日志（neutral 无信号，跳过）；id 需真实存在
      for (const obs of usageObservations) {
        if (obs.verdict === 'neutral') continue
        const exists = await store.getById(obs.id)
        if (!exists) continue
        void store.logUsage(obs.verdict, obs.id, agentId)
      }
      let created = 0
      let reiterated = 0
      const existingNotes = await store.list()
      for (const candidate of candidates) {
        // P1/P4：入库前去重/整合——标题相似则不新建，记 reiterate 强化信号
        if (config.evidenceDedup) {
          const match = existingNotes.find((n) =>
            n.type !== 'standing' && (n.status === 'candidate' || n.status === 'active')
            && titleSimilarity(candidate.title, n.title) >= DEDUP_THRESHOLD)
          if (match) {
            void store.logUsage('reiterate', match.id, agentId)
            reiterated += 1
            continue
          }
          const deadMatch = existingNotes.find((n) =>
            n.type !== 'standing' && (n.status === 'rejected' || n.status === 'superseded' || n.status === 'archived')
            && titleSimilarity(candidate.title, n.title) >= DEDUP_THRESHOLD)
          if (deadMatch) {
            // 用户明确拒过/已淘汰的内容不自动复活
            ctx.logger.info('memory-cluster: 候选与已淘汰记忆相似，跳过重建 %s', candidate.title)
            continue
          }
        }
        try {
          await store.create({
            title: candidate.title,
            type: candidate.type,
            source: 'agent',
            rule: candidate.rule,
            trigger: candidate.trigger,
            action: candidate.action,
            boundary: candidate.boundary,
            evidence: candidate.evidence,
            domain: [],
            path: [],
          })
          created += 1
        } catch (error) {
          ctx.logger.warn('memory-cluster: 证据候选落库失败: %o', error)
        }
      }
      if (created > 0 || reiterated > 0) {
        ctx.logger.info('memory-cluster: 证据 Worker 提炼 %d 条候选（去重强化 %d 条）session=%s', created, reiterated, agentId)
      }
    } catch (error) {
      ctx.logger.warn('memory-cluster: 证据检查点失败: %o', error)
    }
  })
}
