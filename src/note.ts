/**
 * Memory Note 数据模型与 frontmatter 解析。
 *
 * v0.2 模型（G9）：
 * - 记忆分两类：规定（type: standing，仅用户写入 _standing/，无分数）与规律（动态分数）。
 * - 规律类置信度改为 1~9 动态数字（source 决定初始分：user=5 / agent=3），
 *   实践成功 +1 / 失败 -1；到 10 冻结（frozen）待人工审核；到 0 删除。
 * - Active 记忆初始 20 分，同样实践 ±1；降到 0 时锁定（locked）待用户决定删除/重置。
 * - 兼容旧格式：confidence: high/medium/low 自动映射为 score 5/3/2。
 *
 * 本模块只依赖 Node 内置能力，不引入 YAML 库——schema 的 frontmatter
 * 只用标量 + 行内数组两种形态，手写一个最小解析器即可。
 */

/** 允许的 Note 类型（封闭集合）。standing = 规定/禁令层（仅用户写，见 _standing/）。 */
export const NOTE_TYPES = [
  'evidence', 'fact', 'case', 'rule', 'procedure', 'decision', 'cluster', 'standing',
] as const

/** 生命周期状态。locked = active 分数归零后的待复核锁定态。 */
export const NOTE_STATUSES = [
  'candidate', 'active', 'locked', 'superseded', 'archived', 'rejected',
] as const

/** 分数来源（决定候选初始分）：user=用户明确指令(5)，agent=Agent 发现/提议(3)。 */
export const SCORE_SOURCES = ['user', 'agent'] as const

/** 候选分数初始值。 */
export const INITIAL_SCORE = { user: 5, agent: 3 } as const

/** 候选记忆固化阈值：分数达到该值则冻结，进入审阅清单等待人工审核。 */
export const FREEZE_SCORE = 10

/** 候选记忆删除阈值：分数降到该值直接删除（事件日志留痕）。 */
export const DELETE_SCORE = 0

/** active 记忆初始分数（已审阅，起点高）。 */
export const ACTIVE_INITIAL_SCORE = 20

/** active 记忆锁定阈值：降到该值锁定为待复核状态。 */
export const LOCK_SCORE = 0

/** 旧 confidence 字段到数字分数的兼容映射。 */
export const CONFIDENCE_TO_SCORE: Record<string, number> = {
  high: 5,
  medium: 3,
  low: 2,
}

export interface MemoryNote {
  /** 仓库内相对路径（稳定 id 即文件名）。 */
  file: string
  id: string
  title: string
  type: string
  status: string
  /** 动态置信度（1~9 候选；active 初始 20）。standing 无分数。 */
  score: number
  /** 来源：user=用户明确指令；agent=Agent 发现/提议。 */
  source: string
  /** 候选达到 FREEZE_SCORE 后冻结（不再随实践变化），等待人工审核。 */
  frozen: boolean
  /** 最近一次分数调整时间（ISO），无调整则为空。 */
  lastAdjusted: string
  /** 聚类专属：子记忆稳定 ID 列表（type=cluster 时有效）。 */
  children: string[]
  /** 聚类专属：创建时各子记忆正文的 hash（陈旧校验用）。 */
  childrenHash: string[]
  /** 聚类派生标记（运行时计算，不落盘）：hash 不匹配 → 可能过时。 */
  staleCluster?: boolean
  /** 聚类派生标记（运行时计算，不落盘）：部分子记忆已失效。 */
  clusterLost?: boolean
  domain: string[]
  /** 关键词路径，范围由大至小，≤3 段。 */
  path: string[]
  created: string
  updated: string
  /** 正文五段（正文直接取纯文本，不做结构化解析）。 */
  body: string
}

/** 解析单个标量行内数组值，如 `[a, b, "c d"]`。 */
function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().replace(/^\[|\]$/g, '')
  if (inner.trim() === '') return []
  const items: string[] = []
  let current = ''
  let inQuote = false
  for (const ch of inner) {
    if (ch === '"') {
      inQuote = !inQuote
    } else if (ch === ',' && !inQuote) {
      items.push(current.trim().replace(/^"|"$/g, ''))
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim() !== '') items.push(current.trim().replace(/^"|"$/g, ''))
  return items.filter(Boolean)
}

/** 解析 frontmatter 键值对；返回原始键值表。 */
function parseFrontmatter(source: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of source.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const idx = line.indexOf(':')
    if (idx === -1) continue
    const key = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    if (key === '') continue
    result[key] = value.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
  }
  return result
}

/** 从旧 confidence 或缺失字段推导分数（兼容迁移）。 */
export function deriveScore(fm: Record<string, string>): number {
  if (fm.score !== undefined) {
    const parsed = Number(fm.score)
    if (Number.isFinite(parsed)) return parsed
  }
  const mapped = CONFIDENCE_TO_SCORE[fm.confidence ?? '']
  if (mapped !== undefined) return mapped
  return INITIAL_SCORE.agent
}

/** 从 Markdown 全文解析出 MemoryNote。 */
export function parseNote(source: string, file: string): MemoryNote {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)
  const fm = fmMatch ? parseFrontmatter(fmMatch[1]) : {}
  const body = fmMatch ? source.slice(fmMatch[0].length).trim() : source
  const titleMatch = /^#\s+(.+)$/m.exec(body)
  const type = fm.type ?? 'rule'
  return {
    file,
    id: fm.id ?? file.replace(/\.md$/i, ''),
    title: titleMatch ? titleMatch[1].trim() : fm.title ?? fm.id ?? file,
    type,
    status: fm.status ?? 'candidate',
    score: type === 'standing' ? 0 : deriveScore(fm),
    source: fm.source === 'user' ? 'user' : 'agent',
    frozen: fm.frozen === 'true',
    lastAdjusted: fm.lastAdjusted ?? '',
    children: fm.children ? parseInlineArray(fm.children) : [],
    childrenHash: fm.children_hash ? parseInlineArray(fm.children_hash) : [],
    domain: fm.domain ? parseInlineArray(fm.domain) : [],
    path: fm.path ? parseInlineArray(fm.path) : [],
    created: fm.created ?? '',
    updated: fm.updated ?? '',
    body,
  }
}

/** 将结构化输入渲染为一篇规律类 Memory Note 的 Markdown 全文（standing 由用户手写）。 */
export function renderNote(note: {
  id: string
  title: string
  type: string
  status: string
  score: number
  source: string
  frozen: boolean
  domain: string[]
  path: string[]
  created: string
  lastAdjusted: string
  children?: string[]
  childrenHash?: string[]
  rule: string
  trigger: string
  action: string
  boundary: string
  evidence: string
}): string {
  const yaml = (values: string[]) => (values.length > 0 ? `[${values.map((v) => `"${v.replace(/"/g, '""')}"`).join(', ')}]` : '[]')
  return `---
id: "${note.id}"
title: "${note.title.replace(/"/g, '""')}"
type: ${note.type}
status: ${note.status}
score: ${note.score}
source: ${note.source}
frozen: ${note.frozen}
domain: ${yaml(note.domain)}
path: ${yaml(note.path)}
created: ${note.created}
updated: ${note.created}
lastAdjusted: ${note.lastAdjusted}
children: ${yaml(note.children ?? [])}
children_hash: ${yaml(note.childrenHash ?? [])}
---

# ${note.title}

## 规则

${note.rule.trim()}

## 触发条件

${note.trigger.trim()}

## 行动

${note.action.trim()}

## 边界 / 反例

${note.boundary.trim() || '（暂无）'}

## 证据

${note.evidence.trim() || '（暂无）'}
`
}
