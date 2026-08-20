/**
 * MemoryCluster — DeepSeek Harness (DSH) 长期记忆插件。
 *
 * MVP v0.1：
 * - 记忆载体：用户 Obsidian Vault 的 `AgentMemories/` 目录（WebDAV 多端同步）；
 * - 工具：memory_search（检索）、memory_add（写入候选，经用户审阅后激活）；
 * - 命令：/memory-recall（任务前预检索并注入 <memory-context>）；
 * - 无 SQLite/向量层：几百条 Note 直接文件扫描即可（见设计文档 G7）。
 *
 * 使用：bundle 行 config 中设置 memoryVaultPath 后即可用。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Config, DEFAULT_CONFIG } from './config.js'
import { NoteStore } from './store.js'
import { registerTools } from './tools.js'
import { registerCommands } from './commands.js'
import { registerRecall } from './recall.js'

export const name = 'memory-cluster'
export const inject = ['tools', 'commands']

export function apply(ctx: Context, config?: Partial<Config>): void {
  const merged: Config = { ...DEFAULT_CONFIG, ...config }
  const store = new NoteStore(merged.memoryVaultPath)
  registerTools(ctx, store, merged.recallLimit)
  registerCommands(ctx, store, merged)
  registerRecall(ctx, store, merged)
  ctx.logger.info(
    store.configured
      ? `MemoryCluster 已加载，记忆库：${store.memoryDir}（autoRecall=${merged.autoRecall}）`
      : 'MemoryCluster 已加载，但未配置 memoryVaultPath（记忆功能暂时不可用）',
  )
}

export { Config }
export { NoteStore }
export type { MemoryNote } from './note.js'
