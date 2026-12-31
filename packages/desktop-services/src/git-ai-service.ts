/**
 * AI 提交后台编排服务：在 Cordis Runtime 中按项目隔离持有可信 Git 快照、限时方案与串行提交流水线，
 * 每次请求均复核项目授权与方案标识，绝不把临时差异持久化到磁盘。
 * 拥有定时过期清理器与每项目 `AbortController`；由 `dispose()` 统一中止并等待受管 Git 子进程清理。
 */
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { GitAiError } from '../../../src/runtime/workspace/git-ai-errors.ts'
import { executeGitAiBatch } from '../../../src/runtime/workspace/git-ai-execute.ts'
import { parseGitAiPlan } from '../../../src/runtime/workspace/git-ai-plan.ts'
import type { GitAiRunner } from '../../../src/runtime/workspace/git-ai-process.ts'
import {
  verifyGitAiSnapshot,
  type GitAiSnapshot,
} from '../../../src/runtime/workspace/git-ai-snapshot.ts'
import type { ProjectAccessRegistry } from '../../../src/runtime/workspace/project-service.ts'
import type { GitAiAnalysis, GitAiExecution, GitAiPayload } from '../../../src/shared/git-ai.ts'
import { GIT_AI_EXECUTION_TIMEOUT_MS } from '../../../src/shared/git-ai.ts'
import { validateGitAiPayload } from '../../../src/shared/git-ai-validation.ts'
import type { GitReviewDiff } from '../../../src/shared/git-review.ts'
import { analyzeGitChanges } from './git-ai-model.ts'

const PLAN_TTL_MS = 30 * 60_000
const ANALYSIS_TIMEOUT_MS = 90_000
const SWEEP_INTERVAL_MS = 60_000

interface ActiveProjectPlan {
  readonly id: string
  readonly projectId: string
  readonly controller: AbortController
  readonly completed: GitAiExecution['completed']
  readonly expiresAt: number
  snapshot?: GitAiSnapshot
  analysis?: GitAiAnalysis
  task?: Promise<unknown>
}

interface GitAiServiceDependencies {
  readonly registry: ProjectAccessRegistry
  readonly run: GitAiRunner
  llm(): Pick<LlmRuntime, 'stream'>
}

interface ReadyProjectPlan extends ActiveProjectPlan {
  readonly snapshot: GitAiSnapshot
  readonly analysis: GitAiAnalysis
}

function isPlanReady(
  entry: ActiveProjectPlan | undefined,
  expectedId: string | undefined,
): entry is ReadyProjectPlan {
  return Boolean(
    entry &&
    entry.id === expectedId &&
    entry.expiresAt >= Date.now() &&
    entry.snapshot &&
    entry.analysis,
  )
}

function assertWholeFileApprovals(
  entry: ReadyProjectPlan,
  plan: ReturnType<typeof parseGitAiPlan>,
  wholeFileIds: readonly string[] | undefined,
): void {
  const snapshotIds = new Set(entry.snapshot.items.map(item => item.id))
  const approved = new Set(wholeFileIds)
  for (const id of approved) {
    if (!snapshotIds.has(id)) throw new Error('整文件确认包含未知标识')
  }

  const wholeFileRequired = new Set(
    entry.analysis.items.filter(item => item.requiresWholeFile).map(item => item.id),
  )
  for (const batch of plan.batches) {
    for (const id of batch.itemIds) {
      if (wholeFileRequired.has(id) && !approved.has(id)) {
        throw new Error('需手动处理的文件尚未明确确认整文件提交')
      }
    }
  }
}

/**
 * 为每个已授权项目维护单份限时 AI 提交方案，统一协调分析、差异预览、状态复核、串行提交与取消释放。
 * 服务停用时必须调用 `dispose()` 以释放定时器、中止在途任务并等待 Git 锁清理。
 */
export class GitAiService {
  private readonly plans = new Map<string, ActiveProjectPlan>()
  private readonly sweepTimer: ReturnType<typeof setInterval>
  private disposed = false

  constructor(private readonly deps: GitAiServiceDependencies) {
    this.sweepTimer = setInterval(() => this.sweepExpiredPlans(), SWEEP_INTERVAL_MS)
    this.sweepTimer.unref()
  }

