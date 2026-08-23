/**
 * NoteStore：以 Obsidian Vault 为载体的记忆读写与检索。
 *
 * v0.2 模型（G9）：
 * - 普通记忆（规律）平铺在 `<vault>/AgentMemories/`，动态分数驱动召回与生命周期；
 * - 规定（standing）在 `AgentMemories/_standing/`，由 listStanding() 单独读取
 *   （现有 list() 的 `_` 前缀规则天然排除它，无需改扫描）；
 * - `_system/` 为机器生成区（事件日志、缓存），检索跳过；
 * - 写入只产生 `candidate`，分数由 Ysera 守护者按实践结果调整；
 * - 所有分数/状态变化写 `_system/events.jsonl`（append-only，审计与 P4 事件日志种子）。
 */
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  parseNote,
  renderNote,
  type MemoryNote,
  INITIAL_SCORE,
  FREEZE_SCORE,
  DELETE_SCORE,
  ACTIVE_INITIAL_SCORE,
} from './note.js'

/** 检索打分时各字段的权重。 */
const FIELD_WEIGHTS: Array<[keyof MemoryNote, number]> = [
  ['title', 5],
  ['path', 4],
  ['body', 3],
  ['domain', 2],
]

/** 动态分数在最终排序中的加成系数（相关性得分 + score * 系数）。 */
const SCORE_BOOST = 1

/** 正文内容 hash（聚类陈旧校验用；djb2，非加密）。 */
export function hashBody(body: string): string {
  let h = 5381
  for (let i = 0; i < body.length; i++) {
    h = ((h * 33) ^ body.charCodeAt(i)) >>> 0
  }
  return h.toString(16)
}

/** 聚类分数 = 存活子节点分数的均方根（RMS）；无存活子节点返回 0。 */
export function rmsScore(scores: number[]): number {
  if (scores.length === 0) return 0
  const sum = scores.reduce((acc, s) => acc + s * s, 0)
  return Math.round(Math.sqrt(sum / scores.length) * 10) / 10
}

/** 派生聚类分数与标记：按子节点实时计算（不落库、不单独调整）。 */
function deriveCluster(note: MemoryNote, all: MemoryNote[]): MemoryNote {
  if (note.type !== 'cluster') return note
  const children = note.children
    .map((id) => all.find((n) => n.id === id))
    .filter((n): n is MemoryNote => n !== undefined)
  const surviving = children.filter((n) => n.status === 'candidate' || n.status === 'active' || n.status === 'locked')
  const lost = children.filter((n) => !surviving.includes(n))
  const stale = note.childrenHash.length !== surviving.length
    || note.children.some((id, i) => {
      const child = all.find((n) => n.id === id)
      if (!child) return true
      const stored = note.childrenHash[i]
      return stored !== undefined && stored !== hashBody(child.body)
    })
  return {
    ...note,
    score: rmsScore(surviving.map((n) => n.score)),
    staleCluster: stale,
    clusterLost: lost.length > 0,
  }
}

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
function relevance(note: MemoryNote, tokens: string[]): number {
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
  limit: number
}

export interface CreateInput {
  title: string
  type: string
  source: 'user' | 'agent'
  /** 聚类专属：子记忆 ID 列表（type=cluster 时必填，其余类型忽略）。 */
  children?: string[]
  domain: string[]
  path: string[]
  rule: string
  trigger: string
  action: string
  boundary: string
  evidence: string
}

/** 审阅清单：frozen 候选（等转 active/reject）+ locked 候选（等删除/重置）。 */
export interface ReviewQueue {
  frozen: MemoryNote[]
  locked: MemoryNote[]
}

