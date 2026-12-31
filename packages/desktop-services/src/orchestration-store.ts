/**
 * 多 Agent 双向编排设置持久化与运行态追踪器：运行在后台 Runtime 进程。
 * 统一执行最大嵌套深度（默认 1、上限 2）、单会话并发上限（默认 3）、超时中止与父会话级联回收，
 * 并向订阅方推送统一的子代理卡片实时状态流。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  renameWithRetry,
  type RenameWithRetryOptions,
} from '../../../src/runtime/filesystem/file-operations.ts'
import {
  canDelegateAtNextDepth,
  DEFAULT_ORCHESTRATION_SETTINGS,
  mergeOrchestrationSettings,
  normalizeOrchestrationSettings,
  summarizeSubagentOutput,
  type OrchestratedSubagentRun,
  type OrchestratedSubagentStep,
  type OrchestrationEvent,
  type OrchestrationSettings,
} from '../../../src/shared/multi-agent.ts'

const MAX_RETAINED_RUNS = 120
const MAX_STEPS_PER_RUN = 120
const MAX_STORED_OUTPUT_CHARS = 32_000

/** 读写受保护的 `~/.mydsh/config/orchestration-settings.json` 配置文件。 */
export class OrchestrationSettingsStore {
  private readonly filePath: string
  private readonly renameOptions: RenameWithRetryOptions
  private current: OrchestrationSettings = DEFAULT_ORCHESTRATION_SETTINGS
  private loaded = false

  constructor(configDirectory: string, renameOptions: RenameWithRetryOptions = {}) {
    this.filePath = join(configDirectory, 'orchestration-settings.json')
    this.renameOptions = renameOptions
  }

  /** 读取当前持久化编排设置（未落盘时返回安全默认值）。 */
  async read(): Promise<OrchestrationSettings> {
    if (this.loaded) return this.current
    try {
      const text = await readFile(this.filePath, 'utf8')
      this.current = normalizeOrchestrationSettings(JSON.parse(text))
    } catch {
      this.current = DEFAULT_ORCHESTRATION_SETTINGS
    }
    this.loaded = true
    return this.current
  }

  /** 同步获取内存缓存中的最新编排设置（供高频护栏判断使用）。 */
  snapshot(): OrchestrationSettings {
    return this.current
  }