  /**
   * 入口分发：先校验白名单字段与取消状态，再按操作类型执行授权检查与对应状态流转。
   */
  async call(
    projectId: string,
    operation: string,
    input: GitAiPayload,
    callerSignal?: AbortSignal,
  ): Promise<
    | GitAiAnalysis
    | GitAiExecution
    | { released: boolean }
    | { stale: boolean; running: boolean; completed: GitAiExecution['completed'] }
    | GitReviewDiff
  > {
    if (this.disposed) throw new Error('AI 提交服务已停止，请重新打开项目')
    callerSignal?.throwIfAborted()
    const payload = validateGitAiPayload(operation, input)

    if (operation === 'gitAiCancel' || operation === 'gitAiRelease') {
      return this.releasePlan(projectId, payload.id)
    }

    this.deps.registry.resolveProjectDirectory(projectId)
    if (operation === 'gitAiAnalyze') {
      return this.runAnalysis(projectId, payload)
    }

    const entry = this.plans.get(projectId)
    if (!isPlanReady(entry, payload.id)) {
      throw new Error('AI 提交方案已失效，请重新分析')
    }
    if (operation === 'gitAiValidate') {
      return this.validatePlan(entry)
    }
    if (entry.task) {
      throw new Error('AI 提交正在执行，请等待本批完成')
    }
    if (operation === 'gitAiDiff') {
      return this.buildItemDiff(entry, payload.itemId)
    }
    if (operation !== 'gitAiExecute') {
      throw new Error('不支持的 AI 提交操作')
    }

    const runningTask = this.executePlan(entry, payload, callerSignal)
    entry.task = runningTask
    try {
      return await runningTask
    } finally {
      delete entry.task
    }
  }

  /**
   * 停止服务：清除过期巡检定时器、中止全部在途分析或提交任务并等待其释放 Git 锁。
   */
  async dispose(): Promise<void> {
    this.disposed = true
    clearInterval(this.sweepTimer)
    for (const entry of this.plans.values()) entry.controller.abort()
    await Promise.allSettled([...this.plans.values()].map(entry => entry.task))
    this.plans.clear()
  }

  private sweepExpiredPlans(): void {
    const now = Date.now()
    for (const [projectId, entry] of this.plans) {
      if (!entry.task && entry.expiresAt < now) {
        this.plans.delete(projectId)
      }
    }
  }

  private async releasePlan(
    projectId: string,
    planId: string | undefined,
  ): Promise<{ released: boolean }> {
    const current = this.plans.get(projectId)
    if (current && current.id === planId) {
      current.controller.abort()
      await current.task?.catch(() => {})
      if (this.plans.get(projectId) === current) {
        this.plans.delete(projectId)
      }
    }
    return { released: true }
  }

  private async validatePlan(entry: ReadyProjectPlan): Promise<{
    stale: boolean
    running: boolean
    completed: GitAiExecution['completed']
  }> {
    if (entry.task) {
      return { stale: false, running: true, completed: entry.completed }
    }
    try {
      await verifyGitAiSnapshot(entry.snapshot, this.deps.run, entry.controller.signal)
      return { stale: false, running: false, completed: entry.completed }
    } catch {
      return { stale: true, running: false, completed: entry.completed }
    }
  }

  private async buildItemDiff(
    entry: ReadyProjectPlan,
    itemId: string | undefined,
  ): Promise<GitReviewDiff> {
    await verifyGitAiSnapshot(entry.snapshot, this.deps.run, entry.controller.signal)
    const item = entry.snapshot.items.find(candidate => candidate.id === itemId)
    if (!item) throw new Error('文件不属于此 AI 提交方案')

    return {
      kind: 'git-review-diff',
      relativePath: item.relativePath,
      mode: 'review',
      reviewTitle: 'AI 待提交',
      sources: ['HEAD', item.mode === 'staged' ? '待提交 · 已暂存版本' : '待提交 · 整文件版本'],
      patch: item.patch,
      truncated: false,
      presentation: 'text',
    }
  }

