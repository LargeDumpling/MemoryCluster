import z from '@deepseek-ai/schemastery'

/** MemoryCluster 插件配置（bundle 行 config 的 schema）。 */
export interface Config {
  /** Obsidian Vault 绝对路径；记忆库位于 `<memoryVaultPath>/AgentMemories/`。空串表示未配置。 */
  memoryVaultPath: string
  /** /memory-recall 与 memory_search 默认返回的记忆条数上限。 */
  recallLimit: number
  /**
   * 任务前自动预检索（P1）：挂载 agent/pre-step 钩子，每轮开始自动检索并注入记忆。
   * 默认 false（只观察记录，不注入）——验证钩子行为后再开启，避免影响现有功能。
   */
  autoRecall: boolean
  /** 同一查询（按哈希）在多少轮内不重复注入，避免每轮重复烧 token。 */
  autoRecallCooldownTurns: number
  /**
   * 调试 trace：为 true 时每次 pre-step 把观察/注入记录追加写到
   * `<vault>/AgentMemories/_system/recall-trace.jsonl`（append-only，事件日志雏形）。
   */
  recallTrace: boolean
  /** standing 规定层开关：无条件注入 `_standing/` 中的禁令。 */
  standingEnabled: boolean
  /** standing 注入条数硬上限（超出部分截断并在注入块中明示）。 */
  standingMaxNotes: number
  /** standing 注入总字符预算（超出截断并明示）。 */
  standingCharBudget: number
  /** standing 兜底重注入轮数：距上次注入超过该值则强制重注入。 */
  standingReinjectEvery: number
  /** 记忆守护者（L1）开关：识别显式反馈并自动加减分/处理审阅决定。 */
  guardianEnabled: boolean
  /** L2 证据 Worker 开关：每 N 轮把对话片段交 Merithra 提炼候选记忆。 */
  evidenceEnabled: boolean
  /** 证据提炼的回合间隔（每多少轮检查一次）。 */
  evidenceEveryTurns: number
  /** P1/P4：入库前去重/整合（与现有记忆标题相似则不新建，记 reiterate 强化信号）。 */
  evidenceDedup: boolean
  /** P2：用户纠正即时提取（含纠正特征的消息不等周期立即触发一次提炼）。 */
  evidenceCorrectionTrigger: boolean
  /** P2：纠正触发的最小回合间隔（防刷屏）。 */
  correctionCooldownTurns: number
}

export const Config = z.object({
  memoryVaultPath: z.string().description('Obsidian Vault 绝对路径（记忆库 = <vault>/AgentMemories/）。留空则记忆功能不启用'),
  recallLimit: z.number().default(8).description('预检索返回的记忆条数上限'),
  autoRecall: z.boolean().default(false).description('任务前自动预检索（agent/pre-step 钩子，默认关闭=仅观察记录）'),
  autoRecallCooldownTurns: z.number().default(3).description('同一查询的最小冷却轮数，避免每轮重复注入'),
  recallTrace: z.boolean().default(false).description('调试：把每次 pre-step 记录追加到 _system/recall-trace.jsonl'),
  standingEnabled: z.boolean().default(true).description('standing 规定层：无条件注入 _standing/ 中的禁令（默认开启）'),
  standingMaxNotes: z.number().default(20).description('standing 注入条数硬上限'),
  standingCharBudget: z.number().default(2000).description('standing 注入总字符预算'),
  standingReinjectEvery: z.number().default(10).description('standing 兜底重注入间隔（轮数）'),
  guardianEnabled: z.boolean().default(true).description('记忆守护者：预筛反馈并委托常驻子代理判读，自动加减分与审阅决定处理（默认开启）'),
  evidenceEnabled: z.boolean().default(true).description('证据 Worker：每 N 轮把对话片段交 Merithra 提炼候选记忆（默认开启）'),
  evidenceEveryTurns: z.number().default(10).description('证据提炼回合间隔（每多少轮检查一次）'),
  evidenceDedup: z.boolean().default(true).description('入库前去重/整合：标题相似则不新建，记 reiterate 强化信号'),
  evidenceCorrectionTrigger: z.boolean().default(true).description('用户纠正即时提取：不等周期立即触发一次提炼'),
  correctionCooldownTurns: z.number().default(3).description('纠正触发的最小回合间隔（防刷屏）'),
})

export const DEFAULT_CONFIG: Config = {
  memoryVaultPath: '',
  recallLimit: 8,
  autoRecall: false,
  autoRecallCooldownTurns: 3,
  recallTrace: false,
  standingEnabled: true,
  standingMaxNotes: 20,
  standingCharBudget: 2000,
  standingReinjectEvery: 10,
  guardianEnabled: true,
  evidenceEnabled: true,
  evidenceEveryTurns: 10,
  evidenceDedup: true,
  evidenceCorrectionTrigger: true,
  correctionCooldownTurns: 3,
}
