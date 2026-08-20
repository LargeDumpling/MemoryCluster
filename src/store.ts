/**
 * NoteStore：以 Obsidian Vault 为载体的记忆读写与检索。
 *
 * MVP 约定（对应 G7/项目设计）：
 * - 记忆库根目录 = `<vault>/AgentMemories/`，Note 平铺存放（type 用 YAML 区分）；
 * - `_system/` 为机器生成区，检索时跳过；
 * - 无 SQLite：规模在几百条 Note 时直接扫描文件即可（实测毫秒级）；
 * - 写入只产生 `candidate` 状态，审阅后由用户在 Obsidian 中改为 `active`。
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseNote, renderNote, type MemoryNote } from './note.js'

/** 检索打分时各字段的权重。 */
const FIELD_WEIGHTS: Array<[keyof MemoryNote, number]> = [
  ['title', 5],
  ['path', 4],
  ['body', 3],
  ['domain', 2],
]

/** 把查询文本拆成匹配单元：ASCII 词 + CJK 双字窗口。 */
function tokenize(query: string): string[] {
  const ascii: string[] = query.toLowerCase().match(/[a-z0-9_]+/g) ?? []
  const cjkSource = query.replace(/[^\u4e00-\u9fff\u3040-\u30ff]/g, '')
  const tokens: string[] = [...ascii]
  for (let i = 0; i + 1 < cjkSource.length; i++) {
    tokens.push(cjkSource.slice(i, i + 2))
  }
  return [...new Set(tokens)].filter((token) => token.length >= 2 || /^[a-z0-9_]+$/.test(token))
}

/** 单条 Note 与查询的相关性得分。 */
function score(note: MemoryNote, tokens: string[]): number {
  let total = 0
  for (const [field, weight] of FIELD_WEIGHTS) {
    const value = Array.isArray(note[field]) ? note[field].join(' ').toLowerCase() : String(note[field]).toLowerCase()
    for (const token of tokens) {
      if (value.includes(token)) total += weight
    }
  }
  return total
}

export interface SearchOptions {
  type?: string
  domain?: string
  /** true 时包含全部候选（含中低置信）；默认召回集合 = active + 高置信候选。 */
  includeCandidates?: boolean
  limit: number
}

export interface CreateInput {
  title: string
  type: string
  confidence: string
  domain: string[]
  path: string[]
  rule: string
  trigger: string
  action: string
  boundary: string
  evidence: string
}

export class NoteStore {
  constructor(readonly vaultPath: string) {}

  get memoryDir(): string {
    return join(this.vaultPath, 'AgentMemories')
  }

  get configured(): boolean {
    return this.vaultPath.trim() !== ''
  }

  /** 递归扫描记忆库中的全部 .md（跳过 _system 与隐藏文件）。 */
  async list(): Promise<MemoryNote[]> {
    const notes: MemoryNote[] = []
    const walk = async (dir: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return // 目录不存在视为空库
      }
      for (const entry of entries) {
        if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(full)
        } else if (entry.name.toLowerCase().endsWith('.md')) {
          try {
            const source = await readFile(full, 'utf8')
            notes.push(parseNote(source, relative(this.memoryDir, full).split(sep).join('/')))
          } catch {
            // 单文件读取失败不阻塞整个扫描
          }
        }
      }
    }
    await walk(this.memoryDir)
    return notes
  }

  /** 关键词检索：过滤 + 打分 + 排序 + 限量。 */
  async search(query: string, options: SearchOptions): Promise<MemoryNote[]> {
    const tokens = tokenize(query)
    const notes = await this.list()
    const scored = notes
      .filter((note) => {
        if (options.type && note.type !== options.type) return false
        if (options.domain && !note.domain.includes(options.domain)) return false
        // 分层召回（方案 A）：active 恒含；候选仅高置信默认放行，或显式放宽到全部候选
        if (note.status === 'active') return true
        if (note.status !== 'candidate') return false
        if (options.includeCandidates) return true
        return note.confidence === 'high'
      })
      .map((note) => ({ note, score: score(note, tokens) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, options.limit)
    return scored.map((entry) => entry.note)
  }

  /** 新建一篇候选记忆（status: candidate，等待用户审阅）。 */
  async create(input: CreateInput): Promise<MemoryNote> {
    const today = new Date().toISOString().slice(0, 10)
    const id = `mem-${today.replace(/-/g, '')}-${randomUUID().slice(0, 8)}`
    const markdown = renderNote({
      id,
      title: input.title,
      type: input.type,
      status: 'candidate',
      confidence: input.confidence,
      domain: input.domain.slice(0, 4),
      path: input.path.slice(0, 3),
      created: today,
      rule: input.rule,
      trigger: input.trigger,
      action: input.action,
      boundary: input.boundary,
      evidence: input.evidence,
    })
    await mkdir(this.memoryDir, { recursive: true })
    const file = `${id}.md`
    await writeFile(join(this.memoryDir, file), markdown, 'utf8')
    return parseNote(markdown, file)
  }
}
