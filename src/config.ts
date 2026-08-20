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
}

export const Config = z.object({
  memoryVaultPath: z.string().description('Obsidian Vault 绝对路径（记忆库 = <vault>/AgentMemories/）。留空则记忆功能不启用'),
  recallLimit: z.number().default(8).description('预检索返回的记忆条数上限'),
  autoRecall: z.boolean().default(false).description('任务前自动预检索（agent/pre-step 钩子，默认关闭=仅观察记录）'),
  autoRecallCooldownTurns: z.number().default(3).description('同一查询的最小冷却轮数，避免每轮重复注入'),
})

export const DEFAULT_CONFIG: Config = {
  memoryVaultPath: '',
  recallLimit: 8,
  autoRecall: false,
  autoRecallCooldownTurns: 3,
}
