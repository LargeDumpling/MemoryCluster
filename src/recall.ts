/**
 * P1 自动预检索（recall）：挂载 agent/pre-step 钩子，每轮任务开始前自动检索记忆并注入。
 *
 * 安全设计（写法对齐 DSH 官方 dsh-plan-mode 的 pre-step 监听器）：
 * - fail-open：任何异常只记日志并原样返回 decision，绝不抛错拖垮 agent 循环；
 * - autoRecall=false（默认）时只记录观察日志（spike 模式），不注入任何内容；
 * - 冷却：同一查询（按 agent + 查询哈希）在 autoRecallCooldownTurns 轮内不重复注入。
 *
 * 注入机制：waterfall 先跑默认链拿到 decision（kind=enter），再把记忆块
 * 作为 user-role 消息追加进 decision.messages —— 模型在同一步即可看到
 * <memory-context> 块（与 /memory-recall 相同的渲染与注入格式）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { NoteStore } from './store.js'
import type { Config } from './config.js'
import { renderMemoryContext } from './tools.js'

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

/** 渲染记忆列表为注入用的 user 消息（与 /memory-recall 同格式）。 */
export function renderMemoryMessage(notes: Array<{ id: string; title: string; type: string; status: string; confidence: string; path: string[]; body: string }>): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text: renderMemoryContext(notes) }],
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

export function registerRecall(ctx: Context, store: NoteStore, config: Config): void {
  /** 冷却表：agentId -> 最近注入记录。 */
  const cooldown = new Map<string, CooldownEntry>()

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
      const traceBase = {
        turn: payload.turn,
        step: payload.step,
        agent: payload.agent.id,
        messages: payload.messages.length,
        query: query.slice(0, 80),
      }
      if (config.recallTrace) await writeTrace(store, { ...traceBase, injected: false })

      // spike 模式（autoRecall=false）：只观察载荷，不注入
      if (!config.autoRecall) {
        ctx.logger.info(
          'memory-cluster: pre-step 观察 turn=%d step=%d agent=%s messages=%d 用户文本=%s',
          payload.turn,
          payload.step,
          payload.agent.id,
          payload.messages.length,
          query.slice(0, 40) || '(空)',
        )
        return decision
      }

      // 只在每轮第一 step 注入（后续 step 是工具结果循环，extractLatestUserText 也会返回空）
      if (payload.step !== 1) return decision
      if (query.length < 2) return decision

      const agentId = payload.agent.id
      const hash = queryHash(query)
      if (withinCooldown(cooldown.get(agentId), payload.turn, hash, config.autoRecallCooldownTurns)) {
        return decision
      }

      const notes = await store.search(query, { limit: config.recallLimit })
      if (notes.length === 0) return decision

      const memoryMessage = renderMemoryMessage(notes.map((n) => ({
        id: n.id,
        title: n.title,
        type: n.type,
        status: n.status,
        confidence: n.confidence,
        path: n.path,
        body: n.body,
      })))
      cooldown.set(agentId, { hash, turn: payload.turn })
      if (config.recallTrace) await writeTrace(store, { ...traceBase, injected: true, notes: notes.length })
      ctx.logger.info('memory-cluster: 自动预检索注入 %d 条记忆 turn=%d agent=%s', notes.length, payload.turn, agentId)
      return { kind: 'enter', messages: [...decision.messages, memoryMessage] }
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