  private async runAnalysis(projectId: string, payload: GitAiPayload): Promise<GitAiAnalysis> {
    const existing = this.plans.get(projectId)
    if (existing?.task) throw new Error('此项目已有 AI 提交任务，请先取消')
    existing?.controller.abort()

    const entry: ActiveProjectPlan = {
      id: payload.id!,
      projectId,
      controller: new AbortController(),
      completed: [],
      expiresAt: Date.now() + PLAN_TTL_MS,
    }
    this.plans.set(projectId, entry)

    const signal = AbortSignal.any([
      entry.controller.signal,
      AbortSignal.timeout(ANALYSIS_TIMEOUT_MS),
    ])
    try {
      const task = analyzeGitChanges(
        this.deps.llm(),
        this.deps.registry,
        {
          projectId,
          scope: payload.scope!,
          provider: payload.provider!,
          model: payload.model!,
        },
        {
          signal,
          run: this.deps.run,
          retain: snapshot => {
            entry.snapshot = snapshot
          },
        },
      )
      entry.task = task
      const analysisBody = await task
      signal.throwIfAborted()
      entry.analysis = { ...analysisBody, id: entry.id }
      return entry.analysis
    } catch (error) {
      this.plans.delete(projectId)
      // 仅透传已脱敏的业务错误；屏蔽底层子进程与模型 SDK 的原始异常链。
      if (!signal.aborted && error instanceof GitAiError) throw error
      throw new GitAiError(
        signal.aborted
          ? 'AI 提交分析已取消或超时，请重试'
          : '无法启动 AI 提交分析，请检查模型服务与项目访问权限后重试',
      )
    } finally {
      delete entry.task
    }
  }

  private async probeStaleAfterFailure(
    snapshot: GitAiSnapshot,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      await verifyGitAiSnapshot(snapshot, this.deps.run, signal)
      return false
    } catch {
      /* 工作区已偏离快照时标记 stale，避免后续把新修改混入旧方案。 */
      return true
    }
  }

  private async handleBatchFailure(
    entry: ReadyProjectPlan,
    batch: ReturnType<typeof parseGitAiPlan>['batches'][number],
    previousHead: string,
    context: { error: unknown; signal: AbortSignal },
  ): Promise<GitAiExecution> {
    const { snapshot } = entry
    const published = snapshot.head !== previousHead
    if (published) {
      entry.completed.push({ ...batch, commitHash: snapshot.head })
    }
    const stale = await this.probeStaleAfterFailure(snapshot, context.signal)

    let fallbackMessage = 'Git 提交失败，请检查工作区和 Git 配置后重试'
    if (published) {
      fallbackMessage = `已创建提交 ${snapshot.head}，后续处理失败。请检查仓库状态后重新分析`
    } else if (context.signal.aborted) {
      fallbackMessage = 'AI 提交已取消或超时，请检查已完成的提交后重试'
    }

    return {
      completed: entry.completed,
      error: context.error instanceof GitAiError ? context.error.message : fallbackMessage,
      stale,
    }
  }

  private async executePlan(
    entry: ReadyProjectPlan,
    payload: GitAiPayload,
    callerSignal: AbortSignal | undefined,
  ): Promise<GitAiExecution> {
    const { snapshot } = entry
    const plan = parseGitAiPlan(
      JSON.stringify(payload.plan),
      snapshot.items.map(item => item.id),
    )
    assertWholeFileApprovals(entry, plan, payload.wholeFileIds)

    const signal = AbortSignal.any([
      entry.controller.signal,
      AbortSignal.timeout(GIT_AI_EXECUTION_TIMEOUT_MS),
      ...(callerSignal ? [callerSignal] : []),
    ])

    for (const batch of plan.batches) {
      const previousHead = snapshot.head
      try {
        if (this.deps.registry.resolveProjectDirectory(entry.projectId) !== snapshot.project) {
          throw new GitAiError('项目授权已变化，请重新打开项目')
        }
        // 每批严格顺序提交，失败立即中止且绝不自动重试 Git 写操作。
        // oxlint-disable-next-line no-await-in-loop
        const commitHash = await executeGitAiBatch(snapshot, batch, this.deps.run, signal)
        entry.completed.push({ ...batch, commitHash })
      } catch (error) {
        return this.handleBatchFailure(entry, batch, previousHead, { error, signal })
      }
    }
    return { completed: entry.completed, error: null, stale: false }
  }
}
