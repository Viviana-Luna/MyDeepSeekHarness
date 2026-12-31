/**
 * SSH Agent 操作权限协商器：运行在后台 Runtime，负责构造交互式确认卡（命令或 Unified Diff 预览）
 * 并经 `userQuestions` 申请单次或会话级授权。不直接发起 SSH 连接，复用 `mydshConnectionAccess` 租约体系。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import type { ConnectionLease } from '@mydsh/connection-access'
import type { ConnectionIdentity } from '@mydsh/connection-access/types'
import type { SshAgentAccessMode, SshProfile } from '../types.d.ts'
import {
  effectiveAllowSudo,
  effectiveSshMode,
  mergeSshElevations,
  sshModeLabel,
  sshModeRank,
  type SshPermissionElevation,
} from './agent-policy.ts'
import type { ClassifiedSshCommand } from './command-classifier.ts'
import type { PreparedRemoteWrite } from './sftp.ts'

/** 与前端 `SshConsentPanel` 约定的交互问题标识前缀。 */
export const SSH_CONSENT_ID_PREFIX = 'mydsh-ssh-consent:'

/** 与前端 `SshConsentPanel` 约定的 base64url 预览载荷前缀，避免命令文本冲破 Markdown 代码围栏。 */
export const SSH_PREVIEW_MARKER = 'MYDSH_SSH_PREVIEW_V1:'

/** 已通过禁用、模型开关、凭据及指纹检查的 SSH Agent 目标描述。 */
export interface ResolvedAgentSshTarget {
  readonly profile: SshProfile
  readonly connection: ConnectionIdentity
}

/** SSH 操作本次放行的授权来源标记，用于工具返回结果与轨迹审计。 */
export type SshOperationAuthorization =
  | 'readonly-allowed'
  | 'approved-once'
  | 'approved-session'
  | 'elevated-once'
  | 'elevated-session'
  | 'session-reused'

/** 为权限协商提供当前会话内存提权读写的存储回调。 */
export interface SshElevationStore {
  getElevation(
    agent: ToolRunContext['agent'],
    target: ResolvedAgentSshTarget,
  ): SshPermissionElevation | undefined
  grantElevation(
    agent: NonNullable<ToolRunContext['agent']>,
    target: ResolvedAgentSshTarget,
    elevation: SshPermissionElevation,
  ): void
}

interface PreviewPayload {
  readonly kind: 'command' | 'diff'
  readonly title: string
  readonly content: string
  readonly risks: readonly string[]
}

interface NegotiationSpec {
  readonly target: ResolvedAgentSshTarget
  readonly requiredMode: SshAgentAccessMode
  readonly usesSudo: boolean
  readonly requiresPerCallApproval: boolean
  readonly header: string
  readonly question: string
  readonly metaLines: readonly string[]
  readonly preview: PreviewPayload
  readonly allowOnceBaseLabel: string
  readonly allowSessionBaseLabel: string
}

function formatDetailWithPreview(metaLines: readonly string[], payload: PreviewPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const fenceLang = payload.kind === 'diff' ? 'diff' : 'sh'
  const lines = [
    ...metaLines.map(line => `- ${line}`),
    ...(payload.risks.length > 0 ? [`- 风险提示：${payload.risks.join('；')}`] : []),
    '',
    `\`\`\`${fenceLang}`,
    payload.content,
    '```',
    '',
    `${SSH_PREVIEW_MARKER}${encoded}`,
  ]
  return lines.join('\n')
}

function computeNeededElevation(
  profile: SshProfile,
  existing: SshPermissionElevation | undefined,
  requiredMode: SshAgentAccessMode,
  usesSudo: boolean,
): SshPermissionElevation | undefined {
  const activeMode = effectiveSshMode(profile.agentAccess.mode, existing)
  const activeSudo = effectiveAllowSudo(profile.agentAccess.allowSudo, existing)
  const needsMode = sshModeRank(requiredMode) > sshModeRank(activeMode)
  const needsSudo = usesSudo && !activeSudo
  if (!needsMode && !needsSudo) return undefined
  return {
    ...(needsMode ? { mode: requiredMode } : {}),
    ...(needsSudo ? { allowSudo: true } : {}),
  }
}

function formatElevationSummary(profile: SshProfile, elevation: SshPermissionElevation): string {
  const parts: string[] = []
  if (elevation.mode) {
    parts.push(`${sshModeLabel(profile.agentAccess.mode)} → ${sshModeLabel(elevation.mode)}`)
  }
  if (elevation.allowSudo) parts.push('临时允许本次 sudo')
  return parts.join('，')
}

