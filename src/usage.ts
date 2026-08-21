/**
 * P4 使用记录（usage）：opened——模型实际引用了哪些记忆。
 *
 * 通过订阅 `session/event`（实时、不扫描全量会话），当工作会话产生
 * assistant/message 时扫描其中出现的 mem-id，记录 usage:opened。
 * offered（注入）在 recall.ts 注入时记录；helpful/unhelpful 由 Merithra
 * 证据提炼时输出的 usage_observations 提供（见 evidence.ts）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'
import type { NoteStore } from './store.js'
import type { YseraAgent } from './ysera-agent.js'

const MEM_ID_RE = /\bmem-\d{8}-[0-9a-f]{8}\b/gi

/** 从文本中提取去重的记忆 id 引用。 */
export function extractMemoryIds(text: string): string[] {
  if (!text) return []
  return [...new Set(text.match(MEM_ID_RE)?.map((s) => s.toLowerCase()) ?? [])]
}

export function registerUsage(ctx: Context, store: NoteStore, yseraAgent: YseraAgent): void {
  ctx.on('session/event', (session: { id?: unknown }, event: { type?: string }) => {
    if (!store.configured) return
    if (event.type !== 'assistant/message') return
    const sessionId = String(session?.id ?? '')
    if (!sessionId || yseraAgent.isChild(sessionId)) return
    try {
      const text = extractSessionEventText(event as never) ?? ''
      for (const id of extractMemoryIds(text)) {
        void store.logUsage('opened', id, sessionId)
      }
    } catch {
      // 单条事件解析失败忽略
    }
  })
}
