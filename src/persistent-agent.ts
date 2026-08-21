/**
 * 常驻子代理通用基类（PersistentAgent）。
 *
 * 为记忆守护者 Ysera（判读反馈）与记录员 Merithra（证据提炼）提供同一套
 * 常驻可延续子代理机制：
 * - 每会话懒创建（provider=`fork`），上下文在会话内持久复用（前缀缓存命中）；
 * - followup 发送请求 + 轮询子代理会话收集 JSON 响应（规避 init 回合抢跑）；
 * - 子代理 persona 限定只输出 JSON、toolFilter 清空工具；
 * - 会话→子代理 id 映射持久化于 `_system/agents-sessions.json`（冷恢复），
 *   兼容旧 `_system/ysera-sessions.json`（迁移为 ysera 键）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// 副作用类型导入：加载 dsh-subagent 的 Context 增强（ctx.subagents）
import type {} from '@deepseek-ai/dsh-subagent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { NoteStore } from './store.js'
import type { Config } from './config.js'
import { parseJudgeJson } from './ysera.js'

/** 可延续子代理 provider（宿主 dsh-subagent-fork-in-process 注册名）。 */
const PROVIDER = 'fork'
/** 会话→子代理映射的共享持久化文件（机器区）。 */
const AGENTS_FILE = '_system/agents-sessions.json'
/** 旧版映射文件（迁移来源，向后兼容）。 */
const LEGACY_FILE = '_system/ysera-sessions.json'
/** 单次请求的最长等待时间（超时 fail-open）。 */
const REQUEST_TIMEOUT_MS = 90_000

/** 每个会话的子代理 id 表（按角色名）。 */
interface SessionAgents {
  ysera?: string
  merithra?: string
}

type AgentsMap = Record<string, SessionAgents>

/** 共享的会话→子代理映射（两个角色共用一个文件，避免写竞争）。 */
class AgentSessionStore {
  private map: AgentsMap = {}
  private loaded = false
  private saveQueued = false

  constructor(private readonly store: NoteStore) {}

  async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    if (!this.store.configured) return
    try {
      const raw = await readFile(join(this.store.memoryDir, AGENTS_FILE), 'utf8')
      this.map = JSON.parse(raw) as AgentsMap
      return
    } catch {
      // 新文件不存在：尝试迁移旧版 ysera-sessions.json
    }
    try {
      const raw = await readFile(join(this.store.memoryDir, LEGACY_FILE), 'utf8')
      const legacy = JSON.parse(raw) as Record<string, { childId?: string }>
      this.map = {}
      for (const [sessionId, record] of Object.entries(legacy)) {
        if (typeof record?.childId === 'string') {
          this.map[sessionId] = { ysera: record.childId }
        }
      }
      void this.save()
    } catch {
      // 无任何映射 = 尚无子代理，正常
    }
  }

  get(sessionId: string, name: 'ysera' | 'merithra'): string | undefined {
    return this.map[sessionId]?.[name]
  }

  set(sessionId: string, name: 'ysera' | 'merithra', childId: string): void {
    const entry = this.map[sessionId] ?? (this.map[sessionId] = {})
    entry[name] = childId
    void this.save()
  }

  /** 该 agent 是否任何角色的子代理（证据 Worker 需跳过子代理自身回合）。 */
  isAnyChild(agentId: string): boolean {
    for (const entry of Object.values(this.map)) {
      if (entry.ysera === agentId || entry.merithra === agentId) return true
    }
    return false
  }

  entriesFor(name: 'ysera' | 'merithra'): Array<[string, string]> {
    const result: Array<[string, string]> = []
    for (const [sessionId, entry] of Object.entries(this.map)) {
      const childId = entry[name]
      if (childId) result.push([sessionId, childId])
    }
    return result
  }

  private async save(): Promise<void> {
    if (this.saveQueued) return
    this.saveQueued = true
    await new Promise((r) => setTimeout(r, 50)) // 合并连续写入
    this.saveQueued = false
    if (!this.store.configured) return
    try {
      const file = join(this.store.memoryDir, AGENTS_FILE)
      await mkdir(join(this.store.memoryDir, '_system'), { recursive: true })
      await writeFile(file, JSON.stringify(this.map, null, 2), 'utf8')
    } catch {
      // 映射持久化失败不影响本次会话使用
    }
  }
}

export interface PersistentAgentOptions {
  name: 'ysera' | 'merithra'
  label: string
  persona: string
}

/** 常驻子代理通用基类：子类实现 prompt 构建与响应解释。 */
export abstract class PersistentAgent {
  /** 本角色在父会话下的 childId（跨进程持久）。 */
  protected readonly childIds = new Map<string, string>()
  /** 会话内单飞去重：同一会话同一时刻最多 1 个请求在飞。 */
  protected readonly inFlight = new Set<string>()
  /** 长生命周期取消信号（不主动中止，仅满足 API 签名）。 */
  protected readonly signal = new AbortController().signal
  private initialized = false
  /** init 完成的 promise（ensureChild 必须等映射加载完再判断/创建，防重复创建）。 */
  private initPromise: Promise<void> | null = null

