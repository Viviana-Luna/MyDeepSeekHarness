/**
 * AI 辅助分批提交的前端四态状态机：运行在 renderer。
 * 协调准备、分析、审阅与执行结果四个阶段；持有请求代次、后台分析会话标识与周期性基线校验定时器，
 * 项目切换或 Provider 卸载时必须调用 dispose() 撤销后台会话并释放定时器与订阅。
 */
import type {
  GitAiAnalysis,
  GitAiExecution,
  GitAiPlan,
  GitAiScope,
} from '../../../../shared/git-ai.ts'
import { parseSessionModels, type SessionModels } from '../../domain/session-controls.ts'
import type { DesktopProjectOperation } from '../../platform/contracts.ts'

/** 注入状态机的受限桌面调用依赖，方便按项目固定边界并在测试中模拟取消与迟到响应。 */
export interface GitAiFlowOptions {
  call(operation: DesktopProjectOperation, payload: Record<string, unknown>): Promise<unknown>
  catalog(): Promise<unknown>
  models: SessionModels | null
  openDiff(value: unknown): void
  refresh(): Promise<void>
}

interface GitAiFlowState {
  phase: 'normal' | 'prepare' | 'review' | 'result'
  analyzing: boolean
  running: boolean
  analysis: GitAiAnalysis | null
  plan: GitAiPlan
  wholeFileIds: string[]
  scope: GitAiScope
  models: SessionModels | null
  model: { provider: string; model: string } | null
  error: string | null
  stale: boolean
  completed: GitAiExecution['completed']
}

const VALIDATION_INTERVAL_MS = 2_000

function createInitialFlowState(): GitAiFlowState {
  return {
    phase: 'normal',
    analyzing: false,
    running: false,
    analysis: null,
    plan: { batches: [], deferred: [] },
    wholeFileIds: [],
    scope: { staged: true, working: true, untracked: true },
    models: null,
    model: null,
    error: null,
    stale: false,
    completed: [],
  }
}

function formatAiFlowError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'AI 提交失败'
  return message.replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
}

function filterRemainingPlan(
  plan: GitAiPlan,
  completed: GitAiExecution['completed'],
  wholeFileIds: readonly string[],
): { plan: GitAiPlan; wholeFileIds: string[] } {
  const doneIds = new Set(completed.flatMap(batch => batch.itemIds))
  const remainingBatches = plan.batches
    .map(batch => ({
      ...batch,
      itemIds: batch.itemIds.filter(id => !doneIds.has(id)),
    }))
    .filter(batch => batch.itemIds.length > 0)
  return {
    plan: {
      batches: remainingBatches,
      deferred: plan.deferred.filter(id => !doneIds.has(id)),
    },
    wholeFileIds: wholeFileIds.filter(id => !doneIds.has(id)),
  }
}

/**
 * 原位管理 AI 提交完整流程的状态机控制器。
 * 通过单调递增的请求代次隔离迟到响应；已成功创建的本地提交永不回滚。
 */
export class GitAiFlowController {
  private state: GitAiFlowState = createInitialFlowState()
  private generation = 0
  private activeRequestId: string | null = null
  private validationTimer: ReturnType<typeof setTimeout> | undefined
  private readonly listeners = new Set<() => void>()

  constructor(public options: GitAiFlowOptions) {}

  /** 返回当前不可变状态快照，供 useSyncExternalStore 订阅。 */
  snapshot = (): GitAiFlowState => this.state

