/**
 * Memory Note 数据模型与 frontmatter 解析。
 *
 * 记忆库载体是 Obsidian Vault 中的原子 Markdown Note（见设计文档：
 * schema 字段 id/type/status/domain/path + 正文五段）。
 * 本模块只依赖 Node 内置能力，不引入 YAML 库——schema 的 frontmatter
 * 只用标量 + 行内数组两种形态，手写一个最小解析器即可。
 */

/** 允许的 Note 类型（封闭集合）。 */
export const NOTE_TYPES = [
  'evidence', 'fact', 'case', 'rule', 'procedure', 'decision', 'cluster',
] as const

/** 生命周期状态。 */
export const NOTE_STATUSES = [
  'candidate', 'active', 'superseded', 'archived', 'rejected',
] as const

export interface MemoryNote {
  /** 仓库内相对路径（稳定 id 即文件名）。 */
  file: string
  id: string
  title: string
  type: string
  status: string
  /** 证据强度：high=用户明确指令/可复现验证；medium/low=普通推断（默认）。 */
  confidence: string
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

/** 从 Markdown 全文解析出 MemoryNote。 */
export function parseNote(source: string, file: string): MemoryNote {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)
  const fm = fmMatch ? parseFrontmatter(fmMatch[1]) : {}
  const body = fmMatch ? source.slice(fmMatch[0].length).trim() : source
  const titleMatch = /^#\s+(.+)$/m.exec(body)
  return {
    file,
    id: fm.id ?? file.replace(/\.md$/i, ''),
    title: titleMatch ? titleMatch[1].trim() : fm.title ?? fm.id ?? file,
    type: fm.type ?? 'rule',
    status: fm.status ?? 'candidate',
    confidence: fm.confidence ?? 'medium',
    domain: fm.domain ? parseInlineArray(fm.domain) : [],
    path: fm.path ? parseInlineArray(fm.path) : [],
    created: fm.created ?? '',
    updated: fm.updated ?? '',
    body,
  }
}

/** 将结构化输入渲染为一篇 Memory Note 的 Markdown 全文。 */
export function renderNote(note: {
  id: string
  title: string
  type: string
  status: string
  confidence: string
  domain: string[]
  path: string[]
  created: string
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
confidence: ${note.confidence}
domain: ${yaml(note.domain)}
path: ${yaml(note.path)}
created: ${note.created}
updated: ${note.created}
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
