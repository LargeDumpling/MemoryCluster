/**
 * Merithra — 记忆记录员（证据提炼子代理）。
 *
 * 职责：从对话片段中提炼值得写入长期记忆的候选（用户纠正/明确偏好、失败命令或工具结果、
 * 可复现环境事实、可复用经验规则），供 L2 证据 Worker 调用。
 * 输入：最近若干条对话（用户/助手/工具结果）；输出：候选记忆 JSON。
 * 与 Ysera 完全隔离：各自独立常驻子代理、独立上下文，互不污染。
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { NoteStore } from './store.js'
import type { Config } from './config.js'
import { PersistentAgent, createAgentSessionStore } from './persistent-agent.js'

const MERITHRA_PERSONA = `你是 Merithra，本会话的记忆记录员子代理。你的唯一职责：从提供的对话片段中提炼值得写入长期记忆的候选证据。
规则：
- 只提炼有明确价值的候选：用户纠正或明确偏好、失败的命令或工具结果、可复现的环境事实、可复用的经验规则。
- 重要性门槛：仅当候选值得长期记忆时才输出——可复现环境事实 / 可复用经验规则 / 用户明确纠正 / 跨会话稳定偏好。
- 忽略：一次性任务状态、临时 TODO、普通寒暄、临时代码细节、与记忆目录中已有记忆高度重复的表述（重复内容不输出，避免重复入库）。
- 每条候选必须能从片段中找到具体依据（evidence 字段写明出处）。
- 判读要快、要简短，不需要深度思考或长篇推理。
- 你没有任何工具可调用，只能输出文本。
- 只输出一个 JSON 对象，禁止任何其他文字、禁止 Markdown 代码块：
{"request_id":"...","candidates":[{"type":"fact|rule|case|procedure|decision","title":"一句话标题","rule":"以后应该做什么","trigger":"何时适用","action":"具体步骤","boundary":"边界/反例","evidence":"来源（对话中的具体依据）"}],"usage_observations":[{"id":"mem-...","verdict":"helpful|unhelpful|neutral","reason":"一句话依据"}]}
- candidates 无候选时为空数组。
- usage_observations：当对话中出现对记忆目录中某条记忆的引用（mem-id 或明确指向其标题）且伴随明确评价时输出；helpful=被认可/复用成功，unhelpful=被纠正/实践失败，neutral=仅提及；无引用或评价时为空数组。
- 必须原样回显 request_id。`

export interface EvidenceCandidate {
  type: string
  title: string
  rule: string
  trigger: string
  action: string
  boundary: string
  evidence: string
}

export interface UsageObservation {
  id: string
  verdict: 'helpful' | 'unhelpful' | 'neutral'
  reason: string
}

export class MerithraAgent extends PersistentAgent {
  constructor(ctx: Context, store: NoteStore, config: Config, shared: ReturnType<typeof createAgentSessionStore>) {
    super(ctx, store, config, { name: 'merithra', label: 'memory-recorder', persona: MERITHRA_PERSONA }, shared)
  }

  /**
   * 证据提炼（L2 证据 Worker 调用）：把一段对话片段交给 Merithra 提炼候选记忆。
   * @returns 提炼出的候选列表；失败/无候选返回空数组。
   */
  async extractEvidence(parent: Agent, contextText: string): Promise<{ candidates: EvidenceCandidate[]; usageObservations: UsageObservation[] }> {
    if (!this.config.evidenceEnabled || !this.store.configured || !contextText?.trim()) return { candidates: [], usageObservations: [] }
    const catalog = await this.buildCatalog()
    const result = await this.sendRequest(parent, (requestId) => this.buildExtractPrompt(requestId, contextText, catalog), null)
    if (!result) return { candidates: [], usageObservations: [] }
    const raw = Array.isArray(result.candidates) ? result.candidates : []
    const candidates: EvidenceCandidate[] = raw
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
    const rawUsage = Array.isArray(result.usage_observations) ? result.usage_observations : []
    const usageObservations: UsageObservation[] = rawUsage
      .filter((u): u is Record<string, unknown> => typeof u === 'object' && u !== null)
      .filter((u) => typeof u.id === 'string' && (u.verdict === 'helpful' || u.verdict === 'unhelpful' || u.verdict === 'neutral'))
      .map((u) => ({
        id: String(u.id),
        verdict: u.verdict as UsageObservation['verdict'],
        reason: String(u.reason ?? ''),
      }))
    return { candidates, usageObservations }
  }

  private buildExtractPrompt(requestId: string, contextText: string, catalog: string): string {
    return [
      '[记忆证据提炼请求]',
      `request_id: ${requestId}`,
      '',
      '记忆目录（id | 标题）：',
      catalog,
      '',
      '对话片段：',
      contextText.slice(-20000),
      '',
      '请从以上对话中：1) 提炼值得写入长期记忆的候选（用户纠正/明确偏好、失败命令或工具结果、可复现环境事实、可复用经验规则；只输出值得长期记忆的——一次性事务、临时代码细节、与记忆目录已有记忆重复的表述不输出）；2) 输出对已存在记忆的使用观察（引用 + 明确评价）。',
      '只输出一个 JSON 对象，不要任何其他文字：',
      `{"request_id":"${requestId}","candidates":[{"type":"fact|rule|case|procedure|decision","title":"一句话标题","rule":"以后应该做什么","trigger":"何时适用","action":"具体步骤","boundary":"边界/反例","evidence":"来源"}],"usage_observations":[{"id":"mem-...","verdict":"helpful|unhelpful|neutral","reason":"一句话依据"}]}`,
    ].join('\n')
  }

  /** 构建记忆目录文本（candidate/active 规律记忆，供使用观察映射）。 */
  private async buildCatalog(): Promise<string> {
    const notes = await this.store.list()
    const matchable = notes.filter((n) => (n.status === 'candidate' || n.status === 'active') && n.type !== 'standing')
    if (matchable.length === 0) return '（记忆库暂无规律记忆）'
    return matchable.map((n) => `- ${n.id} | ${n.title}`).join('\n')
  }
}