  /** 注册状态变更监听并返回取消订阅函数，调用方卸载时应调用返回值清理监听。 */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private patchState(patch: Partial<GitAiFlowState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  private recordError(error: unknown): void {
    this.patchState({ error: formatAiFlowError(error) })
  }

  private clearValidationTimer(): void {
    if (this.validationTimer !== undefined) {
      clearTimeout(this.validationTimer)
      this.validationTimer = undefined
    }
  }

  private isReviewValidationActive(expectedGeneration: number): boolean {
    return (
      this.generation === expectedGeneration && this.state.phase === 'review' && !this.state.running
    )
  }

  private scheduleValidation(): void {
    this.clearValidationTimer()
    this.validationTimer = setTimeout(() => {
      void this.runValidation()
    }, VALIDATION_INTERVAL_MS)
  }

  private async runValidation(): Promise<void> {
    const analysis = this.state.analysis
    if (analysis === null || this.state.phase !== 'review' || this.state.running) return
    const expectedGeneration = this.generation
    try {
      const result = (await this.options.call('gitAiValidate', { id: analysis.id })) as {
        stale: boolean
        completed: GitAiExecution['completed']
      }
      if (this.isReviewValidationActive(expectedGeneration)) {
        this.patchState({ stale: result.stale, completed: result.completed })
      }
    } catch {
      if (this.isReviewValidationActive(expectedGeneration)) {
        this.patchState({ stale: true })
      }
    }
    if (this.isReviewValidationActive(expectedGeneration)) {
      this.scheduleValidation()
    }
  }

  /** 更新前端审阅方案（提交消息与文件归属），不触发任何仓库写入。 */
  setPlan = (plan: GitAiPlan): void => {
    this.patchState({ plan })
  }

  /** 更新准备阶段勾选的分析范围，不外发任何代码差异。 */
  setScope = (scope: GitAiScope): void => {
    this.patchState({ scope })
  }

  /** 更新本次 AI 提交使用的目标模型，不影响全局或会话默认模型。 */
  setModel = (model: GitAiFlowState['model']): void => {
    this.patchState({ model })
  }

  /** 记录用户显式确认整文件提交的条目标识列表，后台执行前仍会复核。 */
  setWholeFileIds = (wholeFileIds: string[]): void => {
    this.patchState({ wholeFileIds })
  }

  /** 进入准备阶段并加载可用模型目录，不向模型发送任何仓库代码。 */
  enter = async (): Promise<void> => {
    this.patchState({ phase: 'prepare', error: null })
    const expectedGeneration = this.generation
    try {
      const models = this.options.models ?? parseSessionModels(await this.options.catalog())
      if (this.generation !== expectedGeneration) return
      if (models === null) throw new Error('模型目录不可用，请检查模型设置')
      this.patchState({
        models,
        model: { provider: models.current.provider, model: models.current.model },
      })
    } catch (caught) {
      if (this.generation === expectedGeneration) this.recordError(caught)
    }
  }

  /** 取消进行中的分析/校验并释放后台快照；exit 为 true 时退回常规提交界面并保留外部草稿。 */
  release = async (exit: boolean): Promise<void> => {
    this.generation += 1
    this.clearValidationTimer()
    const requestId = this.activeRequestId
    this.activeRequestId = null
    this.patchState({
      analyzing: false,
      running: false,
      analysis: null,
      completed: [],
      stale: false,
      error: null,
      phase: exit ? 'normal' : 'prepare',
    })
    if (requestId !== null) {
      await this.options.call('gitAiRelease', { id: requestId }).catch(() => undefined)
    }
  }

  /** 用户明确确认后发起差异分析；若期间被取消或替换，迟到响应将被静默丢弃。 */
  analyze = async (): Promise<void> => {
    if (this.state.model === null || this.state.analyzing || this.state.running) return
    const generationBeforeRelease = this.generation
    await this.release(false)
    // release 会把代次精确推进 1；若期间外部又触发了取消或切换，则中止本次分析。
    if (this.generation !== generationBeforeRelease + 1) return
    const expectedGeneration = ++this.generation
    const requestId = crypto.randomUUID()
    this.activeRequestId = requestId
    this.patchState({ analyzing: true })
    try {
      const analysis = (await this.options.call('gitAiAnalyze', {
        id: requestId,
        scope: this.state.scope,
        ...this.state.model,
        confirmed: true,
      })) as GitAiAnalysis
      if (this.generation !== expectedGeneration) return
      this.patchState({
        analysis,
        plan: analysis.plan,
        wholeFileIds: [],
        phase: 'review',
      })
      this.scheduleValidation()
    } catch (caught) {
      if (this.generation === expectedGeneration) {
        // 后台分析失败后会自动销毁会话，清空请求标识避免后续重试或退出再次下发无效 release。
        this.activeRequestId = null
        this.recordError(caught)
      }
    } finally {
      if (this.generation === expectedGeneration) {
        this.patchState({ analyzing: false })
      }
    }
  }

  /** 按当前方案执行尚未完成的提交批次；同步防重入并在结束后刷新仓库状态。 */
  execute = async (): Promise<void> => {
    const { analysis, running, stale, plan, completed, wholeFileIds } = this.state
    if (analysis === null || running || stale) return
    this.clearValidationTimer()
    const expectedGeneration = this.generation
    this.patchState({ running: true, phase: 'result', error: null })
    try {
      const remaining = filterRemainingPlan(plan, completed, wholeFileIds)
      const result = (await this.options.call('gitAiExecute', {
        id: analysis.id,
        plan: remaining.plan,
        wholeFileIds: remaining.wholeFileIds,
        confirmed: true,
      })) as GitAiExecution
      if (this.generation === expectedGeneration) {
        this.patchState(result)
      }
    } catch (caught) {
      if (this.generation === expectedGeneration) this.recordError(caught)
    } finally {
      if (this.generation === expectedGeneration) {
        this.patchState({ running: false })
        await this.options.refresh()
      }
    }
  }

  /** 向后台请求指定条目的真实快照 Diff 并交由中央差异查看器打开。 */
  openFile = async (itemId: string): Promise<void> => {
    const analysis = this.state.analysis
    if (analysis === null) return
    const expectedGeneration = this.generation
    try {
      const diffPayload = await this.options.call('gitAiDiff', { id: analysis.id, itemId })
      if (this.generation === expectedGeneration) {
        this.options.openDiff(diffPayload)
      }
    } catch (caught) {
      if (this.generation === expectedGeneration) this.recordError(caught)
    }
  }

  /** 停止校验定时器、释放后台分析快照并清空前端订阅集合。 */
  dispose(): void {
    void this.release(true)
    this.listeners.clear()
  }
}