  protected constructor(
    protected readonly ctx: Context,
    protected readonly store: NoteStore,
    protected readonly config: Config,
    protected readonly options: PersistentAgentOptions,
    protected readonly shared: AgentSessionStore,
  ) {}

  /** 加载本角色映射（进程重启冷恢复）。幂等，可被 ensureChild 安全 await。 */
  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        await this.shared.load()
        for (const [sessionId, childId] of this.shared.entriesFor(this.options.name)) {
          this.childIds.set(sessionId, childId)
        }
        this.initialized = true
      })()
    }
    return this.initPromise
  }

  /** 该 agent 是否任意角色的子代理。 */
  isChild(agentId: string): boolean {
    return this.shared.isAnyChild(agentId)
  }

  /** 获取或创建本会话的本角色子代理（先等映射加载，防重复创建）。 */
  protected async ensureChild(parent: Agent): Promise<string> {
    await this.init()
    const existing = this.childIds.get(parent.id)
    if (existing) return existing

    const started = await this.ctx.subagents.startContinuable({
      provider: PROVIDER,
      label: this.options.label,
      request: {
        prompt: [{
          type: 'text',
          text: `初始化：你是${this.options.label}。按你的 persona 规则工作——收到请求时只输出 JSON。`,
        }],
        parent,
        persona: this.options.persona,
        toolFilter: { allow: [] },
      },
      signal: this.signal,
    })
    const childId = String(started.childId)
    this.childIds.set(parent.id, childId)
    this.shared.set(parent.id, this.options.name, childId)
    this.ctx.logger.info('memory-cluster: 已创建常驻子代理 %s session=%s child=%s', this.options.name, parent.id, childId)
    return childId
  }

  /**
   * 发送一次请求并等待本角色子代理的 JSON 响应。
   * @param parent 调用方 agent
   * @param buildPrompt (requestId) => 请求 prompt 文本
   * @param busyHint 会话内有请求在飞时返回的提示（null 表示静默跳过）
   * @returns 解析后的 JSON 对象；失败/超时/繁忙返回 null
   */
  protected async sendRequest(parent: Agent, buildPrompt: (requestId: string) => string | Promise<string>, busyHint: string | null): Promise<Record<string, unknown> | null> {
    if (!this.config.guardianEnabled || !this.store.configured) return null
    if (this.inFlight.has(parent.id)) return busyHint === null ? null : { __busy: busyHint }
    this.inFlight.add(parent.id)
    try {
      const childId = await this.ensureChild(parent)
      const requestId = randomUUID().slice(0, 8)
      const prompt: ContentBlock[] = [{ type: 'text', text: await buildPrompt(requestId) }]
      await this.ctx.subagents.followup(parent, childId as SessionId, prompt, {
        source: { kind: 'plugin', plugin: 'memory-cluster' },
        signal: this.signal,
      })
      this.ctx.logger.info('memory-cluster: 已委托 %s request=%s child=%s', this.options.name, requestId, childId)
      return await this.pollJson(childId, requestId)
    } catch (error) {
      this.ctx.logger.warn('memory-cluster: 委托 %s 失败: %o', this.options.name, error)
      return null
    } finally {
      this.inFlight.delete(parent.id)
    }
  }

  /** 轮询子代理会话直到出现本 request_id 的响应（每 1s，最多 REQUEST_TIMEOUT_MS）。 */
  private async pollJson(childId: string, requestId: string): Promise<Record<string, unknown> | null> {
    const deadline = Date.now() + REQUEST_TIMEOUT_MS
    let lastError = ''
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000))
      try {
        const snapshot = await this.ctx.sessionQuery.readSession(childId as never)
        const events = snapshot.events as Array<{ type: string; data?: unknown }>
        let text = ''
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i].type === 'assistant/message') {
            text = extractSessionEventText(events[i] as never) ?? ''
            if (text.trim() !== '') break
          }
        }
        const parsed = parseJudgeJson(text)
        if (!parsed || parsed.requestId !== requestId) continue
        return { is_feedback: parsed.isFeedback, operations: parsed.operations, request_id: parsed.requestId }
      } catch (error) {
        lastError = String(error)
        // 会话可能仍在冷恢复中，继续轮询
      }
    }
    this.ctx.logger.warn('memory-cluster: %s 响应超时 request=%s（%s）', this.options.name, requestId, lastError || '无响应')
    return null
  }
}

/** 创建共享映射存储（两个角色共用）。 */
export function createAgentSessionStore(store: NoteStore): AgentSessionStore {
  return new AgentSessionStore(store)
}

export type { SessionAgents, AgentsMap }