  /** 校验并原子落盘局部设置更新。 */
  async update(patch: unknown): Promise<OrchestrationSettings> {
    const base = await this.read()
    const next = mergeOrchestrationSettings(base, patch)
    await mkdir(dirname(this.filePath), { recursive: true })
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`
    try {
      await writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      await renameWithRetry(tmpPath, this.filePath, this.renameOptions)
    } finally {
      await rm(tmpPath, { force: true }).catch(() => undefined)
    }
    this.current = next
    this.loaded = true
    return next
  }
}

/** 启动一条新编排子代理记录的登记参数。 */
export interface BeginOrchestratedRunInput {
  readonly runId?: string | undefined
  readonly parentSessionId: string
  readonly parentEngine: 'native' | 'acp'
  readonly direction: 'native-to-acp' | 'acp-to-native'
  readonly targetEngine: 'acp' | 'native'
  readonly targetLabel: string
  readonly profileId?: string | undefined
  readonly presetId?: string | undefined
  readonly modelLabel?: string | undefined
  readonly label: string
  readonly prompt: string
  readonly parentDepth: number
  readonly timeoutMs?: number | undefined
  readonly parentSignal?: AbortSignal | undefined
}

/** 编排追踪器返回的在途子代理句柄。 */
export interface ActiveOrchestratedRunHandle {
  readonly runId: string
  readonly depth: number
  readonly signal: AbortSignal
  readonly timedOut: () => boolean
  setChildSessionId(childSessionId: string): void
  setModelLabel(modelLabel: string): void
  appendStep(step: Omit<OrchestratedSubagentStep, 'id' | 'timestamp'>): void
  finish(outcome: {
    readonly status: 'completed' | 'aborted' | 'error' | 'timeout'
    readonly outputText?: string | undefined
    readonly diagnostic?: string | undefined
  }): void
  setDisposer(disposer: () => Promise<void> | void): void
}

interface InternalActiveRun {
  readonly parentSessionId: string
  readonly abort: AbortController
  readonly timer: ReturnType<typeof setTimeout>
  readonly detachParentSignal: () => void
  timedOut: boolean
  disposer?: (() => Promise<void> | void) | undefined
}

/** 管理跨引擎子代理并发配额、嵌套深度、实时卡片状态与父会话级联回收。 */
export class OrchestrationRunTracker {
  private readonly runs = new Map<string, OrchestratedSubagentRun>()
  private readonly active = new Map<string, InternalActiveRun>()
  private readonly activeByParent = new Map<string, Set<string>>()
  private readonly depthBySession = new Map<string, number>()
  private readonly listeners = new Set<(event: OrchestrationEvent) => void>()

  /** 订阅编排运行态与设置变更事件。 */
  subscribe(listener: (event: OrchestrationEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 向全部监听方广播事件（例如设置更新）。 */
  emit(event: OrchestrationEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // 单个订阅者异常不得阻断其他观察者或核心编排。
      }
    }
  }

  /** 查询某会话当前记录的嵌套深度（顶层会话为 0）。 */
  depthOf(sessionId: string): number {
    return this.depthBySession.get(sessionId) ?? 0
  }

  /** 为某会话显式记录嵌套深度（跨引擎派生子会话时同步维护）。 */
  recordSessionDepth(sessionId: string, depth: number): void {
    this.depthBySession.set(sessionId, depth)
  }

  /** 查询指定父会话当前在途子代理数量。 */
  activeCountForParent(parentSessionId: string): number {
    return this.activeByParent.get(parentSessionId)?.size ?? 0
  }

  /** 列出全部或指定父会话名下的子代理运行卡片（按启动时间升序）。 */
  listRuns(parentSessionId?: string): OrchestratedSubagentRun[] {
    const items = [...this.runs.values()]
    return parentSessionId === undefined
      ? items
      : items.filter(item => item.parentSessionId === parentSessionId)
  }

  /** 获取单条运行态快照。 */
  getRun(runId: string): OrchestratedSubagentRun | undefined {
    return this.runs.get(runId)
  }

  /** 校验深度与并发护栏并登记一条新的在途子代理运行。 */
  beginRun(
    input: BeginOrchestratedRunInput,
    settings: OrchestrationSettings,
  ): ActiveOrchestratedRunHandle {
    const effectiveParentDepth = Math.max(input.parentDepth, this.depthOf(input.parentSessionId))
    if (!canDelegateAtNextDepth(effectiveParentDepth, settings.maxNestingDepth)) {
      throw new Error(
        `已达到多 Agent 最大嵌套深度上限（${String(settings.maxNestingDepth)}），拒绝继续派生子代理以防循环套娃`,
      )
    }
    const activeSet = this.activeByParent.get(input.parentSessionId) ?? new Set<string>()
    if (activeSet.size >= settings.maxConcurrentPerSession) {
      throw new Error(
        `当前会话并发子代理数已达上限（${String(settings.maxConcurrentPerSession)}），请等待现有子代理完成后重试`,
      )
    }
    const runId = input.runId ?? randomUUID()
    const depth = effectiveParentDepth + 1
    const abort = new AbortController()
    const timeoutMs = input.timeoutMs ?? settings.defaultTimeoutMs
    const onParentAbort = () => {
      abort.abort()
    }
    if (input.parentSignal?.aborted) abort.abort()
    else input.parentSignal?.addEventListener('abort', onParentAbort, { once: true })

    const activeEntry: InternalActiveRun = {
      parentSessionId: input.parentSessionId,
      abort,
      timedOut: false,
      detachParentSignal: () => input.parentSignal?.removeEventListener('abort', onParentAbort),
      timer: setTimeout(() => {
        activeEntry.timedOut = true
        abort.abort()
        void Promise.resolve(activeEntry.disposer?.()).catch(() => undefined)
      }, timeoutMs),
    }
    activeSet.add(runId)
    this.activeByParent.set(input.parentSessionId, activeSet)
    this.active.set(runId, activeEntry)

    const initialRun: OrchestratedSubagentRun = {
      runId,
      parentSessionId: input.parentSessionId,
      parentEngine: input.parentEngine,
      direction: input.direction,
      targetEngine: input.targetEngine,
      targetLabel: input.targetLabel,
      ...(input.profileId ? { profileId: input.profileId } : {}),
      ...(input.presetId ? { presetId: input.presetId } : {}),
      ...(input.modelLabel ? { modelLabel: input.modelLabel } : {}),
      label: input.label.trim().slice(0, 120) || '子代理任务',
      prompt: input.prompt.slice(0, 4_000),
      status: 'running',
      depth,
      startedAt: Date.now(),
      transcript: [
        {
          id: randomUUID(),
          kind: 'status',
          title: `已派生至 ${input.targetLabel}`,
          timestamp: Date.now(),
        },
      ],
    }
    this.putRun(initialRun)
    return this.createHandle(runId, depth, activeEntry)
  }

  private createHandle(
    runId: string,
    depth: number,
    activeEntry: InternalActiveRun,
  ): ActiveOrchestratedRunHandle {
    return {
      runId,
      depth,
      signal: activeEntry.abort.signal,
      timedOut: () => activeEntry.timedOut,
      setChildSessionId: childSessionId => {
        this.recordSessionDepth(childSessionId, depth)
        this.patchRun(runId, current => ({ ...current, childSessionId }))
      },
      setModelLabel: modelLabel => {
        const clean = modelLabel.trim().slice(0, 160)
        if (!clean) return
        this.patchRun(runId, current => {
          if (current.modelLabel === clean) return current
          return { ...current, modelLabel: clean }
        })
      },
      appendStep: step => {
        this.patchRun(runId, current => {
          const nextStep: OrchestratedSubagentStep = {
            ...step,
            id: randomUUID(),
            timestamp: Date.now(),
          }
          const nextTranscript = [...current.transcript, nextStep].slice(-MAX_STEPS_PER_RUN)
          return { ...current, transcript: nextTranscript }
        })
      },
      finish: outcome => {
        this.finalizeRun(runId, activeEntry, outcome)
      },
      setDisposer: disposer => {
        activeEntry.disposer = disposer
      },
    }
  }

  private finalizeRun(
    runId: string,
    activeEntry: InternalActiveRun,
    outcome: {
      readonly status: 'completed' | 'aborted' | 'error' | 'timeout'
      readonly outputText?: string | undefined
      readonly diagnostic?: string | undefined
    },
  ): void {
    clearTimeout(activeEntry.timer)
    activeEntry.detachParentSignal()
    this.active.delete(runId)
    const parentSet = this.activeByParent.get(activeEntry.parentSessionId)
    parentSet?.delete(runId)
    if (parentSet?.size === 0) this.activeByParent.delete(activeEntry.parentSessionId)
    const status = activeEntry.timedOut ? 'timeout' : outcome.status
    const fullOutput = outcome.outputText?.slice(0, MAX_STORED_OUTPUT_CHARS)
    const summary = fullOutput ? summarizeSubagentOutput(fullOutput) : undefined
    this.patchRun(runId, current => {
      if (current.status !== 'running') return current
      return {
        ...current,
        status,
        endedAt: Date.now(),
        ...(summary ? { resultSummary: summary } : {}),
        ...(fullOutput ? { fullOutput } : {}),
        ...(outcome.diagnostic ? { diagnostic: outcome.diagnostic.slice(0, 1_000) } : {}),
      }
    })
  }

  /** 手动中止单条运行中的子代理，返回是否命中活跃任务。 */
  async cancelRun(runId: string, reason = '用户手动中止子代理'): Promise<boolean> {
    const entry = this.active.get(runId)
    if (!entry) return false
    entry.abort.abort()
    await Promise.resolve(entry.disposer?.()).catch(() => undefined)
    this.finalizeRun(runId, entry, { status: 'aborted', diagnostic: reason })
    return true
  }

  /** 级联中止并回收某父会话名下的全部在途子代理（主会话关闭、取消或销毁时触发）。 */
  async cancelAllForParent(
    parentSessionId: string,
    reason = '父会话已关闭，自动回收子代理',
  ): Promise<number> {
    const ids = [...(this.activeByParent.get(parentSessionId) ?? [])]
    await Promise.all(ids.map(id => this.cancelRun(id, reason)))
    this.depthBySession.delete(parentSessionId)
    return ids.length
  }

  /** 停机时中止全部在途子代理并清空状态。 */
  async disposeAll(): Promise<void> {
    const ids = [...this.active.keys()]
    await Promise.all(ids.map(id => this.cancelRun(id, '运行核心正在退出，自动回收子代理')))
    this.listeners.clear()
  }

  private putRun(run: OrchestratedSubagentRun): void {
    this.runs.set(run.runId, run)
    if (this.runs.size > MAX_RETAINED_RUNS) {
      for (const [key, item] of this.runs) {
        if (item.status !== 'running') {
          this.runs.delete(key)
          this.emit({ type: 'run-removed', runId: key })
          break
        }
      }
    }
    this.emit({ type: 'run-upsert', run })
  }

  private patchRun(
    runId: string,
    updater: (current: OrchestratedSubagentRun) => OrchestratedSubagentRun,
  ): void {
    const current = this.runs.get(runId)
    if (!current) return
    const next = updater(current)
    this.runs.set(runId, next)
    this.emit({ type: 'run-upsert', run: next })
  }
}
