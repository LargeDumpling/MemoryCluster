/**
 * Ysera — 记忆守护者（L1 确定性层）。
 *
 * 职责（v0.2 / G9）：统一由 Ysera 执行记忆的加减分与审阅决定，工作 Agent 不参与记忆管理。
 * - 识别用户消息中的显式信号（记忆 id/标题引用 + 反馈词/审阅决定词）→ 调 store 落库；
 * - 生命周期转换由 store.adjustScore 等自动完成（frozen/locked/deleted 等）；
 * - 全部操作写 _system/events.jsonl（审计）；
 * - L1 只处理**显式引用**：无 id/标题引用的模糊反馈（"你上次说的那个"）留给 L2 证据 Worker。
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
  positive: /有用|帮了忙|验证成功|实践成功|正确|有效|就是这个/,
  negative: /不对|错了|没用|无效|失败|别这样|纠正|不是这样/,
} as const

export interface YseraSignal {
  /** 引用的记忆 id（文本中解析出的候选）。 */
  reference: string
  kind: 'promote' | 'reject' | 'delete' | 'reset' | 'boost' | 'penalty'
}

/** 从用户文本中解析显式信号（纯函数，便于单测）。 */
export function parseYseraSignals(text: string): YseraSignal[] {
  if (PLUGIN_MARKERS.some((m) => text.includes(m))) return []
  const ids = [...new Set(text.match(ID_PATTERN)?.map((s) => s.toLowerCase()) ?? [])]
  if (ids.length === 0) return []
  const signals: YseraSignal[] = []
  for (const id of ids) {
    let kind: YseraSignal['kind'] | null = null
    if (KEYWORDS.promote.test(text)) kind = 'promote'
    else if (KEYWORDS.reject.test(text)) kind = 'reject'
    else if (KEYWORDS.delete.test(text)) kind = 'delete'
    else if (KEYWORDS.reset.test(text)) kind = 'reset'
    else if (FEEDBACK.positive.test(text)) kind = 'boost'
    else if (FEEDBACK.negative.test(text)) kind = 'penalty'
    if (kind) signals.push({ reference: id, kind })
  }
  return signals
}

/**
 * 执行 Ysera 动作。返回给用户的处理报告（null 表示无事可报）。
 * 失败项静默跳过并记日志，绝不抛错（fail-open 由调用方兜底）。
 */
export async function runYsera(ctx: Context, store: NoteStore, config: Config, userText: string): Promise<string | null> {
  if (!config.guardianEnabled || !store.configured) return null
  const signals = parseYseraSignals(userText)
  if (signals.length === 0) return null

  const reports: string[] = []
  const seen = new Set<string>()
  for (const signal of signals) {
    if (seen.has(signal.reference)) continue
    seen.add(signal.reference)
    try {
      const note = await store.getById(signal.reference)
      if (!note) {
        ctx.logger.warn('memory-cluster: Ysera 收到对不存在记忆的引用 %s', signal.reference)
        continue
      }
      const report = await applyOne(store, note, signal.kind)
      if (report) reports.push(report)
    } catch (error) {
      ctx.logger.warn('memory-cluster: Ysera 执行失败 %s: %o', signal.reference, error)
    }
  }
  if (reports.length === 0) return null
  return `<guardian-report>\n记忆守护者已处理你的记忆指令：\n${reports.map((r) => `- ${r}`).join('\n')}\n</guardian-report>`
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
