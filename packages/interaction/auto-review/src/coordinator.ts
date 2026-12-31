/**
 * 自动审核会话协调器：负责冻结工具参数上下文追踪、单轮拒绝账本、取消联动、超时评审与审计落盘。
 * 运行在后台 Runtime 进程；拥有生命周期取消控制器与 `AsyncLocalStorage` 作用域，由 `dispose()` 统一释放。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {
  ToolDispatchExecution,
  ToolExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import type SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { changesAuthority, isRecord } from './context.ts'
import type { ReviewContext } from './context.ts'
import {
  ProtectedEvidenceError,
  ReviewBudgetError,
  ReviewEvidence,
  StaleEvidenceError,
} from './evidence.ts'
import {
  BALANCED_PRESET,
  CONSERVATIVE_PRESET,
  MAX_ATTEMPTS_PER_TURN,
  MAX_INPUT_BYTES,
  REASONS,
  decideAssessment,
} from './policy.ts'
import type { Assessment, ReasonCode, ReviewDecision, ReviewPolicy } from './policy.ts'
import { reviewWithModel, withReviewCancellation } from './reviewer.ts'

const SUPPORTED_TOOLS = new Set(['bash', 'pwsh', 'powershell', 'exec_command', 'write', 'edit'])
const IGNORED_IDENTITY_KEYS = new Set(['sandbox_permissions', 'justification', 'description'])

interface ExecutionScope {
  exec: ToolDispatchExecution
  live: boolean
}

interface CanonicalAction {
  serialized: string
  inputHash: string
  extraPath: string | undefined
}

interface TimedReviewOutcome {
  assessment?: Assessment
  decision: ReviewDecision
  code: ReasonCode
}

interface SandboxDenialFacts {
  readonly mode: string
  readonly denied: boolean
  readonly runnerFailed?: boolean | undefined
}

interface AuditRecordOptions {
  decision: ReviewDecision
  code: ReasonCode
  assessment?: Assessment | undefined
  includeEvidence?: boolean | undefined
}

interface ActiveApprovalContext {
  requestId: string
  exec: ToolDispatchExecution
  session: Session
  state: ReviewContext
  policy: ReviewPolicy
  inputHash: string
  route: { provider: string | undefined; model: string | undefined }
  evidence: ReviewEvidence
  cancelled: AbortSignal
  isStillValid: () => boolean
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function extractWriteTargetPath(
  toolName: string,
  args: Record<string, unknown>,
): string | undefined {
  if (toolName !== 'write' && toolName !== 'edit') return undefined
  if (typeof args.file_path === 'string') return args.file_path
  if (typeof args.path === 'string') return args.path
  return undefined
}

function canonicalizeAction(
  exec: ToolExecution | ToolDispatchExecution,
): CanonicalAction | undefined {
  if (!SUPPORTED_TOOLS.has(exec.name) || !isRecord(exec.arguments)) return undefined
  // 展示与提权说明不参与操作身份哈希，权限目标另由审批请求的结构化字段复核。
  const normalizedArgs = Object.fromEntries(
    Object.entries(exec.arguments)
      .filter(([key]) => !IGNORED_IDENTITY_KEYS.has(key))
      .toSorted(([left], [right]) => left.localeCompare(right)),
  )
  const serialized = JSON.stringify({
    tool: exec.name,
    cwd: exec.agent?.session.header.cwd,
    arguments: normalizedArgs,
  })
  if (Buffer.byteLength(serialized) > MAX_INPUT_BYTES) return undefined
  return {
    serialized,
    inputHash: sha256Hex(serialized),
    extraPath: extractWriteTargetPath(exec.name, exec.arguments),
  }
}

function matchesEscalatedExecution(
  request: ApprovalRequest,
  exec: ToolDispatchExecution,
  args: Record<string, unknown>,
): boolean {
  const toolMatches =
    request.toolName === exec.name ||
    (exec.name === 'exec_command' &&
      (request.toolName === 'bash' || request.toolName === 'pwsh')) ||
    (exec.name === 'powershell' && request.toolName === 'pwsh')
  return (
    exec.agent === request.agent &&
    exec.callId === request.callId &&
    toolMatches &&
    request.escalation?.from === 'workspace-write' &&
    request.escalation.to === 'danger-full-access' &&
    args.sandbox_permissions === request.escalation.to
  )
}

function mapDecisionToApprovalOutcome(decision: ReviewDecision): ApprovalOutcome {
  if (decision === 'allowed-once') return 'allowed-once'
  if (decision === 'rejected') return 'rejected'
  if (decision === 'cancelled') return 'cancelled'
  return 'unavailable'
}

function classifyReviewError(error: unknown): TimedReviewOutcome {
  if (error instanceof ProtectedEvidenceError) {
    return { decision: 'rejected', code: 'protected' }
  }
  if (error instanceof ReviewBudgetError) {
    return { decision: 'manual', code: 'budget' }
  }
  if (error instanceof StaleEvidenceError) {
    return { decision: 'cancelled', code: 'changed' }
  }
  return { decision: 'failed', code: 'failed' }
}

class SessionDenialLedger {
  private readonly denials = new WeakMap<Session, Map<string, number>>()
  private readonly attempts = new WeakMap<Session, { turn: number; hashes: Set<string> }>()

  recordDenial(session: Session, inputHash: string, revision: number): void {
    const entries = this.denials.get(session) ?? new Map<string, number>()
    this.denials.set(session, entries)
    entries.delete(inputHash)
    entries.set(inputHash, revision)
    if (entries.size > MAX_ATTEMPTS_PER_TURN) {
      const oldestKey = entries.keys().next().value
      if (oldestKey !== undefined) entries.delete(oldestKey)
    }
  }

  consumeMatchingDenial(session: Session, inputHash: string, revision: number): boolean {
    const entries = this.denials.get(session)
    const matched = entries?.get(inputHash) === revision
    entries?.delete(inputHash)
    return matched
  }

  claimTurnAttempt(session: Session, turn: number, inputHash: string): boolean {
    let record = this.attempts.get(session)
    if (!record || record.turn !== turn) {
      record = { turn, hashes: new Set() }
      this.attempts.set(session, record)
    }
    if (record.hashes.has(inputHash) || record.hashes.size >= MAX_ATTEMPTS_PER_TURN) {
      return false
    }
    record.hashes.add(inputHash)
    return true
  }
}

/**
 * 协调工具执行上下文、沙箱拒绝线索与单次提权自动审核的完整生命周期。
 * 由插件入口装配，插件卸载时调用 `dispose()` 立即中止全部在途审核并关闭上下文存储。
 */
