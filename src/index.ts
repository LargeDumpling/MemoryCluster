import { Context } from 'cordis'

export const name = 'memory-cluster'

/**
 * MemoryCluster 骨架入口。
 * TODO: 正式实现时在此注册记忆服务（isolate realm）、工具、命令与事件监听。
 */
export function apply(ctx: Context) {
  ctx.logger.info('MemoryCluster: 记忆服务已加载（骨架）')
}