/** 在 frontmatter 块内替换/补插键值（保留其余内容不变）。 */
function patchFrontmatter(source: string, patch: Record<string, string | number | boolean>): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)
  if (!match) {
    // 无 frontmatter：在最前面补一个（理论不应发生）
    const lines = Object.entries(patch).map(([k, v]) => `${k}: ${String(v)}`)
    return `---\n${lines.join('\n')}\n---\n\n${source}`
  }
  const fm = match[1]
  const lines = fm.split('\n')
  const seen = new Set<string>()
  const updated = lines.map((line) => {
    const idx = line.indexOf(':')
    if (idx === -1) return line
    const key = line.slice(0, idx).trim()
    if (key in patch) {
      seen.add(key)
      return `${key}: ${String(patch[key])}`
    }
    return line
  })
  for (const [key, value] of Object.entries(patch)) {
    if (!seen.has(key)) updated.push(`${key}: ${String(value)}`)
  }
  return `---\n${updated.join('\n')}\n---${source.slice(match[0].length)}`
}

export class NoteStore {
  constructor(readonly vaultPath: string) {}

  get memoryDir(): string {
    return join(this.vaultPath, 'AgentMemories')
  }

  get standingDir(): string {
    return join(this.memoryDir, '_standing')
  }

  get configured(): boolean {
    return this.vaultPath.trim() !== ''
  }

