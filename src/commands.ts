/**
 * MemoryCluster 命令：/memory-recall（任务前预检索）。
 *
 * 用法：/memory-recall <任务描述>
 * 行为：按任务描述检索 active 记忆，渲染成 <memory-context> 注入块，
 * 通过 agent.inject() 送进当前会话的模型可见上下文。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Config } from './config.js'
import type { NoteStore } from './store.js'
import { renderMemoryContext } from './tools.js'

/** 注入块总字符预算（MVP 默认，与设计文档 1500 字符一致）。 */
export const CONTEXT_BUDGET = 1500

export function registerCommands(ctx: Context, store: NoteStore, config: Config): void {
  ctx.commands.register({
    name: 'memory-recall',
    description: '任务前预检索：按任务描述检索长期记忆库，把高相关记忆注入当前会话',
    input: { hint: '[任务描述]' },
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      if (!store.configured) {
        return {
          kind: 'error',
          text: '记忆库未配置：请在插件配置（cordis.patch.yml 的 memory-cluster 行或设置面板）中设置 memoryVaultPath 为你的 Obsidian Vault 绝对路径。',
        }
      }
      const query = invocation.rawInput.trim()
      if (query === '') {
        return { kind: 'error', text: '用法：/memory-recall <任务描述>' }
      }
      const notes = await store.search(query, { limit: config.recallLimit })
      if (notes.length === 0) {
        return { kind: 'success', text: `未找到与「${query.slice(0, 60)}」相关的 active 记忆（已检索 ${await countNotes(store)} 条）。` }
      }
      let block = renderMemoryContext(notes)
      let injected = notes.length
      while (block.length > CONTEXT_BUDGET && injected > 1) {
        injected -= 1
        block = renderMemoryContext(notes.slice(0, injected))
      }
      if (block.length > CONTEXT_BUDGET) {
        block = `${block.slice(0, CONTEXT_BUDGET - 60)}…（预算已满，详见记忆库）\n</memory-context>`
      }
      invocation.agent.inject(createUserMessage({
        content: [{ type: 'text', text: block }],
        source: { kind: 'plugin', plugin: 'memory-cluster' },
      }))
      const injectedNote = injected < notes.length ? `（预算内注入 ${injected} 条，共命中 ${notes.length} 条）` : ''
      const titles = notes.slice(0, injected).map((note) => note.title).join('、')
      return { kind: 'success', text: `已注入 ${injected} 条相关记忆到会话上下文${injectedNote}：${titles}` }
    },
  })
}

async function countNotes(store: NoteStore): Promise<number> {
  return (await store.list()).length
}
