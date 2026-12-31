/**
 * 自动审核权限上下文投影：从同一份 Session 事件日志增量折叠人类授权、项目约束与摘要检查点。
 * 运行在后台 Runtime 进程；通过 `ctx.sessionProjections` 注册只读投影，生命周期跟随 Cordis 插件上下文。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { MAX_CONTEXT_BYTES } from './policy.ts'

const AUTHORITY_RESET_EVENTS = new Set([
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'plan/mode',
  'model/selection',
  'turn/start',
  'turn/end',
  'session/end-seed',
])

const contextEntrySchema = z.object({
  id: z.string(),
  role: z.enum(['human', 'parent', 'constraint', 'checkpoint', 'fact']),
  text: z.string(),
  source: z.string(),
})

/** 权限上下文投影持久化与恢复使用的 Zod 模式。 */
export const reviewContextSchema = z.object({
  revision: z.number(),
  turn: z.number(),
  open: z.boolean(),
  plan: z.boolean(),
  child: z.boolean(),
  entries: z.array(contextEntrySchema),
  bytes: z.number(),
  incomplete: z.boolean(),
})

/** 单个会话折叠后的权限审核上下文状态。 */
export type ReviewContext = z.infer<typeof reviewContextSchema>

/** 权限上下文中按来源分类的单条记录。 */
export type ContextEntry = z.infer<typeof contextEntrySchema>

/**
 * 判断未知值是否为非数组普通对象。
 * 独立工作区包有独立构建链路，无法直接引用 `src/shared/validation.ts`，在此保留最小守卫。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAuthorityMessageSource(source: unknown): boolean {
  if (!isRecord(source)) return false
  if (source.kind === 'user' || source.kind === 'agent-instructions') return true
  return source.kind === 'plugin' && source.plugin === 'agent-instructions'
}

/**
 * 判断某条会话事件是否改变了当前授权代次。
 * 权限预设、沙箱模式、计划模式、模型切换、轮次边界及新用户/指令消息均会推进代次，撤回在途自动与人工授权。
 */
export function changesAuthority(event: { type: string; data: unknown }): boolean {
  if (AUTHORITY_RESET_EVENTS.has(event.type)) return true
  if (!isRecord(event.data)) return false
  if (event.type === 'command/run' && event.data.name === 'plan') return true
  if (event.type === 'agent/inbox/spliced' && Array.isArray(event.data.inserted)) {
    return event.data.inserted.some(
      message => isRecord(message) && isAuthorityMessageSource(message.source),
    )
  }
  return event.type === 'user/message' && isAuthorityMessageSource(event.data.source)
}

function classifyMessageRole(
  source: Record<string, unknown>,
  isChildSession: boolean,
): ContextEntry['role'] | undefined {
  if (source.kind === 'user') {
    return isChildSession && typeof source.rpcId !== 'string' ? 'parent' : 'human'
  }
  if (
    source.kind === 'agent-instructions' ||
    (source.kind === 'plugin' && source.plugin === 'agent-instructions')
  ) {
    return 'constraint'
  }
  if (
    source.kind === 'compaction' ||
    (source.kind === 'plugin' && String(source.plugin).includes('compaction'))
  ) {
    return 'checkpoint'
  }
  return undefined
}

function appendEntryWithinBudget(
  state: ReviewContext,
  entry: ContextEntry,
  hasNonTextContent: boolean,
): ReviewContext {
  const nextBytes = state.bytes + Buffer.byteLength(JSON.stringify(entry))
  // 达到预算时不丢弃早期禁止事项换取新消息，而是标记为不完整并迫使后续转人工。
  if (nextBytes > MAX_CONTEXT_BYTES) {
    return { ...state, incomplete: true }
  }
  return {
    ...state,
    entries: [...state.entries, entry],
    bytes: nextBytes,
    incomplete: state.incomplete || hasNonTextContent,
  }
}

/**
 * 纯函数折叠器：将单条 Session 事件归约进 `ReviewContext` 状态。
 */
export function foldReviewContext(state: ReviewContext, event: SessionEvent): ReviewContext {
  const next = changesAuthority(event) ? { ...state, revision: event.seq } : state
  const payload: unknown = event.data
  if (!isRecord(payload)) return next

  const eventType = String(event.type)
  if (eventType === 'turn/start') {
    return { ...next, open: true, turn: Number(payload.turn) }
  }
  if (eventType === 'turn/end' || eventType === 'session/end-seed') {
    return { ...next, open: false }
  }
  // 计划模式由可选插件扩展，按事件名和字段安全读取，避免引入运行期硬依赖。
  if (eventType === 'plan/mode') {
    return { ...next, plan: payload.active === true }
  }
  if (eventType === 'command/run' && payload.name === 'plan' && payload.args !== 'off') {
    return { ...next, plan: true }
  }
  if (
    event.type !== 'user/message' ||
    !isRecord(payload.source) ||
    !Array.isArray(payload.content)
  ) {
    return next
  }

  const role = classifyMessageRole(payload.source, state.child)
  if (!role) return next

  const textParts: string[] = []
  let hasNonText = false
  for (const block of payload.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else {
      hasNonText = true
    }
  }

  return appendEntryWithinBudget(
    next,
    {
      id: `${role}:${event.seq}`,
      role,
      text: textParts.join('\n'),
      source: JSON.stringify(payload.source),
    },
    hasNonText,
  )
}

/**
 * 在当前 Cordis 上下文中注册 `autoReviewContext` 会话投影，用于恢复权限上下文与授权代次。
 */
export function registerReviewContext(ctx: Context): Promise<ProjectionHandle<ReviewContext>> {
  return ctx.sessionProjections.register({
    key: 'autoReviewContext',
    stateVersion: 2,
    stateSchema: reviewContextSchema,
    init: header => ({
      revision: -1,
      turn: 0,
      open: false,
      plan: false,
      child: header.origin === 'subagent',
      entries: [],
      bytes: 0,
      incomplete: false,
    }),
    apply: foldReviewContext,
  })
}
