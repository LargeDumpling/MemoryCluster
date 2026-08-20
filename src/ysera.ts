/**
 * Ysera — 记忆守护者（L1 确定性层）。
 *
 * 职责（v0.2 / G9）：统一由 Ysera 执行记忆的加减分与审阅决定，工作 Agent 不参与记忆管理。
 * - 识别用户消息中的信号（记忆 id 引用 / 标题关键词唯一匹配 + 反馈词/审阅决定词）→ 调 store 落库；
 * - 信号解析前先**剥离引号内内容**：用户引用示例（“…”/「…」/‘’）不算真实反馈，避免误判；
 * - 生命周期转换由 store.adjustScore 等自动完成（frozen/locked/deleted 等）；
 * - 全部操作写 _system/events.jsonl（审计）；
 * - L1 只处理**可唯一确定**的引用：标题命中 0 条或多条时不动作；无关键词可循的模糊反馈
 *   （"你上次说的那个"）留给 L2 证据 Worker。
 *
 * 调用方：recall.ts 的 agent/pre-step 钩子（fail-open 包裹），在本轮模型调用前先执行，
 * 使分数更新立即影响本轮检索；执行结果以短报告注入决策消息，供工作 Agent 转达。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { NoteStore } from './store.js'
import type { Config } from './config.js'

/** 记忆 id 引用模式：mem-YYYYMMDD-xxxxxxxx。 */
const ID_PATTERN = /\bmem-\d{8}-[0-9a-f]{8}\b/gi

/** 我们自己的注入块标记：Ysera 绝不把插件注入文本当作反馈处理。 */
const PLUGIN_MARKERS = ['<memory-context>', '<standing-instructions>', '<guardian-report>']

/** 审阅决定词。 */
const KEYWORDS = {
  promote: /转\s*active|转正|通过|采纳|同意加入|加入(?:记忆|这条)/,
  reject: /拒绝|不采纳|否决|不要了/,
  delete: /删除|删掉|删了|移除/,
  reset: /重置|恢复/,
} as const

/** 反馈词。 */
const FEEDBACK = {
  positive: /有用|帮了忙|验证成功|实践成功|正确|有效|没问题|没毛病|没错|是对的|就是这个/,
  negative: /不对|错了|没用|无效|失败|有问题|别这样|纠正|不是这样/,
} as const

export interface YseraSignal {
  /** 引用的记忆 id（文本中解析出的候选）。 */
  reference: string
  kind: 'promote' | 'reject' | 'delete' | 'reset' | 'boost' | 'penalty'
}

/**
 * 剥离引号内内容：真实反馈一般不用引号包起来；引号里的内容多为引用/示例，不参与信号判定。
 */
export function stripQuoted(text: string): string {
  return text
    .replace(/「[^」]*」/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/‘[^’]*’/g, ' ')
    .replace(/"([^"\\]|\\.)*"/g, ' ')
    .replace(/'([^'\\]|\\.)*'/g, ' ')
}

/** 从文本中判定意图（决定词优先于反馈词）。 */
export function classifyIntent(text: string): YseraSignal['kind'] | null {
  if (KEYWORDS.promote.test(text)) return 'promote'
  if (KEYWORDS.reject.test(text)) return 'reject'
  if (KEYWORDS.delete.test(text)) return 'delete'
  if (KEYWORDS.reset.test(text)) return 'reset'
  if (FEEDBACK.positive.test(text)) return 'boost'
  if (FEEDBACK.negative.test(text)) return 'penalty'
  return null
}

/**
 * 从用户文本中解析显式信号（纯函数，便于单测）。
 * 规则：意图（反馈词/决定词）只看引号外——引号内的反馈词视为引用示例；
 * 引用（id）可在引号内——用户给关键词加引号强调是常见写法。
 */
export function parseYseraSignals(text: string): YseraSignal[] {
  if (PLUGIN_MARKERS.some((m) => text.includes(m))) return []
  const intentText = stripQuoted(text)
  const ids = [...new Set(text.match(ID_PATTERN)?.map((s) => s.toLowerCase()) ?? [])]
  if (ids.length === 0) return []
  const kind = classifyIntent(intentText)
  if (!kind) return []
  return ids.map((reference) => ({ reference, kind }))
}

/** 标题关键词：ASCII 词（≥2 字符）+ CJK 双字窗口。 */
function titleTokens(title: string): string[] {
  const ascii = title.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []
  const cjk = title.replace(/[^\u4e00-\u9fff]/g, '')
  const bigrams: string[] = []
  for (let i = 0; i + 1 < cjk.length; i++) bigrams.push(cjk.slice(i, i + 2))
  return [...new Set([...ascii, ...bigrams])]
}

/** 标题与用户文本的词元重叠数（去重后计数）。 */
function titleTokenOverlap(title: string, text: string): number {
  let count = 0
  for (const token of titleTokens(title)) {
    if (text.includes(token)) count += 1
  }
  return count
}

/**
 * 自然语言引用解析：按标题关键词匹配，**唯一最大重叠**者胜出。
 * - 引用文本用全文（含引号）：用户给关键词加引号强调是常见写法；
 * - 重叠数为 0 不匹配；多个标题并列最高分时视为歧义，不动作（不猜，留给 L2）。
 */
