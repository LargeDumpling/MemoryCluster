/**
 * L2 证据 Worker（四阶段闭环 ③：任务证据检查点）。
 *
 * 在每轮 turn 结束时，定期把该会话最近的对话片段交给 Merithra 子代理提炼候选记忆：
 * - 用户纠正 / 明确偏好、失败的命令或工具结果、可复现的环境事实、可复用的经验规则；
 * - 提炼结果以 candidate（source=agent，初始 3 分）直接落库，走既有审阅门与动态分数
 *   （真规律会因实践加分留下，假规律会因证伪减分淘汰）；
 * - 频率受控：每 evidenceEveryTurns 轮检查一次（默认 10），避免每轮烧 token；
 * - 全程 fail-open：任何异常只记日志；跳过所有子代理自身的回合。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'
import type { NoteStore } from './store.js'
import type { Config } from './config.js'
import type { MerithraAgent } from './merithra-agent.js'

/** 每次提炼读取的最大消息条数（user + assistant + tool）。 */
const WINDOW_MESSAGES = 8

interface RecentText {
  text: string
  userCount: number
}

/** 从会话事件中提取最近若干条 user/assistant/tool 消息文本。 */
export function extractRecentMessages(events: Array<{ type: string }>, max: number): RecentText {
  const parts: string[] = []
  let userCount = 0
  for (let i = events.length - 1; i >= 0 && parts.length < max; i--) {
    const ev = events[i]
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message' && ev.type !== 'tool/result') continue
    const text = extractSessionEventText(ev as never) ?? ''
    if (text.trim() === '') continue
    if (ev.type === 'user/message') userCount += 1
    const label = ev.type === 'user/message' ? '用户' : ev.type === 'assistant/message' ? '助手' : '工具结果'
    parts.unshift(`${label}：${text.trim().slice(0, 500)}`)
  }
  return { text: parts.join('\n---\n'), userCount }
}

export function registerEvidence(ctx: Context, store: NoteStore, config: Config, merithraAgent: MerithraAgent): void {
  /** agentId -> 距上次检查的回合计数。 */
  const counters = new Map<string, number>()

  ctx.on('agent/turn-stopping', async (payload: { agent: { id: string } }) => {
    if (!config.evidenceEnabled || !store.configured) return
    const agentId = payload.agent?.id
    if (!agentId) return
    if (merithraAgent.isChild(agentId)) return // 跳过子代理自身的回合

    const count = (counters.get(agentId) ?? 0) + 1
    counters.set(agentId, count)
    if (count < config.evidenceEveryTurns) return
    counters.set(agentId, 0)

    try {
      const snapshot = await ctx.sessionQuery.readSession(agentId as never)
      const events = snapshot.events as Array<{ type: string }>
      const recent = extractRecentMessages(events, WINDOW_MESSAGES)
      if (recent.userCount < 1) return // 本轮没有用户消息，无可提炼内容

      const candidates = await merithraAgent.extractEvidence(payload.agent as unknown as Agent, recent.text)
      let created = 0
      for (const candidate of candidates) {
        try {
          await store.create({
            title: candidate.title,
            type: candidate.type,
            source: 'agent',
            rule: candidate.rule,
            trigger: candidate.trigger,
            action: candidate.action,
            boundary: candidate.boundary,
            evidence: candidate.evidence,
            domain: [],
            path: [],
          })
          created += 1
        } catch (error) {
          ctx.logger.warn('memory-cluster: 证据候选落库失败: %o', error)
        }
      }
      if (created > 0) {
        ctx.logger.info('memory-cluster: 证据 Worker 提炼 %d 条候选 session=%s', created, agentId)
      }
    } catch (error) {
      ctx.logger.warn('memory-cluster: 证据检查点失败: %o', error)
    }
  })
}
