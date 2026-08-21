/**
 * MemoryCluster 命令：
 * - /memory-recall：任务前预检索（规律记忆，注入 <memory-context>）；
 * - /memory-standing：查看 standing 规定层内容与预算占用；
 * - /memory-review：列出审阅清单（frozen 候选 / locked 候选），用户回复决定由记忆守护者处理；
 * - /memory-retrospective：每日内省——逐条以交互多选题呈现待处理项，用户直接勾选审批。
 */
import type { Context } from '@deepseek-ai/cordis'
// 副作用类型导入：加载 dsh-user-questions 的 Context 增强（ctx.userQuestions）
import type {} from '@deepseek-ai/dsh-user-questions'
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
    description: '每日内省：逐条以交互多选题呈现待处理记忆，勾选即审批',
    handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
      if (!store.configured) {
        return { kind: 'error', text: '记忆库未配置：请先设置 memoryVaultPath。' }
      }
      const notes = await store.list()
      const weekAgoDate = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10)

      // 待处理项：冻结候选 / 锁定记忆 / 接近固化线（≥7 分）/ 近 7 天新增
      const frozen = notes.filter((n) => n.status === 'candidate' && n.frozen)
      const locked = notes.filter((n) => n.status === 'locked')
      const nearFreeze = notes
        .filter((n) => n.status === 'candidate' && !n.frozen && n.score >= 7)
        .sort((a, b) => b.score - a.score)
      const recent = notes
        .filter((n) => n.status === 'candidate' && !n.frozen && n.created >= weekAgoDate)
        .sort((a, b) => (a.created < b.created ? 1 : -1))

      const items: Array<{ id: string; title: string; kind: 'frozen' | 'locked' | 'nearFreeze' | 'recent' }> = [
        ...frozen.map((n) => ({ id: n.id, title: n.title, kind: 'frozen' as const })),
        ...locked.map((n) => ({ id: n.id, title: n.title, kind: 'locked' as const })),
        ...nearFreeze.map((n) => ({ id: n.id, title: n.title, kind: 'nearFreeze' as const })),
        ...recent.map((n) => ({ id: n.id, title: n.title, kind: 'recent' as const })),
      ]

      if (items.length === 0) {
        return { kind: 'success', text: '记忆库内省：没有待处理项。' }
      }

      const MAX_QUESTIONS = 10
      const shown = items.slice(0, MAX_QUESTIONS)
      const questions = shown.map((item, index) => {
        const header = { frozen: '待审阅·已固化', locked: '待复核·已锁定', nearFreeze: '接近固化线', recent: '近 7 天新增' }[item.kind]
        const options = item.kind === 'locked'
          ? [
              { label: '删除', description: '从记忆库中移除该记忆' },
              { label: '重置', description: '分数重置回 20，再观察一轮' },
              { label: '忽略', description: '本次不做处理' },
            ]
          : [
              { label: '转 active', description: '采纳该记忆（分数重置为 20）' },
              { label: '拒绝', description: '标记 rejected，不再召回（保留记录）' },
              { label: '忽略', description: '本次不做处理' },
            ]
        return {
          id: item.id,
          header: `${header} ${index + 1}/${shown.length}`,
          question: `${item.title}`,
          detail: `记忆 id：${item.id}。请选择处理方式。`,
          options,
        }
      })

      try {
        // 交互服务从调用方 agent 的作用域链解析（UI provider 挂在 web-app 作用域），
        // 且该 provider 要求传入确切的调用 agent（按 agent 会话路由问题）。
        const uq = invocation.agent.ctx.userQuestions
        const answer = await uq.ask({
          questions,
          agent: invocation.agent,
          signal: invocation.signal,
        })
        const applied: string[] = []
        for (const item of shown) {
          const found = answer.answers.find((a) => a.id === item.id)
          const selected = found?.selected?.[0] ?? '忽略'
          try {
            const note = await store.getById(item.id)
            if (!note) continue
            if (selected === '转 active' && (item.kind === 'frozen' || item.kind === 'nearFreeze' || item.kind === 'recent')) {
              const updated = await store.promoteToActive(item.id)
              applied.push(`「${item.title}」→ 已转 active（分数 ${updated.score}）`)
            } else if (selected === '拒绝' && (item.kind === 'frozen' || item.kind === 'nearFreeze' || item.kind === 'recent')) {
              await store.rejectCandidate(item.id)
              applied.push(`「${item.title}」→ 已拒绝`)
            } else if (selected === '删除' && item.kind === 'locked') {
              await store.deleteLocked(item.id)
              applied.push(`「${item.title}」→ 已删除`)
            } else if (selected === '重置' && item.kind === 'locked') {
              const updated = await store.resetLocked(item.id)
              applied.push(`「${item.title}」→ 已重置回 active（分数 ${updated.score}）`)
            }
          } catch (error) {
            ctx.logger.warn('memory-cluster: 内省处理失败 %s: %o', item.id, error)
          }
        }
        const tail = items.length > MAX_QUESTIONS ? `（另有 ${items.length - MAX_QUESTIONS} 项未展示，可再次运行）` : ''
        return applied.length > 0
          ? { kind: 'success', text: `内省已处理 ${applied.length} 项：\n${applied.join('\n')}${tail}` }
          : { kind: 'success', text: `内省完成，未应用任何更改${tail}` }
      } catch (error) {
        // 交互不可用（无 UI provider）时降级为纯文本清单
        const lines = ['记忆库内省：', '']
        for (const item of shown) {
          lines.push(`- ${item.id}「${item.title}」(${item.kind})`)
        }
        lines.push('')
        lines.push('（当前环境不支持交互式审批，请用 /memory-review 查看并回复决定）')
        return { kind: 'success', text: lines.join('\n') }
      }
    },
  })
}

async function countNotes(store: NoteStore): Promise<number> {
  return (await store.list()).length
}