export function resolveTitleReferences(text: string, notes: Array<{ id: string; title: string }>): Array<{ id: string; title: string }> {
  if (text.trim().length < 2) return []
  const scored: Array<{ id: string; title: string; overlap: number }> = []
  for (const note of notes) {
    const overlap = titleTokenOverlap(note.title, text)
    if (overlap >= 1) scored.push({ id: note.id, title: note.title, overlap })
  }
  if (scored.length === 0) return []
  const best = Math.max(...scored.map((s) => s.overlap))
  const winners = scored.filter((s) => s.overlap === best)
  if (winners.length !== 1) return []
  return [{ id: winners[0].id, title: winners[0].title }]
}

/**
 * 执行 Ysera 动作。返回给用户的处理报告（null 表示无事可报）。
 * 失败项静默跳过并记日志，绝不抛错（fail-open 由调用方兜底）。
 */
export async function runYsera(ctx: Context, store: NoteStore, config: Config, userText: string): Promise<string | null> {
  if (!config.guardianEnabled || !store.configured) return null
  if (PLUGIN_MARKERS.some((m) => userText.includes(m))) return null

  // 1. id 引用信号
  const targets: Array<{ id: string; kind: YseraSignal['kind'] }> = parseYseraSignals(userText)
    .map((s) => ({ id: s.reference, kind: s.kind }))

  // 2. 无 id 时尝试自然语言（标题关键词唯一匹配）；意图只看引号外，纯提及不动作
  if (targets.length === 0) {
    const intentText = stripQuoted(userText)
    if (intentText.trim().length >= 2) {
      const kind = classifyIntent(intentText)
      if (kind) {
        const notes = await store.list()
        const matchable = notes.filter((n) => n.status === 'candidate' || n.status === 'active')
        const hits = resolveTitleReferences(userText, matchable.map((n) => ({ id: n.id, title: n.title })))
        for (const hit of hits) targets.push({ id: hit.id, kind })
      }
    }
  }
  if (targets.length === 0) return null

  const reports: string[] = []
  const seen = new Set<string>()
  for (const target of targets) {
    if (seen.has(target.id)) continue
    seen.add(target.id)
    try {
      const note = await store.getById(target.id)
      if (!note) {
        ctx.logger.warn('memory-cluster: Ysera 收到对不存在记忆的引用 %s', target.id)
        continue
      }
      const report = await applyOne(store, note, target.kind)
      if (report) reports.push(report)
    } catch (error) {
      ctx.logger.warn('memory-cluster: Ysera 执行失败 %s: %o', target.id, error)
    }
  }
  if (reports.length === 0) return null
  return `<guardian-report>\n已更新记忆库：\n${reports.map((r) => `- ${r}`).join('\n')}\n</guardian-report>`
}

/** 对单条记忆执行一个动作；返回人类可读结果，null 表示无需处理/无法处理。 */
async function applyOne(store: NoteStore, note: { id: string; title: string; type: string; status: string; frozen: boolean }, kind: YseraSignal['kind']): Promise<string | null> {
  const tag = `${note.id}「${note.title}」`
  const status = note.status

  if (note.type === 'standing') {
    return `${tag}：standing 规定无分数，不可加减分/审阅（如需修改请在 Obsidian 直接编辑）`
  }
  if (status === 'candidate' && note.frozen) {
    // 冻结候选：只能转 active / 拒绝
    if (kind === 'promote') {
      const updated = await store.promoteToActive(note.id)
      return `${tag} → 已转 active（分数重置为 ${updated.score}）`
    }
    if (kind === 'reject' || kind === 'delete') {
      await store.rejectCandidate(note.id)
      return `${tag} → 已拒绝（status=rejected，记录保留，不再召回）`
    }
    return `${tag}：已冻结待审，请用「转 active」或「拒绝」决定去留`
  }
  if (status === 'locked') {
    if (kind === 'delete') {
      await store.deleteLocked(note.id)
      return `${tag} → 已删除`
    }
    if (kind === 'reset') {
      const updated = await store.resetLocked(note.id)
      return `${tag} → 已重置回 active（分数 ${updated.score}）`
    }
    return `${tag}：已锁定待复核，请用「删除」或「重置」决定去留`
  }
  if (status === 'candidate' || status === 'active') {
    const delta = kind === 'boost' ? 1 : kind === 'penalty' ? -1 : null
    if (delta === null) return null
    const result = await store.adjustScore(note.id, delta, kind === 'boost' ? '用户肯定/实践验证' : '用户纠正/证据冲突', '用户消息中的显式反馈')
    if (result.transition === 'frozen') {
      return `${tag} → 分数 ${result.note.score}，已固化冻结，进入审阅清单`
    }
    if (result.transition === 'locked') {
      return `${tag} → 分数归零，已锁定待复核`
    }
    if (result.transition === 'deleted') {
      return `${tag} → 分数归零，已删除（事件日志留痕）`
    }
    return `${tag} → 分数 ${delta > 0 ? '+' : ''}${delta}，现为 ${result.note.score}`
  }
  return `${tag}：状态 ${status} 不支持该操作`
}
