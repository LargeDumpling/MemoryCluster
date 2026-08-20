/**
 * P1 自动预检索（recall）+ P2 standing 规定层 + Ysera 守护者集成。
 *
 * 全部挂在 agent/pre-step waterfall 钩子上，执行顺序（同一 try/catch fail-open 内）：
 *   1. Ysera：预筛命中的消息**异步委托**本会话常驻 Ysera 子代理判读（不阻塞本轮；
 *      结果经子代理 turn 结束监听回传并暂存报告，下一轮注入）；
 *   2. standing：无条件注入 _standing/ 规定（首轮 + 内容签名变化 + 每 N 轮兜底）；
 *   3. autoRecall：按查询检索规律记忆并注入（沿用 P1 的冷却机制）；
 *   4. Ysera 报告：上轮判读已应用时，注入中性"已更新记忆库"报告。
 *
 * 安全设计（对齐 DSH 官方 dsh-plan-mode 的 pre-step 监听器）：
 * - fail-open：任何异常只记日志并原样返回 decision，绝不抛错拖垮 agent 循环；
 * - autoRecall=false（默认）时跳过规律注入；standing/ysera 只读或受配置开关控制。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { NoteStore } from './store.js'
import type { Config } from './config.js'
import type { MemoryNote } from './note.js'
import { renderMemoryContext, renderStandingBlock } from './tools.js'
import type { YseraAgent } from './ysera-agent.js'

/** agent/pre-step 载荷的宽松结构（避免依赖未发布的精确类型）。 */
export interface PreStepPayload {
  agent: { id: string }
  messages: Array<{ role?: string; content?: Array<{ type?: string; text?: string }> }>
  turn: number
  step: number
  signal?: AbortSignal
}

/** pre-step 默认链返回的决策（与 dsh-agent 的 PreStepDecision 一致）。 */
export type PreStepDecision = { kind: 'reject' } | { kind: 'enter'; messages: UserMessage[] }

/** 冷却记录：同一 agent 最近一次注入的查询与轮次。 */
export interface CooldownEntry {
  hash: string
  turn: number
}

/** standing 注入状态：内容签名与最近注入轮次。 */
export interface StandingState {
  signature: string
  turn: number
}

/**
 * 从消息列表提取最新的真实用户文本。
 * 跳过：assistant 消息、无文本块的消息（如工具结果 role=user 但 content 为 tool-result 块）。
 */
export function extractLatestUserText(messages: PreStepPayload['messages']): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'user' || !Array.isArray(msg.content)) continue
    const texts = msg.content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
    if (texts.length > 0) return texts.join('\n')
  }
  return ''
}

/** 简单查询哈希（冷却去重用；非加密用途）。 */
export function queryHash(text: string): string {
  let h = 0
  for (let i = 0; i < text.length; i++) {
    h = (h * 31 + text.charCodeAt(i)) | 0
  }
  return String(h)
}

/** 是否命中冷却（同一查询且轮次差小于阈值）。cooldownTurns<=0 表示不冷却。 */
export function withinCooldown(last: CooldownEntry | undefined, turn: number, hash: string, cooldownTurns: number): boolean {
  if (!last || cooldownTurns <= 0) return false
  return last.hash === hash && turn - last.turn < cooldownTurns
}

/** standing 内容签名：id + updated + 正文长度（变化即重注入）。 */
export function standingSignature(notes: MemoryNote[]): string {
  return notes.map((n) => `${n.id}:${n.updated}:${n.body.length}`).join('|')
}

/** 是否需要注入 standing：首轮 / 签名变化 / 距上次超过兜底轮数。 */
export function shouldInjectStanding(state: StandingState | undefined, turn: number, signature: string, reinjectEvery: number): boolean {
  if (signature === '') return false // 无规定不注入
  if (!state) return true // 首轮
  if (state.signature !== signature) return true // 内容变化
  if (reinjectEvery > 0 && turn - state.turn >= reinjectEvery) return true // 兜底
  return false
}

/** 渲染记忆列表为注入用的 user 消息（与 /memory-recall 同格式）。 */
export function renderMemoryMessage(notes: Array<{ id: string; title: string; type: string; status: string; score: number; path: string[]; body: string }>): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text: renderMemoryContext(notes) }],
    source: { kind: 'plugin', plugin: 'memory-cluster' },
  })
}

/** 渲染 standing 块为注入用的 user 消息。 */
export function renderStandingMessage(block: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text: block }],
    source: { kind: 'plugin', plugin: 'memory-cluster' },
  })
}

/** 追加一条 pre-step trace 到 `<vault>/AgentMemories/_system/recall-trace.jsonl`。写入失败静默忽略。 */
export async function writeTrace(store: NoteStore, entry: Record<string, unknown>): Promise<void> {
  if (!store.configured) return
  try {
    const file = join(store.memoryDir, '_system', 'recall-trace.jsonl')
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, 'utf8')
  } catch {
    // trace 写入失败不影响主流程（fail-open）
  }
}