function extractUserDecision(
  response: AskUserQuestionAnswer,
  questionId: string,
  allowOnceLabel: string,
  allowSessionLabel?: string,
): 'once' | 'session' | 'deny' {
  const selected = response.answers.find(item => item.id === questionId)?.selected ?? []
  if (allowSessionLabel && selected.includes(allowSessionLabel)) return 'session'
  if (selected.includes(allowOnceLabel)) return 'once'
  return 'deny'
}

async function promptSshConsent(
  ctx: Context,
  exec: ToolRunContext,
  prompt: {
    target: ResolvedAgentSshTarget
    header: string
    question: string
    detail: string
    allowOnceLabel: string
    allowSessionLabel?: string
  },
): Promise<'once' | 'session' | 'deny'> {
  const agent = ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  const questionId = `${SSH_CONSENT_ID_PREFIX}${prompt.target.profile.id}`
  const options = [
    { label: prompt.allowOnceLabel, description: '仅授权本次 SSH 操作执行一次。' },
    ...(prompt.allowSessionLabel
      ? [
          {
            label: prompt.allowSessionLabel,
            description: '当前会话内对该主机的同类常规操作免重复确认；高危与 sudo 仍会每次确认。',
          },
        ]
      : []),
    { label: '拒绝', description: '拒绝本次请求，不向远端主机发送变更。' },
  ]
  const answer = await ctx.userQuestions.ask({
    questions: [
      {
        id: questionId,
        header: prompt.header,
        question: prompt.question,
        detail: prompt.detail,
        options,
      },
    ],
    agent,
    signal: exec.signal,
  })
  return extractUserDecision(answer, questionId, prompt.allowOnceLabel, prompt.allowSessionLabel)
}

function issueLeaseAfterDecision(
  ctx: Context,
  store: SshElevationStore,
  context: {
    agent: NonNullable<ToolRunContext['agent']>
    target: ResolvedAgentSshTarget
    decision: 'once' | 'session'
    requiresPerCallApproval: boolean
    existingElevation?: SshPermissionElevation
    requestedElevation?: SshPermissionElevation
  },
): { lease: ConnectionLease; authorization: SshOperationAuthorization } {
  const needsElevation = context.requestedElevation !== undefined
  if (context.decision === 'session' && !context.requiresPerCallApproval) {
    const merged = mergeSshElevations(context.existingElevation, context.requestedElevation)
    if (needsElevation && merged) store.grantElevation(context.agent, context.target, merged)
    ctx.mydshConnectionAccess.grantSessionConsent(context.agent, {
      name: context.target.profile.name,
      connection: context.target.connection,
      dependencies: [],
    })
    const lease = ctx.mydshConnectionAccess.acquireLease(context.agent, {
      name: context.target.profile.name,
      connection: context.target.connection,
      dependencies: [],
      requireSessionConsent: true,
    })
    return { lease, authorization: needsElevation ? 'elevated-session' : 'approved-session' }
  }
  const lease = ctx.mydshConnectionAccess.acquireLease(context.agent, {
    name: context.target.profile.name,
    connection: context.target.connection,
    dependencies: [],
    requireSessionConsent: false,
  })
  return { lease, authorization: needsElevation ? 'elevated-once' : 'approved-once' }
}

async function negotiateSshLease(
  ctx: Context,
  exec: ToolRunContext,
  store: SshElevationStore,
  spec: NegotiationSpec,
): Promise<{ lease: ConnectionLease; authorization: SshOperationAuthorization }> {
  const agent = ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  const existingElevation = store.getElevation(agent, spec.target)
  const requestedElevation = computeNeededElevation(
    spec.target.profile,
    existingElevation,
    spec.requiredMode,
    spec.usesSudo,
  )
  const needsElevation = requestedElevation !== undefined
  const hasSessionConsent = ctx.mydshConnectionAccess.hasSessionConsent(
    agent,
    spec.target.connection,
    [],
  )
  if (hasSessionConsent && !needsElevation && !spec.requiresPerCallApproval) {
    const lease = ctx.mydshConnectionAccess.acquireLease(agent, {
      name: spec.target.profile.name,
      connection: spec.target.connection,
      dependencies: [],
      requireSessionConsent: true,
    })
    return { lease, authorization: 'session-reused' }
  }
  const allowOnceLabel = needsElevation ? '提权并允许本次操作' : spec.allowOnceBaseLabel
  let allowSessionLabel: string | undefined
  if (!spec.requiresPerCallApproval) {
    allowSessionLabel = needsElevation ? '本次会话允许该提权' : spec.allowSessionBaseLabel
  }
  const metaLines = [
    ...spec.metaLines,
    ...(requestedElevation
      ? [`权限提升：${formatElevationSummary(spec.target.profile, requestedElevation)}`]
      : []),
  ]
  const decision = await promptSshConsent(ctx, exec, {
    target: spec.target,
    header: needsElevation ? 'SSH 权限提权' : spec.header,
    question: spec.question,
    detail: formatDetailWithPreview(metaLines, spec.preview),
    allowOnceLabel,
    ...(allowSessionLabel ? { allowSessionLabel } : {}),
  })
  if (decision === 'deny') throw new Error('USER_REJECTED：用户拒绝了此次 SSH 操作')
  return issueLeaseAfterDecision(ctx, store, {
    agent,
    target: spec.target,
    decision,
    requiresPerCallApproval: spec.requiresPerCallApproval,
    ...(existingElevation ? { existingElevation } : {}),
    ...(requestedElevation ? { requestedElevation } : {}),
  })
}

