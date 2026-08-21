/**
 * MemoryCluster — DeepSeek Harness (DSH) 长期记忆插件。
 *
 * v0.2（G9）：
 * - 载体：用户 Obsidian Vault 的 `AgentMemories/` 目录（WebDAV 多端同步）；
 * - 记忆分两类：规定（standing，`_standing/`，仅用户写，无条件注入）与规律（动态分数池）；
 * - 规律记忆动态分数（user 源 5 / agent 源 3，实践 ±1，10 固化待审、0 删除、active 20 分、
 *   归零锁定待复核），加减分与审阅决定由记忆守护者统一执行；
 * - 守护者 = 每会话常驻子代理（LLM 判读反馈/审阅意图）+ 插件确定性应用（审计留痕）；
 * - 工具：memory_search（检索）、memory_add（写入候选）；命令：/memory-recall、
 *   /memory-standing、/memory-review；
 * - 事件日志：_system/events.jsonl（append-only 审计，P4 事件日志种子）。
 *
 * 使用：bundle 行 config 中设置 memoryVaultPath 后即可用。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Config, DEFAULT_CONFIG } from './config.js'
import { NoteStore } from './store.js'
import { registerTools } from './tools.js'
import { registerCommands } from './commands.js'
import { registerRecall } from './recall.js'
import { registerEvidence } from './evidence.js'
import { registerUsage } from './usage.js'
import { createAgentSessionStore } from './persistent-agent.js'
import { YseraAgent } from './ysera-agent.js'
import { MerithraAgent } from './merithra-agent.js'

export const name = 'memory-cluster'
export const inject = ['tools', 'commands', 'subagents', 'sessionQuery', 'userQuestions']

export function apply(ctx: Context, config?: Partial<Config>): void {
  const merged: Config = { ...DEFAULT_CONFIG, ...config }
  const store = new NoteStore(merged.memoryVaultPath)
  const shared = createAgentSessionStore(store)
  const yseraAgent = new YseraAgent(ctx, store, merged, shared)
  const merithraAgent = new MerithraAgent(ctx, store, merged, shared)
  void yseraAgent.init()
  void merithraAgent.init()
  registerTools(ctx, store, merged.recallLimit, yseraAgent)
  registerCommands(ctx, store, merged)
  registerRecall(ctx, store, merged)
  registerEvidence(ctx, store, merged, merithraAgent)
  registerUsage(ctx, store, yseraAgent)
  ctx.logger.info(
    store.configured
      ? `MemoryCluster 已加载，记忆库：${store.memoryDir}（autoRecall=${merged.autoRecall} standing=${merged.standingEnabled} guardian=${merged.guardianEnabled}）`
      : 'MemoryCluster 已加载，但未配置 memoryVaultPath（记忆功能暂时不可用）',
  )
}

export { Config }
export { NoteStore }
export { YseraAgent }
export { MerithraAgent }
export { parseJudgeJson, applyOperation, type OperationKind } from './ysera.js'
export type { MemoryNote } from './note.js'