export class AutoReviewCoordinator {
  private readonly lifetime = new AbortController()
  private readonly executionStorage = new AsyncLocalStorage<ExecutionScope>()
  private readonly executionRevisions = new WeakMap<object, number>()
  private readonly ledger = new SessionDenialLedger()

  constructor(
    private readonly ctx: Context,
    private readonly reviewContext: ProjectionHandle<ReviewContext>,
    private readonly timeoutMs: number,
  ) {}

  /** 中止所有在途审核请求并停用异步执行上下文追踪。 */
  dispose(): void {
    this.lifetime.abort()
    this.executionStorage.disable()
  }

  /** 包裹单次工具调度，向审批瀑布传递冻结参数并记录调用时的授权代次。 */
  async wrapToolExecution<T>(exec: ToolDispatchExecution, next: () => Promise<T>): Promise<T> {
    if (exec.agent) {
      const revision = this.reviewContext.stateOf(exec.agent.session)?.revision ?? -1
      this.executionRevisions.set(exec, revision)
    }
    const scope: ExecutionScope = { exec, live: true }
    try {
      return await this.executionStorage.run(scope, next)
    } finally {
      scope.live = false
    }
  }

  /** 观察工具同步结果中的工作区沙箱拒绝事件并登记单次失败线索。 */
  observeToolResult(exec: Readonly<ToolExecution>, result: ToolExecutionResult): void {
    const value = !result.isError && isRecord(result.value) ? result.value : undefined
    const isFsSandboxDenied = result.isError && result.error.info?.code === 'FS_SANDBOX_DENIED'
    const isShellSandboxDenied =
      value !== undefined &&
      isRecord(value.sandbox) &&
      value.sandbox.mode === 'workspace-write' &&
      value.sandbox.denied === true &&
      value.sandbox.runnerFailed !== true
    if (isFsSandboxDenied || isShellSandboxDenied) {
      this.rememberDenial(exec)
    }
  }