/** 为非只读 SSH 命令协商用户授权并返回受撤销信号保护的执行租约；调用方用毕须释放一次性租约。 */
export function acquireSshExecLease(
  ctx: Context,
  exec: ToolRunContext,
  store: SshElevationStore,
  input: {
    target: ResolvedAgentSshTarget
    command: string
    cwd?: string
    classified: ClassifiedSshCommand
  },
): Promise<{ lease: ConnectionLease; authorization: SshOperationAuthorization }> {
  const { profile } = input.target
  const hostSummary = `${profile.name} (${profile.username}@${profile.host}:${profile.port})`
  return negotiateSshLease(ctx, exec, store, {
    target: input.target,
    requiredMode: input.classified.requiredMode,
    usesSudo: input.classified.usesSudo,
    requiresPerCallApproval: input.classified.requiresPerCallApproval,
    header: 'SSH 命令执行确认',
    question: `允许在服务器「${profile.name}」执行以下 SSH 命令吗？`,
    metaLines: [
      `服务器：${hostSummary}`,
      ...(input.cwd ? [`工作目录：${input.cwd}`] : []),
      `当前档位：${sshModeLabel(profile.agentAccess.mode)}`,
    ],
    preview: {
      kind: 'command',
      title: '待执行 SSH 命令',
      content: input.command,
      risks: input.classified.risks,
    },
    allowOnceBaseLabel: '允许本次执行',
    allowSessionBaseLabel: '本次会话允许该主机常规操作',
  })
}

/** 为 SFTP 远程文件变更协商用户授权并返回执行租约；涉及系统或 `.ssh` 目录时强制单次确认。 */
export function acquireSshWriteLease(
  ctx: Context,
  exec: ToolRunContext,
  store: SshElevationStore,
  input: {
    target: ResolvedAgentSshTarget
    prepared: PreparedRemoteWrite
    mode: 'replace' | 'overwrite'
  },
): Promise<{ lease: ConnectionLease; authorization: SshOperationAuthorization }> {
  const { profile } = input.target
  const hostSummary = `${profile.name} (${profile.username}@${profile.host}:${profile.port})`
  let actionLabel = '新建'
  if (input.prepared.existed) {
    actionLabel = input.mode === 'replace' ? '局部修改' : '覆写'
  }
  const requiresPerCallApproval = input.prepared.risks.some(risk => risk.includes('强制单次确认'))
  return negotiateSshLease(ctx, exec, store, {
    target: input.target,
    requiredMode: 'standard',
    usesSudo: false,
    requiresPerCallApproval,
    header: 'SSH 远程文件修改确认',
    question: `允许在服务器「${profile.name}」${actionLabel}文件 ${input.prepared.resolvedPath} 吗？`,
    metaLines: [
      `服务器：${hostSummary}`,
      `目标文件：${input.prepared.resolvedPath}`,
      `变更统计：+${input.prepared.addedLines} / -${input.prepared.removedLines} 行（写入后 ${input.prepared.nextBytes} 字节）`,
      `当前档位：${sshModeLabel(profile.agentAccess.mode)}`,
    ],
    preview: {
      kind: 'diff',
      title: `远程文件变更预览：${input.prepared.resolvedPath}`,
      content: input.prepared.diff,
      risks: input.prepared.risks,
    },
    allowOnceBaseLabel: '允许本次写入',
    allowSessionBaseLabel: '本次会话允许该主机常规操作',
  })
}
