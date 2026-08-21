/**
 * Ysera 常驻子代理管理（ysera-agent）。
 *
 * 架构：每个使用记忆的会话懒创建一个**可延续子代理**（continuable subagent，
 * provider=`fork`），其上下文在会话内持久复用（persona + 历史 → 前缀缓存命中）。
 *
 * 调用方式：不再用脚本预筛自动触发——**由工作 Agent 判断**何时转交
 * （它每轮本就要思考），通过 memory_guardian 工具调用本模块的 judge()：
 * - 工具收到用户原话 → followup 给本会话 Ysera（同步等待判读完成）；
 * - Ysera 后台判读（LLM 理解整句话），只输出 JSON 操作清单；
 * - 插件监听子代理 turn 结束 → 收集结果 → 确定性应用（ysera.ts）→ 返回报告；
 * - 子代理**只判读**：persona 限定仅输出 JSON，toolFilter 清空工具（无任何工具可调用）。
 *
 * 容错：全程 fail-open（任何异常只记日志并返回 null）；同会话同一时刻最多 1 个判读在飞；
 * 子代理 id 持久化于 `<vault>/AgentMemories/_system/ysera-sessions.json`（进程重启冷恢复）。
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
import { applyOperation, parseJudgeJson, type OperationKind } from './ysera.js'

/** 可延续子代理 provider（宿主 dsh-subagent-fork-in-process 注册名）。 */
const YSERA_PROVIDER = 'fork'
/** 会话→子代理 id 映射的持久化文件（记忆库 _system/ 下，机器区）。 */
const SESSION_MAP_FILE = '_system/ysera-sessions.json'
/** 单次判读的最长等待时间（超时 fail-open）。 */
const JUDGE_TIMEOUT_MS = 90_000

/** Ysera 子代理的 persona：只判读、只输出 JSON、不调用工具、不需要深度思考。 */
const YSERA_PERSONA = `你是 Ysera，本会话的记忆守护者子代理。你的职责分两类，按请求类型输出对应 JSON：
【判读反馈/审阅决定】解读用户消息中对记忆的反馈或审阅决定：
- 用户消息可能是：真实反馈（"xx 那条记忆有用/没问题/不对/没用了"）、审阅决定（"转 active/拒绝/删除/重置"）、也可能是引用示例、提问或普通讨论（这些都不算反馈）。
- 从消息附带的记忆目录中确定目标记忆；无法确定时 operations 留空，不要猜测。
- 输出：{"request_id":"...","is_feedback":true|false,"operations":[{"id":"mem-...","action":"boost|penalty|promote|reject|delete|reset","reason":"一句话依据"}]}
【证据提炼】从提供的对话片段中提炼值得写入长期记忆的候选（用户纠正/明确偏好、失败命令或工具结果、可复现的环境事实、可复用的经验规则；忽略一次性任务状态与临时 TODO）。
- 输出：{"request_id":"...","candidates":[{"type":"fact|rule|case|procedure|decision","title":"一句话标题","rule":"以后应该做什么","trigger":"何时适用","action":"具体步骤","boundary":"边界/反例","evidence":"来源（对话中的具体依据）"}]}
- 无候选时 candidates 为空数组。
通用规则：
- 判读要快、要简短，不需要深度思考或长篇推理。
- 你没有任何工具可调用，只能输出文本。
- 只输出一个 JSON 对象，禁止任何其他文字、禁止 Markdown 代码块。
- 必须原样回显 request_id。`

interface SessionRecord {
  childId: string
  createdAt: string
}

type SessionMap = Record<string, SessionRecord>

export class YseraAgent {
  /** sessionId -> childId（跨进程持久）。 */
  private sessions = new Map<string, string>()
  /** 会话内判读去重：同一会话同一时刻最多 1 个在飞。 */
  private inFlight = new Set<string>()
  /** 长生命周期取消信号（不主动中止，仅满足 API 签名）。 */
  private signal = new AbortController().signal
  private initialized = false

  constructor(
    private readonly ctx: Context,
    private readonly store: NoteStore,
    private readonly config: Config,
  ) {}

