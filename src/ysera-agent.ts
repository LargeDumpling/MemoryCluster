/**
 * Ysera — 记忆守护者（反馈/审阅判读子代理）。
 *
 * 职责：判读用户消息中对记忆的反馈或审阅决定（经 memory_guardian 工具转交）。
 * 输入：用户原话 + 记忆目录（小而固定）；输出：操作清单 JSON。
 * 她的上下文保持纯净：persona + 反馈请求，不掺任何工作对话（证据提炼由 Merithra 负责）。
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { NoteStore } from './store.js'
import type { Config } from './config.js'
import { PersistentAgent, createAgentSessionStore } from './persistent-agent.js'
import { applyOperation, type OperationKind } from './ysera.js'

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

export class YseraAgent extends PersistentAgent {
  constructor(ctx: Context, store: NoteStore, config: Config, shared: ReturnType<typeof createAgentSessionStore>) {
    super(ctx, store, config, { name: 'ysera', label: 'memory-guardian', persona: YSERA_PERSONA }, shared)
  }

  /**
   * 转交判读（供 memory_guardian 工具调用）：同步等待本会话 Ysera 判读完成。
   * @returns 处理报告（null = 无操作/失败）。
   */
  async judge(parent: Agent, userText: string): Promise<string | null> {
    if (!this.config.guardianEnabled || !this.store.configured) return null
    if (!userText?.trim()) return null
    const result = await this.sendRequest(
      parent,
      async (requestId) => {
        const catalog = await this.buildCatalog()
        return this.buildJudgePrompt(requestId, userText, catalog)
      },
      '上一条记忆判读仍在进行中，请稍后再试。',
    )
    if (!result) return null
    if (typeof result.__busy === 'string') return result.__busy as string
    const operations = (Array.isArray(result.operations) ? result.operations : []) as Array<{ id: string; action: OperationKind; reason: string }>
    if (result.is_feedback === false || operations.length === 0) return null
    return await this.applyJudgment(operations)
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

  private buildJudgePrompt(requestId: string, userText: string, catalog: string): string {
    return [
      '[记忆守护判读请求]',
      `request_id: ${requestId}`,
      '',
      '用户消息：',
      userText.slice(0, 800),
      '',
      '记忆目录（id | 状态 | 分数 | 标题）：',
      catalog,
      '',
      '请判断该消息是否是对某条记忆的反馈或审阅决定（引用示例/提问/讨论不算）。',
      '只输出一个 JSON 对象，不要任何其他文字：',
      `{"request_id":"${requestId}","is_feedback":true|false,"operations":[{"id":"mem-...","action":"boost|penalty|promote|reject|delete|reset","reason":"一句话依据"}]}`,
    ].join('\n')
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
}