  /** 观察后台 Shell 报告的工作区沙箱拒绝标记并登记失败线索。 */
  observeBackgroundSandbox(exec: Readonly<ToolExecution>, facts: SandboxDenialFacts): void {
    if (facts.mode === 'workspace-write' && facts.denied && !facts.runnerFailed) {
      this.rememberDenial(exec)
    }
  }

  /**
   * 拦截符合条件的工作区单次提权审批请求；不符合范围或策略的请求透明透传给后续审批处理。
   */
  async handleApprovalRequest(
    request: ApprovalRequest,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    const scope = this.executionStorage.getStore()
    const policy = this.resolvePolicy(request.agent)
    if (!scope?.live || !policy || !request.requestId) return next()

    const { exec } = scope
    const args = isRecord(exec.arguments) ? exec.arguments : {}
    const action = canonicalizeAction(exec)
    if (!action || !matchesEscalatedExecution(request, exec, args)) return next()

    const session = request.agent.session
    const state = this.reviewContext.stateOf(session)
    if (!state?.open) return 'cancelled'

    const invalidated = new AbortController()
    const cancelled = AbortSignal.any([
      this.lifetime.signal,
      invalidated.signal,
      exec.signal,
      ...(request.signal ? [request.signal] : []),
    ])
    const stopWatching = this.ctx.on('session/event', (changed, event) => {
      if (changed === session && changesAuthority(event)) invalidated.abort()
    })

    const isStillValid = () => {
      const latest = this.reviewContext.stateOf(session)
      return (
        !cancelled.aborted &&
        scope.live &&
        this.resolvePolicy(request.agent) === policy &&
        latest?.revision === state.revision &&
        latest?.open === true
      )
    }

    const active: ActiveApprovalContext = {
      requestId: request.requestId,
      exec,
      session,
      state,
      policy,
      inputHash: action.inputHash,
      route: {
        provider: session.requestHeader()?.config.provider ?? request.agent.options.provider,
        model: session.requestHeader()?.config.model ?? request.agent.options.model,
      },
      evidence: new ReviewEvidence(this.ctx.get('fs'), session.header.cwd ?? '', action.extraPath),
      cancelled,
      isStillValid,
    }

    try {
      return await this.evaluateApproval(active, action.serialized, next)
    } finally {
      stopWatching()
      invalidated.abort()
    }
  }

  private resolvePolicy(agent: Agent): ReviewPolicy | undefined {
    const sandboxPolicy: SandboxPolicyService = this.ctx.sandboxPolicy
    if (sandboxPolicy.resolve({ session: agent.session }).mode !== 'workspace-write') {
      return undefined
    }
    const effectiveApproval =
      this.ctx.approval.overrideOf(agent.session) ?? this.ctx.approval.config.policy ?? 'ask'
    if (effectiveApproval !== 'ask') return undefined

    const permissionPresets: PermissionPresetService = this.ctx.permissionPresets
    const preset = permissionPresets.current(agent.session)
    if (preset === BALANCED_PRESET) return 'balanced'
    if (preset === CONSERVATIVE_PRESET) return 'conservative'
    return undefined
  }

  private rememberDenial(exec: Readonly<ToolExecution>): void {
    if (this.lifetime.signal.aborted || !exec.agent || exec.signal.aborted) return
    if (!this.resolvePolicy(exec.agent)) return
    if (!isRecord(exec.arguments) || exec.arguments.sandbox_permissions !== undefined) return

    const state = this.reviewContext.stateOf(exec.agent.session)
    const action = canonicalizeAction(exec)
    if (!state?.open || !action || this.executionRevisions.get(exec) !== state.revision) return
    this.ledger.recordDenial(exec.agent.session, action.inputHash, state.revision)
  }

  private emitAudit(active: ActiveApprovalContext, options: AuditRecordOptions): void {
    if (!active.isStillValid()) return
    const { decision, code, assessment, includeEvidence } = options
    active.session.append('approval/reviewed', {
      version: 2,
      requestId: active.requestId,
      callId: active.exec.callId,
      toolName: active.exec.name,
      inputHash: active.inputHash,
      policy: active.policy,
      contextVersion: active.state.revision,
      decision,
      reason: REASONS[code],
      reasonCode: code,
      ...(active.route.provider && active.route.model
        ? { provider: active.route.provider, model: active.route.model }
        : {}),
      ...(assessment ? { risk: assessment.risk, authorization: assessment.authorization } : {}),
      ...(includeEvidence ? { evidence: active.evidence.references } : {}),
    })
  }