  /** 加载会话→子代理映射，并为既有子代理补挂结果监听（进程重启冷恢复）。 */
  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    if (!this.store.configured) return
    try {
      const raw = await readFile(join(this.store.memoryDir, SESSION_MAP_FILE), 'utf8')
      const parsed = JSON.parse(raw) as SessionMap
      for (const [sessionId, record] of Object.entries(parsed)) {
        if (typeof record?.childId === 'string') {
          this.sessions.set(sessionId, record.childId)
        }
      }
    } catch {
      // 无映射文件 = 尚无 Ysera，正常
    }
  }

  /**
   * 转交判读（供 memory_guardian 工具调用）：同步等待本会话 Ysera 判读完成。
   * 结果收集：followup 后**轮询**子代理会话，直到最后一条 assistant 消息
   * 的 request_id 与本请求匹配（规避子代理初始化回合的 turn 结束事件抢跑）。
   * @returns 处理报告（null = 无操作/失败/超时）。
   */
  async judge(parent: Agent, userText: string): Promise<string | null> {
    if (!this.config.guardianEnabled || !this.store.configured) return null
    if (!userText?.trim()) return null
    if (this.inFlight.has(parent.id)) {
      return '上一条记忆判读仍在进行中，请稍后再试。'
    }

    this.inFlight.add(parent.id)
    try {
      const childId = await this.ensureChild(parent)
      const requestId = randomUUID().slice(0, 8)
      const catalog = await this.buildCatalog()
      const prompt: ContentBlock[] = [{ type: 'text', text: this.buildJudgePrompt(requestId, userText, catalog) }]
      await this.ctx.subagents.followup(parent, childId as SessionId, prompt, {
        source: { kind: 'plugin', plugin: 'memory-cluster' },
        signal: this.signal,
      })
      this.ctx.logger.info('memory-cluster: 已委托 Ysera 判读 request=%s child=%s', requestId, childId)
      const result = await this.pollJson(childId, requestId)
      if (!result) return null
      const operations = (Array.isArray(result.operations) ? result.operations : []) as Array<{ id: string; action: OperationKind; reason: string }>
      if (result.is_feedback === false || operations.length === 0) return null
      return await this.applyJudgment(operations)
    } catch (error) {
      this.ctx.logger.warn('memory-cluster: 委托 Ysera 失败: %o', error)
      return null
    } finally {
      this.inFlight.delete(parent.id)
    }
  }

  /** 轮询子代理会话直到出现本 request_id 的响应（每 1s，最多 JUDGE_TIMEOUT_MS），返回解析后的 JSON 对象。 */
  private async pollJson(childId: string, requestId: string): Promise<Record<string, unknown> | null> {
    const deadline = Date.now() + JUDGE_TIMEOUT_MS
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
        return { is_feedback: parsed.isFeedback, operations: parsed.operations }
      } catch (error) {
        lastError = String(error)
        // 会话可能仍在冷恢复中，继续轮询
      }
    }
    this.ctx.logger.warn('memory-cluster: Ysera 响应超时 request=%s（%s）', requestId, lastError || '无响应')
    return null
  }

  /**
   * 证据提炼（L2 证据 Worker 调用）：把一段对话片段交给 Ysera 提炼候选记忆。
   * @returns 提炼出的候选列表（已校验基础字段）；失败/无候选返回空数组。
   */
  async extractEvidence(parent: Agent, contextText: string): Promise<Array<Record<string, string>>> {
    if (!this.config.guardianEnabled || !this.store.configured || !contextText?.trim()) return []
    if (this.inFlight.has(parent.id)) return []
    this.inFlight.add(parent.id)
    try {
      const childId = await this.ensureChild(parent)
      const requestId = randomUUID().slice(0, 8)
      const prompt: ContentBlock[] = [{
        type: 'text',
        text: this.buildExtractPrompt(requestId, contextText.slice(0, 4000)),
      }]
      await this.ctx.subagents.followup(parent, childId as SessionId, prompt, {
        source: { kind: 'plugin', plugin: 'memory-cluster' },
        signal: this.signal,
      })
      const result = await this.pollJson(childId, requestId)
      if (!result) return []
      const raw = Array.isArray(result.candidates) ? result.candidates : []
      return raw
        .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
        .filter((c) => typeof c.title === 'string' && typeof c.rule === 'string' && typeof c.type === 'string')
        .map((c) => ({
          type: String(c.type),
          title: String(c.title),
          rule: String(c.rule ?? ''),
          trigger: String(c.trigger ?? ''),
          action: String(c.action ?? ''),
          boundary: String(c.boundary ?? ''),
          evidence: String(c.evidence ?? ''),
        }))
    } catch (error) {
      this.ctx.logger.warn('memory-cluster: 证据提炼失败: %o', error)
      return []
    } finally {
      this.inFlight.delete(parent.id)
    }
  }

  /** 该 agent 是否是本插件创建的 Ysera 子代理（证据 Worker 需跳过子代理自身）。 */
  isChild(agentId: string): boolean {
    for (const childId of this.sessions.values()) {
      if (childId === agentId) return true
    }
    return false
  }

  private buildExtractPrompt(requestId: string, contextText: string): string {
    return [
      '[记忆证据提炼请求]',
      `request_id: ${requestId}`,
      '',
      '对话片段：',
      contextText,
      '',
      '请从以上对话中提炼值得写入长期记忆的候选（用户纠正/明确偏好、失败命令或工具结果、可复现环境事实、可复用经验规则；忽略一次性任务状态）。',
      '只输出一个 JSON 对象，不要任何其他文字：',
      `{"request_id":"${requestId}","candidates":[{"type":"fact|rule|case|procedure|decision","title":"一句话标题","rule":"以后应该做什么","trigger":"何时适用","action":"具体步骤","boundary":"边界/反例","evidence":"来源"}]}`,
    ].join('\n')
  }

  /** 确定性应用判读操作清单，返回报告。 */
  private async applyJudgment(operations: Array<{ id: string; action: OperationKind; reason: string }>): Promise<string | null> {
    const reports: string[] = []
    for (const op of operations) {
      try {
        const note = await this.store.getById(op.id)
        if (!note) {
          this.ctx.logger.warn('memory-cluster: Ysera 判读指向不存在的记忆 %s', op.id)
          continue
        }
        const report = await applyOperation(this.store, note, op.action)
        if (report) reports.push(report)
      } catch (error) {
        this.ctx.logger.warn('memory-cluster: 应用操作失败 %s: %o', op.id, error)
      }
    }
    if (reports.length === 0) return null
    return `已更新记忆库：\n${reports.map((r) => `- ${r}`).join('\n')}`
  }

  /** 获取或创建本会话的常驻 Ysera 子代理（创建后持久化映射 + 挂结果监听）。 */
  private async ensureChild(parent: Agent): Promise<string> {
    const existing = this.sessions.get(parent.id)
    if (existing) return existing

    const started = await this.ctx.subagents.startContinuable({
      provider: YSERA_PROVIDER,
      label: 'memory-guardian',
      request: {
        prompt: [{
          type: 'text',
          text: '初始化：你是本会话的记忆守护者 Ysera。按你的 persona 规则工作——收到判读请求时只输出 JSON。',
        }],
        parent,
        persona: YSERA_PERSONA,
        toolFilter: { allow: [] },
      },
      signal: this.signal,
    })
    const childId = String(started.childId)
    this.sessions.set(parent.id, childId)
    await this.persist()
    this.ctx.logger.info('memory-cluster: 已创建常驻 Ysera 子代理 session=%s child=%s', parent.id, childId)
    return childId
  }

  /** 构建记忆目录文本（candidate/active 规律记忆；standing 不进目录）。 */
  private async buildCatalog(): Promise<string> {
    const notes = await this.store.list()
    const matchable = notes.filter((n) => (n.status === 'candidate' || n.status === 'active') && n.type !== 'standing')
    if (matchable.length === 0) return '（记忆库暂无规律记忆）'
    return matchable
      .map((n) => `- ${n.id} | ${n.status} | ${n.score}分 | ${n.title}`)
      .join('\n')
  }

  private buildJudgePrompt(requestId: string, text: string, catalog: string): string {
    return [
      '[记忆守护判读请求]',
      `request_id: ${requestId}`,
      '',
      '用户消息：',
      text.slice(0, 800),
      '',
      '记忆目录（id | 状态 | 分数 | 标题）：',
      catalog,
      '',
      '请判断该消息是否是对某条记忆的反馈或审阅决定（引用示例/提问/讨论不算）。',
      '只输出一个 JSON 对象，不要任何其他文字：',
      `{"request_id":"${requestId}","is_feedback":true|false,"operations":[{"id":"mem-...","action":"boost|penalty|promote|reject|delete|reset","reason":"一句话依据"}]}`,
    ].join('\n')
  }

  private async persist(): Promise<void> {
    if (!this.store.configured) return
    try {
      const map: SessionMap = {}
      for (const [sessionId, childId] of this.sessions) {
        map[sessionId] = { childId, createdAt: new Date().toISOString() }
      }
      const file = join(this.store.memoryDir, SESSION_MAP_FILE)
      await mkdir(join(this.store.memoryDir, '_system'), { recursive: true })
      await writeFile(file, JSON.stringify(map, null, 2), 'utf8')
    } catch {
      // 映射持久化失败不影响本次会话使用
    }
  }
}
