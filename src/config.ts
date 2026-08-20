import z from '@deepseek-ai/schemastery'

/** MemoryCluster 插件配置（bundle 行 config 的 schema）。 */
export interface Config {
  /** Obsidian Vault 绝对路径；记忆库位于 `<memoryVaultPath>/AgentMemories/`。空串表示未配置。 */
  memoryVaultPath: string
  /** /memory-recall 与 memory_search 默认返回的记忆条数上限。 */
  recallLimit: number
}

export const Config = z.object({
  memoryVaultPath: z.string().description('Obsidian Vault 绝对路径（记忆库 = <vault>/AgentMemories/）。留空则记忆功能不启用'),
  recallLimit: z.number().default(8).description('预检索返回的记忆条数上限'),
})

export const DEFAULT_CONFIG: Config = {
  memoryVaultPath: '',
  recallLimit: 8,
}