export function registerRecall(ctx: Context, store: NoteStore, config: Config, yseraAgent: YseraAgent): void {
  /** 冷却表：agentId -> 最近注入记录。 */
  const cooldown = new Map<string, CooldownEntry>()
  /** standing 注入状态表：agentId -> { signature, turn }。 */
  const standingState = new Map<string, StandingState>()

  ctx.on('agent/pre-step', async (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => {
    // 先跑默认链。next() 本身失败时按 reject 处理，不让本插件影响链的语义。
    const decision: PreStepDecision = await next().catch((error: unknown) => {
      ctx.logger.warn('memory-cluster: agent/pre-step next() 失败: %o', error)
      return { kind: 'reject' }
    })

    // fail-open：默认链 reject 或已中止 → 原样返回
    if (decision.kind !== 'enter' || payload.signal?.aborted) return decision

    // 此后所有逻辑都在 try/catch 内：任何异常只记日志并原样返回 decision，
    // 绝不让记忆插件的观察/注入行为影响 agent 循环。
    try {
      const query = extractLatestUserText(payload.messages).trim()
      const agentId = payload.agent.id
      const traceBase = {
        turn: payload.turn,
        step: payload.step,
        agent: agentId,
        messages: payload.messages.length,
        query: query.slice(0, 80),
      }
      if (config.recallTrace) await writeTrace(store, { ...traceBase, injected: false })

      // spike 模式：全部关闭时只观察载荷，不注入
      if (!config.autoRecall && !config.standingEnabled && !config.guardianEnabled) {
        ctx.logger.info(
          'memory-cluster: pre-step 观察 turn=%d step=%d agent=%s messages=%d 用户文本=%s',
          payload.turn,
          payload.step,
          agentId,
          payload.messages.length,
          query.slice(0, 40) || '(空)',
        )
        return decision
      }

      // 只在每轮第一 step 处理（后续 step 是工具结果循环，extractLatestUserText 也会返回空）
      if (payload.step !== 1) return decision
      if (query.length < 2) return decision

      const extras: UserMessage[] = []

      // 1. Ysera：预筛命中的消息异步委托本会话常驻子代理判读（不阻塞本轮）
      if (config.guardianEnabled) {
        void yseraAgent.handleUserMessage(payload.agent as unknown as Agent, query)
      }

      // 2. standing 规定层：首轮 / 变化 / 兜底 无条件注入
      if (config.standingEnabled) {
        const standingNotes = await store.listStanding()
        const signature = standingSignature(standingNotes)
        const state = standingState.get(agentId)
        if (shouldInjectStanding(state, payload.turn, signature, config.standingReinjectEvery)) {
          const block = renderStandingBlock(standingNotes, config.standingMaxNotes, config.standingCharBudget)
          if (block) {
            extras.push(renderStandingMessage(block))
            standingState.set(agentId, { signature, turn: payload.turn })
          }
        }
      }

      // 3. autoRecall：规律记忆查询注入（沿用 P1 冷却）
      if (config.autoRecall) {
        const hash = queryHash(query)
        if (!withinCooldown(cooldown.get(agentId), payload.turn, hash, config.autoRecallCooldownTurns)) {
          const notes = await store.search(query, { limit: config.recallLimit })
          if (notes.length > 0) {
            extras.push(renderMemoryMessage(notes.map((n) => ({
              id: n.id,
              title: n.title,
              type: n.type,
              status: n.status,
              score: n.score,
              path: n.path,
              body: n.body,
            }))))
            cooldown.set(agentId, { hash, turn: payload.turn })
            if (config.recallTrace) await writeTrace(store, { ...traceBase, injected: true, notes: notes.length })
          }
        }
      }

      // 4. Ysera 报告：上轮判读已应用时注入（中性文案）
      if (config.guardianEnabled) {
        const reports = yseraAgent.takePendingReports(agentId)
        if (reports && reports.length > 0) {
          extras.push(renderStandingMessage(`<guardian-report>\n已更新记忆库：\n${reports.map((r) => `- ${r}`).join('\n')}\n</guardian-report>`))
        }
      }

      if (extras.length === 0) return decision
      ctx.logger.info('memory-cluster: pre-step 注入 %d 条附加消息 turn=%d agent=%s', extras.length, payload.turn, agentId)
      return { kind: 'enter', messages: [...decision.messages, ...extras] }
    } catch (error) {
      // fail-open：任何异常不注入、不抛错
      if (config.recallTrace) {
        await writeTrace(store, {
          turn: payload.turn,
          step: payload.step,
          agent: payload.agent.id,
          messages: payload.messages.length,
          injected: false,
          error: String(error).slice(0, 120),
        })
      }
      ctx.logger.warn('memory-cluster: 自动预检索失败，跳过注入: %o', error)
      return decision
    }
  })
}
