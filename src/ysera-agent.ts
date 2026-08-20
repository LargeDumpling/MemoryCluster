/**
 * Ysera 常驻子代理管理（ysera-agent）。
 *
 * 架构：每个使用记忆的会话懒创建一个**可延续子代理**（continuable subagent，
 * provider=`fork`），其上下文在会话内持久复用（persona + 历史 → 前缀缓存命中）。
 * - 预筛命中（消息疑似记忆反馈/审阅决定）→ followup 给本会话的 Ysera（异步、不阻塞）；
 * - Ysera 后台判读（LLM 理解整句话，识别"引用示例 vs 真实反馈"），只输出 JSON 操作清单；
 * - 插件监听子代理 turn 结束 → 读其会话最后一条消息 → 解析 JSON → 确定性应用（ysera.ts）
 *   → 报告暂存，下轮 pre-step 注入；
 * - 子代理**只判读**：persona 限定仅输出 JSON，toolFilter 清空工具（无任何工具可调用）。
 *
 * 容错：全程 fail-open（任何异常只记日志）；同会话同一时刻最多 1 个判读在飞；
 * 子代理 id 持久化于 `<vault>/AgentMemories/_system/ysera-sessions.json`（进程重启冷恢复）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// 副作用类型导入：加载 dsh-subagent 的 Context 增强（ctx.subagents）
import type {} from '@deepseek-ai/dsh-subagent'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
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

/** 我们自己的注入块标记：不把自己注入的内容当作反馈处理。 */
const PLUGIN_MARKERS = ['<memory-context>', '<standing-instructions>', '<guardian-report>']

/** Ysera 子代理的 persona：只判读、只输出 JSON、不调用工具、不需要深度思考。 */
const YSERA_PERSONA = `你是 Ysera，本会话的记忆守护者子代理。你的唯一职责：解读用户消息中对记忆的反馈或审阅决定。
规则：
- 用户消息可能是：真实反馈（"xx 那条记忆有用/没问题/不对/没用了"）、审阅决定（"转 active/拒绝/删除/重置"）、也可能是引用示例、提问或普通讨论（这些都不算反馈）。
- 从消息附带的记忆目录中确定目标记忆；无法确定时 operations 留空，不要猜测。
- 判读要快、要简短，不需要深度思考或长篇推理。
- 你没有任何工具可调用，只能输出文本。
- 只输出一个 JSON 对象，禁止任何其他文字、禁止 Markdown 代码块：
{"request_id":"...","is_feedback":true|false,"operations":[{"id":"mem-...","action":"boost","reason":"一句话依据"}]}
- action 含义：boost=反馈肯定(+1)；penalty=反馈否定(-1)；promote=冻结候选转 active；reject=冻结候选拒绝；delete=locked 记忆删除；reset=locked 记忆重置。
- 必须原样回显 request_id。`

/** 预筛：消息是否"可能涉及记忆反馈/审阅"（宽信号，最终判定交给 Ysera 的 is_feedback）。 */
export function looksLikeFeedback(text: string): boolean {
  if (!text || PLUGIN_MARKERS.some((m) => text.includes(m))) return false
  if (/\bmem-\d{8}-[0-9a-f]{8}\b/i.test(text)) return true
  // 反馈/审阅表达（含口语变体：没啥问题/没什么问题/没错…；"不错/挺好"等由名词触发词兜底）
  if (/(?:有用|没用|没啥问题|没什么问题|没问题|没毛病|没错|是对的|正确|有效|无效|失败|帮了忙|有问题|别这样|纠正|不是这样|不太对|实践成功|验证成功)/.test(text)) return true
  // 审阅决定词
  if (/(?:转\s*active|转正|采纳|同意加入|拒绝|不采纳|否决|不要了|删除|删掉|删了|移除|重置|恢复)/.test(text)) return true
  // 提及记忆类名词（"X 那条记忆…"；命中后由 Ysera 判定是否真是反馈）
  if (/(?:记忆|规则|偏好|规定)/.test(text)) return true
  return false
}

interface SessionRecord {
  childId: string
  createdAt: string
}

type SessionMap = Record<string, SessionRecord>

interface PendingRequest {
  requestId: string
  sessionId: string
  childId: string
}

