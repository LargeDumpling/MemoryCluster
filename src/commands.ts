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
        'standing 规定层：',
        `预算：${notes.length}/${config.standingMaxNotes} 条，约 ${totalChars}/${config.standingCharBudget} 字符`,
        '',
        block,
      ]
      return { kind: 'success', text: lines.join('\n') }
    },
  })

  ctx.commands.register({
    name: 'memory-review',
    description: '查看审阅清单（固化待转 active 的候选 / 分数归零待复核的 active）',
    handler: async (): Promise<CommandResult> => {
      if (!store.configured) {
        return { kind: 'error', text: '记忆库未配置：请先设置 memoryVaultPath。' }
      }
      const queue = await store.reviewQueue()
      const lines = [
        '记忆审阅清单：',
        '',
      ]
      if (queue.frozen.length === 0 && queue.locked.length === 0) {
        lines.push('（空）没有待处理的记忆。')
        lines.push('候选分数达到 10 会自动固化进入此清单；active 分数归零会锁定待复核。')
        return { kind: 'success', text: lines.join('\n') }
      }
      if (queue.frozen.length > 0) {
        lines.push(`【已固化的候选】${queue.frozen.length} 条（分数已冻结，待决定：转 active 或拒绝）`)
        for (const note of queue.frozen) {
          lines.push(`- ${note.id}「${note.title}」（分数 ${note.score}）→ 回复「${note.id} 转 active」或「${note.id} 拒绝」`)
        }
        lines.push('')
      }
      if (queue.locked.length > 0) {
        lines.push(`【已锁定的记忆】${queue.locked.length} 条（active 分数归零，待决定：删除或重置）`)
        for (const note of queue.locked) {
          lines.push(`- ${note.id}「${note.title}」（分数 ${note.score}）→ 回复「${note.id} 删除」或「${note.id} 重置」`)
        }
      }
      lines.push('')
      lines.push('在对话中回复你的决定即可，处理结果会同步在回复中。')
      return { kind: 'success', text: lines.join('\n') }
    },
  })

  ctx.commands.register({
    name: 'memory-retrospective',
    description: '每日内省：候选分数分布、接近固化线的记忆、近 7 天新增、待复核提醒',
    handler: async (): Promise<CommandResult> => {
      if (!store.configured) {
        return { kind: 'error', text: '记忆库未配置：请先设置 memoryVaultPath。' }
      }
      const notes = await store.list()
      const standingCount = (await store.listStanding()).length
      const today = new Date().toISOString().slice(0, 10)
      const weekAgoDate = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10)

      const candidates = notes.filter((n) => n.status === 'candidate')
      const actives = notes.filter((n) => n.status === 'active')
      const locked = notes.filter((n) => n.status === 'locked')
      const frozen = candidates.filter((n) => n.frozen)
      const testing = candidates.filter((n) => !n.frozen)

      const low = testing.filter((n) => n.score <= 3)
      const mid = testing.filter((n) => n.score >= 4 && n.score <= 6)
      const high = testing.filter((n) => n.score >= 7)
      const nearFreeze = [...high].sort((a, b) => b.score - a.score)
      const recent = [...candidates]
        .filter((n) => n.created >= weekAgoDate)
        .sort((a, b) => (a.created < b.created ? 1 : -1))

      const lines = [
        `记忆库内省（${today}）：`,
        `规律记忆共 ${notes.length} 条（候选 ${candidates.length} / active ${actives.length} / locked ${locked.length}）+ 规定 ${standingCount} 条`,
        `候选分数分布：1-3分 ${low.length} 条 ｜ 4-6分 ${mid.length} 条 ｜ 7-9分 ${high.length} 条 ｜ 已冻结 ${frozen.length} 条`,
        '',
      ]
      if (nearFreeze.length > 0) {
        lines.push(`【接近固化线（≥7 分，达到 10 将进入审阅清单）】${nearFreeze.length} 条：`)
        for (const note of nearFreeze) {
          lines.push(`- ${note.id}「${note.title}」（${note.score} 分，${note.source} 源）`)
        }
        lines.push('')
      }
      if (recent.length > 0) {
        lines.push(`【近 7 天新增候选】${recent.length} 条：`)
        for (const note of recent) {
          lines.push(`- ${note.id}「${note.title}」（${note.score} 分，${note.created}）`)
        }
        lines.push('')
      }
      if (locked.length > 0) {
        lines.push(`【待复核】${locked.length} 条 active 分数归零已锁定 → 用 /memory-review 处理（删除或重置）。`)
        lines.push('')
      }
      if (frozen.length > 0) {
        lines.push(`【待审阅】${frozen.length} 条候选已固化 → 用 /memory-review 处理（转 active 或拒绝）。`)
        lines.push('')
      }
      if (nearFreeze.length === 0 && recent.length === 0 && locked.length === 0 && frozen.length === 0) {
        lines.push('没有需要关注的项目：无接近固化线的候选、无新增、无待复核。')
      }
      lines.push('')
      lines.push('审阅入口：/memory-review')
      return { kind: 'success', text: lines.join('\n') }
    },
  })
}

async function countNotes(store: NoteStore): Promise<number> {
  return (await store.list()).length
}
