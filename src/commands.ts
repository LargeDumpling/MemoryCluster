/**
 * MemoryCluster 命令：
 * - /memory-recall：任务前预检索（规律记忆，注入 <memory-context>）；
 * - /memory-standing：查看 standing 规定层内容与预算占用；
 * - /memory-review：召唤记忆守护者 Ysera——列出审阅清单（frozen 候选 / locked 候选），
 *   用户回复审阅决定（如「mem-xxx 转 active」「mem-xxx 拒绝」「mem-xxx 删除」「mem-xxx 重置」），
 *   Ysera 在 pre-step 钩子中处理并回报告。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Config } from './config.js'
import type { NoteStore } from './store.js'
import { renderMemoryContext, renderStandingBlock } from './tools.js'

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
        return { kind: 'success', text: `未找到与「${query.slice(0, 60)}」相关的记忆（已检索 ${await countNotes(store)} 条）。` }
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

  ctx.commands.register({
    name: 'memory-standing',
    description: '查看 standing 规定层：当前注入的禁令/偏好与预算占用',
    handler: async (): Promise<CommandResult> => {
      if (!store.configured) {
        return { kind: 'error', text: '记忆库未配置：请先设置 memoryVaultPath。' }
      }
      const notes = await store.listStanding()
      if (notes.length === 0) {
        return { kind: 'success', text: 'standing 规定层为空——还没有任何禁令/偏好。\n新增方式：在 Obsidian 的 AgentMemories/_standing/ 下新建 Note（frontmatter 写 type: standing），内容为规则/触发/行动/边界/证据五段。' }
      }
      const block = renderStandingBlock(notes, config.standingMaxNotes, config.standingCharBudget)
      const totalChars = notes.reduce((sum, n) => sum + n.body.length, 0)
      const lines = [
        'standing 规定层（Ysera 守护）：',
        `预算：${notes.length}/${config.standingMaxNotes} 条，约 ${totalChars}/${config.standingCharBudget} 字符`,
        '',
        block,
      ]
      return { kind: 'success', text: lines.join('\n') }
    },
  })

  ctx.commands.register({
    name: 'memory-review',
    description: '召唤记忆守护者 Ysera：查看审阅清单（固化待转 active 的候选 / 分数归零待复核的 active）',
    handler: async (): Promise<CommandResult> => {
      if (!store.configured) {
        return { kind: 'error', text: '记忆库未配置：请先设置 memoryVaultPath。' }
      }
      const queue = await store.reviewQueue()
      const lines = [
        '🦎 Ysera（梦境守护者）向你报告：',
        '',
      ]
      if (queue.frozen.length === 0 && queue.locked.length === 0) {
        lines.push('一切安宁——审阅清单是空的。记忆的梦境里没有需要你裁决的候选。')
        lines.push('（候选分数达到 10 会自动固化进入此清单；active 分数归零会锁定待复核。）')
        return { kind: 'success', text: lines.join('\n') }
      }
      if (queue.frozen.length > 0) {
        lines.push(`【待你裁决 · 已固化的候选】${queue.frozen.length} 条（分数已冻结，等待转 active 或拒绝）`)
        for (const note of queue.frozen) {
          lines.push(`- ${note.id}「${note.title}」（分数 ${note.score}）→ 回复「${note.id} 转 active」或「${note.id} 拒绝」`)
        }
        lines.push('')
      }
      if (queue.locked.length > 0) {
        lines.push(`【待你裁决 · 已锁定的记忆】${queue.locked.length} 条（active 分数归零，等待删除或重置）`)
        for (const note of queue.locked) {
          lines.push(`- ${note.id}「${note.title}」（分数 ${note.score}）→ 回复「${note.id} 删除」或「${note.id} 重置」`)
        }
      }
      lines.push('')
      lines.push('直接在对话中回复你的决定即可，Ysera 会处理并在处理后向你报告。')
      return { kind: 'success', text: lines.join('\n') }
    },
  })
}

async function countNotes(store: NoteStore): Promise<number> {
  return (await store.list()).length
}