export class YseraAgent {
  /** sessionId -> childId（跨进程持久）。 */
  private sessions = new Map<string, string>()
  /** 会话内判读去重：同一会话同一时刻最多 1 个在飞。 */
  private inFlight = new Set<string>()
  /** childId -> 在飞请求（结果回传时按 request_id 校验）。 */
  private pendingRequests = new Map<string, PendingRequest>()
  /** sessionId -> 待注入报告行。 */
  private pendingReports = new Map<string, string[]>()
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
          this.setupChildListener(record.childId)
        }
      }
    } catch {
      // 无映射文件 = 尚无 Ysera，正常
    }
  }

  /**
   * 供 pre-step 钩子调用：预筛命中时异步委托本会话的 Ysera 判读（不阻塞当前 turn）。
   * 返回后立即放行；结果经 turn 结束监听回传并暂存报告。
   */
  async handleUserMessage(parent: Agent, text: string): Promise<void> {
    if (!this.config.guardianEnabled || !this.store.configured) return
    if (this.inFlight.has(parent.id)) return
    if (!looksLikeFeedback(text)) return

    this.inFlight.add(parent.id)
    try {
      const childId = await this.ensureChild(parent)
      const requestId = randomUUID().slice(0, 8)
      const catalog = await this.buildCatalog()
      const prompt: ContentBlock[] = [{ type: 'text', text: this.buildJudgePrompt(requestId, text, catalog) }]
      this.pendingRequests.set(childId, { requestId, sessionId: parent.id, childId })
      await this.ctx.subagents.followup(parent, childId as SessionId, prompt, {
        source: { kind: 'plugin', plugin: 'memory-cluster' },
        signal: this.signal,
      })
      this.ctx.logger.info('memory-cluster: 已委托 Ysera 判读 session=%s request=%s', parent.id, requestId)
    } catch (error) {
      this.inFlight.delete(parent.id)
      this.ctx.logger.warn('memory-cluster: 委托 Ysera 失败，跳过: %o', error)
    }
  }

  /** 供 pre-step 钩子取走本会话待注入的报告（取走后清空）。 */
  takePendingReports(sessionId: string): string[] | null {
    const reports = this.pendingReports.get(sessionId)
    if (!reports || reports.length === 0) return null
    this.pendingReports.delete(sessionId)
    return reports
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
    this.setupChildListener(childId)
    await this.persist()
    this.ctx.logger.info('memory-cluster: 已创建常驻 Ysera 子代理 session=%s child=%s', parent.id, childId)
    return childId
  }

  /** 为子代理挂 turn 结束监听：收集判读结果并应用。 */
  private setupChildListener(childId: string): void {
    this.ctx.on('agent/turn-stopping', async (payload: { agent: { id: string } }) => {
      if (payload.agent?.id !== childId) return
      const req = this.pendingRequests.get(childId)
      if (!req) return
      this.pendingRequests.delete(childId)
      this.inFlight.delete(req.sessionId)
      try {
        await this.collectResult(req)
      } catch (error) {
        this.ctx.logger.warn('memory-cluster: Ysera 结果收集/应用失败: %o', error)
      }
    })
  }

  /** 读子代理会话最后一条 assistant 消息 → 解析判读 → 确定性应用 → 暂存报告。 */
  private async collectResult(req: PendingRequest): Promise<void> {
    const snapshot = await this.ctx.sessionQuery.readSession(req.childId as never)
    const events = snapshot.events as Array<{ type: string; data?: unknown }>
    let text = ''
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'assistant/message') {
        text = extractSessionEventText(events[i] as never) ?? ''
        if (text.trim() !== '') break
      }
    }
    const judgment = parseJudgeJson(text)
    if (!judgment) {
      this.ctx.logger.warn('memory-cluster: Ysera 判读响应无法解析 request=%s', req.requestId)
      return
    }
    if (judgment.requestId !== req.requestId) {
      this.ctx.logger.warn('memory-cluster: Ysera 判读 request_id 不匹配（期望 %s 实际 %s）', req.requestId, judgment.requestId)
      return
    }
    if (!judgment.isFeedback || judgment.operations.length === 0) return

    const reports: string[] = []
    for (const op of judgment.operations) {
      try {
        const note = await this.store.getById(op.id)
        if (!note) {
          this.ctx.logger.warn('memory-cluster: Ysera 判读指向不存在的记忆 %s', op.id)
          continue
        }
        const report = await applyOperation(this.store, note, op.action as OperationKind)
        if (report) reports.push(report)
      } catch (error) {
        this.ctx.logger.warn('memory-cluster: 应用操作失败 %s: %o', op.id, error)
      }
    }
    if (reports.length > 0) {
      const existing = this.pendingReports.get(req.sessionId) ?? []
      this.pendingReports.set(req.sessionId, [...existing, ...reports])
    }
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