  private async delegateToManual(
    active: ActiveApprovalContext,
    code: ReasonCode,
    next: () => Promise<ApprovalOutcome>,
    assessment?: Assessment,
  ): Promise<ApprovalOutcome> {
    this.emitAudit(active, { decision: 'manual', code, assessment, includeEvidence: true })
    if (!active.isStillValid()) return 'cancelled'
    const outcome = await withReviewCancellation(active.cancelled, next).catch(
      () => 'cancelled' as const,
    )
    if (!active.isStillValid()) return 'cancelled'
    if (outcome === 'allowed-once') {
      try {
        await withReviewCancellation(active.cancelled, () =>
          active.evidence.validate(active.cancelled),
        )
      } catch {
        this.emitAudit(active, { decision: 'cancelled', code: 'changed' })
        return 'cancelled'
      }
    }
    return active.isStillValid() ? outcome : 'cancelled'
  }

  private async runTimedReview(
    active: ActiveApprovalContext,
    serializedAction: string,
  ): Promise<TimedReviewOutcome> {
    const deadline = new AbortController()
    const signal = AbortSignal.any([active.cancelled, deadline.signal])
    const timer = setTimeout(() => deadline.abort(), this.timeoutMs)

    try {
      return await withReviewCancellation(signal, async () => {
        await active.evidence.prepare(signal)
        const assessment = await reviewWithModel(
          this.ctx,
          {
            provider: active.route.provider!,
            model: active.route.model!,
            session: active.session,
            context: active.state,
            action: JSON.parse(serializedAction),
            policy: active.policy,
          },
          active.evidence,
          signal,
        )
        const humanIds = new Set(
          active.state.entries.filter(entry => entry.role === 'human').map(entry => entry.id),
        )
        let decision = decideAssessment(
          assessment,
          active.policy,
          humanIds,
          active.evidence.count > 0,
        )
        if (decision === 'allowed-once' && active.evidence.incomplete) {
          decision = 'manual'
        }
        if (decision === 'allowed-once') {
          await active.evidence.validate(signal)
        }
        let code: ReasonCode = 'manual'
        if (decision === 'allowed-once') code = 'allowed'
        else if (decision === 'rejected') code = 'denied'
        return { assessment, decision, code }
      })
    } catch (error) {
      return classifyReviewError(error)
    } finally {
      clearTimeout(timer)
      deadline.abort()
    }
  }

  private async evaluateApproval(
    active: ActiveApprovalContext,
    serializedAction: string,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    if (!active.isStillValid()) return 'cancelled'
    active.session.append('approval/review-started', {
      version: 2,
      requestId: active.requestId,
      callId: active.exec.callId,
      toolName: active.exec.name,
      inputHash: active.inputHash,
      policy: active.policy,
    })

    const hasPriorDenial = this.ledger.consumeMatchingDenial(
      active.session,
      active.inputHash,
      active.state.revision,
    )
    const claimed = this.ledger.claimTurnAttempt(
      active.session,
      active.state.turn,
      active.inputHash,
    )

    if (active.state.plan) {
      this.emitAudit(active, { decision: 'rejected', code: 'plan' })
      return 'rejected'
    }
    if (!claimed) {
      return this.delegateToManual(active, 'repeated', next)
    }

    const hasHumanAuthority = active.state.entries.some(entry => entry.role === 'human')
    if (
      !hasPriorDenial ||
      active.state.incomplete ||
      !hasHumanAuthority ||
      !active.session.header.cwd
    ) {
      return this.delegateToManual(active, 'missing', next)
    }
    if (!active.route.provider || !active.route.model) {
      this.emitAudit(active, { decision: 'failed', code: 'failed' })
      return 'unavailable'
    }

    const outcome = await this.runTimedReview(active, serializedAction)
    if (!active.isStillValid()) return 'cancelled'
    if (outcome.decision === 'manual') {
      return this.delegateToManual(active, outcome.code, next, outcome.assessment)
    }
    this.emitAudit(active, {
      decision: outcome.decision,
      code: outcome.code,
      assessment: outcome.assessment,
      includeEvidence: true,
    })
    if (!active.isStillValid()) return 'cancelled'
    return mapDecisionToApprovalOutcome(outcome.decision)
  }
}
