/**
 * Ysera — 记忆守护者（操作应用层）。
 *
 * 判读（理解用户反馈属于哪条记忆、什么意图）由常驻子代理完成（见 ysera-agent.ts，
 * LLM 判断，取代此前的正则/引号启发式）；本模块负责确定性的**应用**部分：
 * - 解析子代理返回的操作清单 JSON（容错提取）；
 * - 逐条校验并应用（走 NoteStore 生命周期 + events.jsonl 审计）；
 * - 生成人类可读报告（中性、无角色扮演、无代号）。
 */
import type { NoteStore } from './store.js'

/** 可应用的操作类型（与 /memory-review 的决定词一一对应）。 */
export type OperationKind = 'boost' | 'penalty' | 'promote' | 'reject' | 'delete' | 'reset'

export interface MemoryOperation {
  id: string
  action: OperationKind
  reason: string
}

export interface JudgeResult {
  requestId: string
  isFeedback: boolean
  operations: MemoryOperation[]
}

/** 从子代理回复文本中提取 JSON 判读（容忍 Markdown 代码块围栏与前后缀）。 */
export function parseJudgeJson(text: string): JudgeResult | null {
  if (!text) return null
  let candidate = text.trim()
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(candidate)
  if (fence) candidate = fence[1].trim()
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1))
    if (typeof parsed !== 'object' || parsed === null) return null
    const obj = parsed as Record<string, unknown>
    const rawOps = Array.isArray(obj.operations) ? obj.operations : []
    const operations: MemoryOperation[] = rawOps
      .filter((op): op is Record<string, unknown> => typeof op === 'object' && op !== null)
      .filter((op) => typeof op.id === 'string' && typeof op.action === 'string')
      .map((op) => ({
        id: String(op.id),
        action: op.action as OperationKind,
        reason: String(op.reason ?? ''),
      }))
    return {
      requestId: String(obj.request_id ?? ''),
      isFeedback: obj.is_feedback !== false,
      operations,
    }
  } catch {
    return null
  }
}

/**
 * 应用单条操作；返回人类可读结果，null 表示无需处理/无法处理。
 * 生命周期转换由 store 自动完成（frozen/locked/deleted 等），全部写审计日志。
 */
export async function applyOperation(
  store: NoteStore,
  note: { id: string; title: string; type: string; status: string; frozen: boolean },
  kind: OperationKind,
): Promise<string | null> {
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
    const result = await store.adjustScore(note.id, delta, kind === 'boost' ? '用户肯定/实践验证' : '用户纠正/证据冲突', '记忆守护者判读结果')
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
