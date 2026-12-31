/**
 * `@mydsh/auto-review` 插件入口：在保留工作区沙箱与人工审批瀑布的前提下挂载单次提权自动审核协调器。
 * 运行在后台 Runtime 进程；插件卸载时通过 `ctx.effect` 释放协调器持有的取消控制器与上下文追踪器。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { registerReviewAudit } from './audit.ts'
import { registerReviewContext } from './context.ts'
import { AutoReviewCoordinator } from './coordinator.ts'
import { BALANCED_PRESET, CONSERVATIVE_PRESET } from './policy.ts'

/** Cordis 插件名称。 */
export const name = 'mydsh-auto-review'

/** 默认保守自动审核预设标识。 */
export const PRESET = CONSERVATIVE_PRESET

export { BALANCED_PRESET }

/** 本插件运行所需的后台宿主服务依赖声明。 */
export const inject = [
  'approval',
  'llm',
  'tools',
  'permissionPresets',
  'sandboxPolicy',
  'sessionProjections',
]

/** 自动审核插件运行时配置项。 */
export interface Config {
  timeoutMs: number
}

/** 自动审核插件配置的 Schemastery 校验与默认值定义（默认超时 60 秒，上限 120 秒）。 */
export const Config: z<Config> = z.object({
  timeoutMs: z.number().step(1).min(1).max(120_000).default(60_000),
})

/**
 * 将单次提权自动审核投影与审批拦截链路挂载到当前 Cordis 上下文。
 * 插件卸载或会话权限变化时自动撤回在途审核，不保留迟到授权。
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const reviewContext = await registerReviewContext(ctx)
  await registerReviewAudit(ctx)

  const coordinator = new AutoReviewCoordinator(ctx, reviewContext, config.timeoutMs)
  ctx.effect(() => () => {
    coordinator.dispose()
  })

  ctx.on('tools/execute', (exec, next) => coordinator.wrapToolExecution(exec, next), {
    prepend: true,
  })
  ctx.on('tools/result', (exec, result) => {
    coordinator.observeToolResult(exec, result)
  })
  ctx.on('tools/background-sandbox', (exec, facts) => {
    coordinator.observeBackgroundSandbox(exec, facts)
  })
  ctx.on('approval/request', (request, next) => coordinator.handleApprovalRequest(request, next), {
    prepend: true,
  })
}