  /** 递归扫描普通记忆（规律）——跳过 `_`/`.` 开头的目录与文件（含 _system、_standing）。 */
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
    return notes.map((note) => deriveCluster(note, notes))
  }

  /** 单独读取规定层（standing）：只扫 `_standing/` 顶层 .md，位置即语义。 */
  async listStanding(): Promise<MemoryNote[]> {
    const notes: MemoryNote[] = []
    let entries
    try {
      entries = await readdir(this.standingDir, { withFileTypes: true })
    } catch {
      return notes // 目录不存在视为无禁令
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md') || entry.isDirectory()) continue
      try {
        const source = await readFile(join(this.standingDir, entry.name), 'utf8')
        const note = parseNote(source, `_standing/${entry.name}`)
        // 位置即语义：强制 standing 类型，不受 frontmatter 拼写影响
        notes.push({ ...note, type: 'standing' })
      } catch {
        // 单文件读取失败跳过
      }
    }
    // 稳定排序：按文件名字典序，保证注入顺序可复现
    return notes.sort((a, b) => (a.file < b.file ? -1 : 1))
  }

  /** 关键词检索：过滤 + 打分（相关性 + 分数加权）+ 排序 + 限量。 */
  async search(query: string, options: SearchOptions): Promise<MemoryNote[]> {
    const tokens = tokenize(query)
    const notes = await this.list()
    const scored = notes
      .filter((note) => {
        if (options.type && note.type !== options.type) return false
        if (options.domain && !note.domain.includes(options.domain)) return false
        // 召回集合：candidate 与 active 都参与（未审阅带标注，由渲染层区分）；
        // locked/superseded/archived/rejected 不参与；standing 不在普通池。
        return note.status === 'candidate' || note.status === 'active'
      })
      .map((note) => ({ note, total: relevance(note, tokens) + note.score * SCORE_BOOST }))
      .filter((entry) => entry.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, options.limit)
    return scored.map((entry) => entry.note)
  }

  /** 审阅清单：frozen 候选（分数固化等转 active/reject）+ locked 候选（等删除/重置）。 */
  async reviewQueue(): Promise<ReviewQueue> {
    const notes = await this.list()
    return {
      frozen: notes
        .filter((n) => n.status === 'candidate' && n.frozen)
        .sort((a, b) => b.score - a.score),
      locked: notes
        .filter((n) => n.status === 'locked')
        .sort((a, b) => (a.updated < b.updated ? 1 : -1)),
    }
  }

  /** 新建一篇候选记忆：source 决定初始分数（user=5 / agent=3），永不冻结。 */
  async create(input: CreateInput): Promise<MemoryNote> {
    const today = new Date().toISOString().slice(0, 10)
    const id = `mem-${today.replace(/-/g, '')}-${randomUUID().slice(0, 8)}`
    // cluster 专属：校验子节点存在且非 standing/cluster，自动计算 children_hash
    let children: string[] = []
    let childrenHash: string[] = []
    if (input.type === 'cluster') {
      const ids = input.children ?? []
      if (ids.length < 2) throw new Error('聚类需要至少 2 个子记忆（children）。')
      const all = await this.list()
      for (const childId of ids) {
        const child = all.find((n) => n.id === childId)
        if (!child) throw new Error(`子记忆不存在：${childId}`)
        if (child.type === 'standing' || child.type === 'cluster') throw new Error(`子记忆不能是 standing 或 cluster：${childId}`)
        childrenHash.push(hashBody(child.body))
      }
      children = ids
    }
    const score = INITIAL_SCORE[input.source]
    const markdown = renderNote({
      id,
      title: input.title,
      type: input.type,
      status: 'candidate',
      score,
      source: input.source,
      frozen: false,
      domain: input.domain.slice(0, 4),
      path: input.path.slice(0, 3),
      created: today,
      lastAdjusted: '',
      children,
      childrenHash,
      rule: input.rule,
      trigger: input.trigger,
      action: input.action,
      boundary: input.boundary,
      evidence: input.evidence,
    })
    await mkdir(this.memoryDir, { recursive: true })
    const file = `${id}.md`
    await writeFile(join(this.memoryDir, file), markdown, 'utf8')
    await this.logEvent({ type: 'create', id, title: input.title, source: input.source, score, status: 'candidate' })
    return parseNote(markdown, file)
  }

  /** 按 id 查找一条普通记忆。 */
  async getById(id: string): Promise<MemoryNote | null> {
    const notes = await this.list()
    return notes.find((n) => n.id === id) ?? null
  }

  /**
   * 调整规律记忆分数（仅 Ysera 守护者调用）。
   * 生命周期副作用：
   * - candidate 分数达到 FREEZE_SCORE → 冻结（frozen=true），进入审阅清单；
   * - candidate 分数降到 DELETE_SCORE → 删除文件（事件日志留痕）；
   * - active 分数降到 LOCK_SCORE → 状态转 locked，进入审阅清单。
   * frozen 的候选不再接受分数调整（人工审核决定去留）。
   */
  async adjustScore(id: string, delta: 1 | -1, reason: string, evidence: string): Promise<{ note: MemoryNote; transition: string | null }> {
    const note = await this.getById(id)
    if (!note) throw new Error(`记忆不存在：${id}`)
    if (note.type === 'standing') throw new Error(`standing 规定（${id}）无分数，不可调整`)
    if (note.type === 'cluster') throw new Error(`聚类（${id}）分数由子节点 RMS 派生，请调整其子节点而非聚类本身`)
    if (note.status !== 'candidate' && note.status !== 'active') {
      throw new Error(`记忆 ${id} 状态为 ${note.status}，不可调整分数`)
    }
    if (note.frozen) throw new Error(`记忆 ${id} 已冻结（分数固化），请通过 /memory-review 人工审核决定去留`)

    const nextScore = note.score + delta
    const file = join(this.memoryDir, note.file)
    const now = new Date().toISOString()
    const patch: Record<string, string | number | boolean> = {
      score: nextScore,
      lastAdjusted: now,
      updated: now.slice(0, 10),
    }

    let transition: string | null = null
    if (note.status === 'candidate' && nextScore >= FREEZE_SCORE) {
      patch.frozen = true
      transition = 'frozen'
    } else if (note.status === 'candidate' && nextScore <= DELETE_SCORE) {
      await unlink(file)
      await this.logEvent({ type: 'deleted', id, score: nextScore, reason, evidence, source: 'guardian' })
      return { note: { ...note, score: nextScore }, transition: 'deleted' }
    } else if (note.status === 'active' && nextScore <= 0) {
      patch.status = 'locked'
      transition = 'locked'
    }

    const source = await readFile(file, 'utf8')
    await writeFile(file, patchFrontmatter(source, patch), 'utf8')
    await this.logEvent({ type: 'adjust', id, delta, from: note.score, to: nextScore, reason, evidence, source: 'guardian' })
    if (transition) {
      await this.logEvent({ type: transition, id, score: nextScore, reason, evidence })
    }
    const updated = await this.getById(id)
    return { note: updated ?? { ...note, score: nextScore }, transition }
  }

  /** 审阅决定：候选 → 转 active（分数重置为 20）。任意候选均可直接采纳。 */
  async promoteToActive(id: string): Promise<MemoryNote> {
    const note = await this.getById(id)
    if (!note) throw new Error(`记忆不存在：${id}`)
    if (note.status !== 'candidate') throw new Error(`记忆 ${id} 不是候选状态，不可转 active`)
    const file = join(this.memoryDir, note.file)
    const now = new Date().toISOString()
    const source = await readFile(file, 'utf8')
    await writeFile(file, patchFrontmatter(source, {
      status: 'active',
      score: ACTIVE_INITIAL_SCORE,
      frozen: false,
      lastAdjusted: now,
      updated: now.slice(0, 10),
    }), 'utf8')
    await this.logEvent({ type: 'promoted', id, score: ACTIVE_INITIAL_SCORE, source: 'guardian' })
    const updated = await this.getById(id)
    if (!updated) throw new Error(`记忆 ${id} 转 active 后读取失败`)
    return updated
  }

  /** 审阅决定：候选 → 拒绝（转 rejected，保留记录，永不召回）。任意候选均可拒绝。 */
  async rejectCandidate(id: string): Promise<MemoryNote> {
    const note = await this.getById(id)
    if (!note) throw new Error(`记忆不存在：${id}`)
    if (note.status !== 'candidate') throw new Error(`记忆 ${id} 不是候选状态，不可拒绝`)
    const file = join(this.memoryDir, note.file)
    const now = new Date().toISOString()
    const source = await readFile(file, 'utf8')
    await writeFile(file, patchFrontmatter(source, {
      status: 'rejected',
      frozen: false,
      updated: now.slice(0, 10),
    }), 'utf8')
    await this.logEvent({ type: 'rejected', id, source: 'guardian' })
    const updated = await this.getById(id)
    if (!updated) throw new Error(`记忆 ${id} 转 rejected 后读取失败`)
    return updated
  }

  /** 审阅决定：locked 候选 → 删除。 */
  async deleteLocked(id: string): Promise<void> {
    const note = await this.getById(id)
    if (!note) throw new Error(`记忆不存在：${id}`)
    if (note.status !== 'locked') throw new Error(`记忆 ${id} 不在 locked 待复核状态`)
    await unlink(join(this.memoryDir, note.file))
    await this.logEvent({ type: 'deleted', id, reason: '用户审阅决定删除 locked 记忆', source: 'guardian' })
  }

  /** 审阅决定：locked 候选 → 重置分数回 active（初始 20 再跑一轮）。 */
  async resetLocked(id: string): Promise<MemoryNote> {
    const note = await this.getById(id)
    if (!note) throw new Error(`记忆不存在：${id}`)
    if (note.status !== 'locked') throw new Error(`记忆 ${id} 不在 locked 待复核状态`)
    const file = join(this.memoryDir, note.file)
    const now = new Date().toISOString()
    const source = await readFile(file, 'utf8')
    await writeFile(file, patchFrontmatter(source, {
      status: 'active',
      score: ACTIVE_INITIAL_SCORE,
      frozen: false,
      lastAdjusted: now,
      updated: now.slice(0, 10),
    }), 'utf8')
    await this.logEvent({ type: 'reset', id, score: ACTIVE_INITIAL_SCORE, source: 'guardian' })
    const updated = await this.getById(id)
    if (!updated) throw new Error(`记忆 ${id} 重置后读取失败`)
    return updated
  }

  /** 记录检索使用事件（P4：offered=注入 / opened=模型引用 / helpful·unhelpful=有用性判定）。 */
  async logUsage(usage: 'offered' | 'opened' | 'helpful' | 'unhelpful' | 'reiterate', id: string, sessionId: string): Promise<void> {
    await this.logEvent({ type: 'usage', usage, id, session: sessionId })
  }

  /** append-only 事件日志：`_system/events.jsonl`（写入失败静默，不阻塞主流程）。 */
  async logEvent(entry: Record<string, unknown>): Promise<void> {
    if (!this.configured) return
    try {
      const file = join(this.memoryDir, '_system', 'events.jsonl')
      await mkdir(join(this.memoryDir, '_system'), { recursive: true })
      await writeFile(file, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { encoding: 'utf8', flag: 'a' })
    } catch {
      // 事件日志失败不影响记忆操作本身
    }
  }
}
