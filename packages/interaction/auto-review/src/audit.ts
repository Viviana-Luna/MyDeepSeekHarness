/**
 * 自动审核审计事件声明与 `approvalReviews` 展示投影注册。
 * 运行在后台 Runtime 进程；依托 `ctx.sessionProjections` 将审核生命周期投影到公开视图，不复制命令原文或敏感内容。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { Assessment, ReasonCode, ReviewDecision, ReviewPolicy } from './policy.ts'

const MAX_REVIEW_ITEMS = 32
const REVIEWING_REASON = '正在核对风险、授权与必要证据'

interface ReviewStartedPayload {
  version: 2
  requestId: string
  callId: string
  toolName: string
  inputHash: string
  policy: ReviewPolicy
}

interface ReviewAuditPayload {
  callId: string
  toolName: string
  inputHash: string
  decision: ReviewDecision
  reason: string
  version?: 2
  requestId?: string
  policy?: ReviewPolicy
  contextVersion?: number
  reasonCode?: ReasonCode
  provider?: string
  model?: string
  risk?: Assessment['risk']
  authorization?: Assessment['authorization']
  evidence?: string[]
}

const reviewStatusSchema = z.enum([
  'reviewing',
  'allowed-once',
  'manual',
  'approved-manually',
  'rejected',
  'failed',
  'cancelled',
])

const reviewDisplaySchema = z.object({
  requestId: z.string(),
  callId: z.string(),
  toolName: z.string(),
  status: reviewStatusSchema,
  policy: z.enum(['conservative', 'balanced']),
  reason: z.string(),
  risk: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  authorization: z.enum(['unknown', 'low', 'medium', 'high']).optional(),
})

/** 面向桌面界面与公开投影展示的单条自动审核状态摘要。 */
export type ReviewDisplay = z.infer<typeof reviewDisplaySchema>

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'approval/review-started': ReviewStartedPayload
    'approval/reviewed': ReviewAuditPayload
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    approvalReviews: ReviewDisplay[]
  }
}

function mapApprovalOutcomeToStatus(
  outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable',
): ReviewDisplay['status'] {
  if (outcome === 'allowed-once') return 'approved-manually'
  if (outcome === 'unavailable') return 'failed'
  return outcome
}

function upsertReviewEntry(state: ReviewDisplay[], item: ReviewDisplay): ReviewDisplay[] {
  const remaining = state.filter(prior => prior.requestId !== item.requestId)
  return [...remaining, item].slice(-MAX_REVIEW_ITEMS)
}

function buildStartedDisplay(data: ReviewStartedPayload): ReviewDisplay {
  return {
    requestId: data.requestId,
    callId: data.callId,
    toolName: data.toolName,
    policy: data.policy,
    status: 'reviewing',
    reason: REVIEWING_REASON,
  }
}

function buildReviewedDisplay(data: ReviewAuditPayload): ReviewDisplay {
  return {
    requestId: data.requestId ?? `legacy:${data.callId}`,
    callId: data.callId,
    toolName: data.toolName,
    policy: data.policy ?? 'conservative',
    status: data.decision,
    reason: data.reason,
    ...(data.risk ? { risk: data.risk } : {}),
    ...(data.authorization ? { authorization: data.authorization } : {}),
  }
}

function settlePendingItems(state: ReviewDisplay[]): ReviewDisplay[] {
  return state.map(item =>
    item.status === 'reviewing' || item.status === 'manual'
      ? { ...item, status: 'cancelled' as const }
      : item,
  )
}

function applyReviewProjectionEvent(state: ReviewDisplay[], event: SessionEvent): ReviewDisplay[] {
  if (event.type === 'approval/review-started') {
    return upsertReviewEntry(state, buildStartedDisplay(event.data))
  }
  if (event.type === 'approval/reviewed') {
    return upsertReviewEntry(state, buildReviewedDisplay(event.data))
  }
  if (event.type === 'approval/decided') {
    return state.map(item => {
      const isOpen = item.status === 'reviewing' || item.status === 'manual'
      if (item.requestId !== event.data.id || !isOpen) return item
      return { ...item, status: mapApprovalOutcomeToStatus(event.data.outcome) }
    })
  }
  if (event.type === 'turn/end' || event.type === 'session/end-seed') {
    return settlePendingItems(state)
  }
  return state
}

/**
 * 向会话投影服务注册 `approvalReviews`，把审核启动、审核完成、人工审批与轮次结束事件归约为最多 32 条展示记录。
 */
export async function registerReviewAudit(ctx: Context): Promise<void> {
  const listSchema = z.array(reviewDisplaySchema).max(MAX_REVIEW_ITEMS)
  const handle: ProjectionHandle<ReviewDisplay[]> = await ctx.sessionProjections.register({
    key: 'approvalReviews',
    stateVersion: 1,
    stateSchema: listSchema,
    init: () => [],
    apply: applyReviewProjectionEvent,
    wire: { viewSchema: listSchema, view: state => state },
  })
  void handle
}
