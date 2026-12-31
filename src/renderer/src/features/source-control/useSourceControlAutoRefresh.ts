/**
 * 源代码管理后台自动刷新调度 Hook：运行在 renderer。
 * 汇聚项目 Git 变更推送事件、窗口重新聚焦/可见事件与切入变更视图三路信号，
 * 实施单飞行防重入、写操作与 AI 执行期间延后合并、以及无变化引用保持，卸载时自动解绑全部监听。
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { parseDesktopProjectEvent } from '../../../../shared/project-events.ts'
import {
  hasMatchingFileChange,
  isSameGitDiff,
  isSameGitGraph,
  isSameGitSummary,
  isTrackableGitDiff,
  resolveRefreshedDiff,
} from './source-control-refresh.ts'
import {
  parseGitGraph,
  parseGitSummary,
  type GitCommit,
  type GitDiff,
  type GitSummary,
} from './source-control-types.ts'

/** 窗口高频聚焦事件的节流间隔（毫秒），防止系统焦点抖动引发连续 git 子进程风暴。 */
const FOCUS_REFRESH_THROTTLE_MS = 1_000

/** 单次后台静默刷新完成后需要合并到 SourceControlProvider 的增量补丁。 */
export interface SilentGitRefreshPatch {
  readonly summary?: GitSummary
  readonly graph?: GitCommit[]
  readonly summaryForDiffs: GitSummary
  readonly previousDiff: GitDiff | null
  readonly nextDiff: GitDiff | null
  readonly diffChanged: boolean
  readonly changed: boolean
}

/** 自动刷新调度 Hook 的状态引用与受限项目调用依赖。 */
export interface SourceControlAutoRefreshOptions {
  readonly projectId: string | null
  readonly projectAccessId: string | null
  readonly activeView: string
  readonly gitMutation: 'stage' | 'unstage' | 'commit' | null
  readonly aiRunning: boolean
  readonly requestGenerationRef: RefObject<number>
  readonly projectIdRef: RefObject<string | null>
  readonly gitSummaryRef: RefObject<GitSummary | null>
  readonly gitGraphRef: RefObject<readonly GitCommit[]>
  readonly selectedDiffRef: RefObject<GitDiff | null>
  readonly callProject: (
    operation: 'gitSummary' | 'gitGraph' | 'gitDiff',
    payload?: Record<string, unknown>,
  ) => Promise<unknown>
  readonly onApply: (patch: SilentGitRefreshPatch) => void
}

function shouldFetchGraph(options: {
  readonly includeGraph: boolean
  readonly summary: GitSummary
  readonly previousSummary: GitSummary | null
  readonly currentGraph: readonly GitCommit[]
}): boolean {
  const { includeGraph, summary, previousSummary, currentGraph } = options
  return (
    includeGraph ||
    summary.branch !== previousSummary?.branch ||
    summary.ahead !== previousSummary?.ahead ||
    summary.behind !== previousSummary?.behind ||
    currentGraph.length === 0
  )
}

async function fetchSilentRefreshPatch(options: {
  readonly autoRefresh: SourceControlAutoRefreshOptions
  readonly includeGraph: boolean
  readonly expectedGeneration: number
  readonly expectedProjectId: string
}): Promise<SilentGitRefreshPatch | null> {
  const { autoRefresh, includeGraph, expectedGeneration, expectedProjectId } = options
  const isStale = (): boolean =>
    autoRefresh.requestGenerationRef.current !== expectedGeneration ||
    autoRefresh.projectIdRef.current !== expectedProjectId

  const summary = parseGitSummary(await autoRefresh.callProject('gitSummary'))
  if (isStale()) return null

  const previousSummary = autoRefresh.gitSummaryRef.current
  // 已有可用仓库状态时，忽略偶发的短暂不可用快照（例如外部进程持有 index.lock）。
  if (!summary.available && previousSummary?.available === true) return null

  const needsGraph = shouldFetchGraph({
    includeGraph,
    summary,
    previousSummary,
    currentGraph: autoRefresh.gitGraphRef.current,
  })
  const currentDiff = autoRefresh.selectedDiffRef.current
  const trackable = isTrackableGitDiff(currentDiff)

  const graphPromise = needsGraph
    ? autoRefresh.callProject('gitGraph').then(parseGitGraph)
    : Promise.resolve<GitCommit[] | null>(null)
  const diffPromise =
    trackable && hasMatchingFileChange(summary, currentDiff)
      ? resolveRefreshedDiff({
          summary,
          currentDiff,
          loadDiff: (relativePath, mode) =>
            autoRefresh.callProject('gitDiff', { relativePath, mode }),
          silent: true,
        })
      : Promise.resolve(trackable ? null : currentDiff)

  const [graph, nextDiff] = await Promise.all([graphPromise, diffPromise])
  if (isStale()) return null

  const summaryChanged = !isSameGitSummary(previousSummary, summary)
  const graphChanged = graph !== null && !isSameGitGraph(autoRefresh.gitGraphRef.current, graph)
  const diffChanged = trackable && !isSameGitDiff(currentDiff, nextDiff)

  return {
    ...(summaryChanged ? { summary } : {}),
    ...(graphChanged && graph !== null ? { graph } : {}),
    summaryForDiffs: summary,
    previousDiff: currentDiff,
    nextDiff,
    diffChanged,
    changed: summaryChanged || graphChanged || diffChanged,
  }
}

function useGitWatcherEvents(
  projectAccessId: string | null,
  onTrigger: (includeGraph: boolean) => void,
): void {
  useEffect(() => {
    if (projectAccessId === null) return
    const subscribe = window.dshDesktop?.projects?.onEvent
    if (typeof subscribe !== 'function') return
    return subscribe(rawEvent => {
      const parsed = parseDesktopProjectEvent(rawEvent)
      if (
        parsed === null ||
        parsed.type !== 'git-changed' ||
        parsed.projectId !== projectAccessId
      ) {
        return
      }
      onTrigger(parsed.scope === 'refs')
    })
  }, [onTrigger, projectAccessId])
}

function useWindowFocusTrigger(
  projectAccessId: string | null,
  onTrigger: (includeGraph: boolean) => void,
): void {
  const lastTriggeredAtRef = useRef(0)
  useEffect(() => {
    if (projectAccessId === null) return
    const handleFocus = () => {
      if (document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastTriggeredAtRef.current < FOCUS_REFRESH_THROTTLE_MS) return
      lastTriggeredAtRef.current = now
      onTrigger(true)
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') handleFocus()
    }
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [onTrigger, projectAccessId])
}

function useChangesViewEntryTrigger(
  projectAccessId: string | null,
  activeView: string,
  onTrigger: (includeGraph: boolean) => void,
): void {
  const previousViewRef = useRef(activeView)
  useEffect(() => {
    const previousView = previousViewRef.current
    previousViewRef.current = activeView
    if (projectAccessId !== null && activeView === 'changes' && previousView !== 'changes') {
      onTrigger(true)
    }
  }, [activeView, onTrigger, projectAccessId])
}

/**
 * 订阅当前项目的外部 Git 事件、窗口重新聚焦与视图切换信号，按单飞行队列执行静默刷新；
 * 返回 cancelQueued() 供显式刷新或项目切换时丢弃待执行的合并请求。
 */
export function useSourceControlAutoRefresh(options: SourceControlAutoRefreshOptions): {
  cancelQueued(): void
} {
  const { projectId, projectAccessId, activeView, gitMutation, aiRunning } = options
  const latestOptionsRef = useRef(options)
  latestOptionsRef.current = options
  const inFlightRef = useRef(false)
  const queuedIncludeGraphRef = useRef<boolean | null>(null)

  const cancelQueued = useCallback(() => {
    queuedIncludeGraphRef.current = null
  }, [])

  const triggerSilentRefresh = useCallback((includeGraph: boolean) => {
    const run = async (withGraph: boolean): Promise<void> => {
      const current = latestOptionsRef.current
      const requestProjectId = current.projectId
      if (current.projectAccessId === null || requestProjectId === null) return
      if (current.gitMutation !== null || current.aiRunning || inFlightRef.current) {
        queuedIncludeGraphRef.current = Boolean(queuedIncludeGraphRef.current) || withGraph
        return
      }
      const expectedGeneration = current.requestGenerationRef.current
      inFlightRef.current = true
      try {
        const patch = await fetchSilentRefreshPatch({
          autoRefresh: current,
          includeGraph: withGraph,
          expectedGeneration,
          expectedProjectId: requestProjectId,
        })
        if (patch !== null) latestOptionsRef.current.onApply(patch)
      } catch {
        // 静默后台刷新遇到锁竞争或取消时不覆盖用户可见的既有状态与错误横幅。
      } finally {
        inFlightRef.current = false
        const latest = latestOptionsRef.current
        const pendingGraph = queuedIncludeGraphRef.current
        if (
          pendingGraph !== null &&
          latest.projectIdRef.current === requestProjectId &&
          latest.gitMutation === null &&
          !latest.aiRunning
        ) {
          queuedIncludeGraphRef.current = null
          void run(pendingGraph)
        }
      }
    }
    void run(includeGraph)
  }, [])

  useEffect(() => {
    inFlightRef.current = false
    queuedIncludeGraphRef.current = null
  }, [projectAccessId, projectId])

  useGitWatcherEvents(projectAccessId, triggerSilentRefresh)
  useWindowFocusTrigger(projectAccessId, triggerSilentRefresh)
  useChangesViewEntryTrigger(projectAccessId, activeView, triggerSilentRefresh)

  useEffect(() => {
    const pendingGraph = queuedIncludeGraphRef.current
    if (gitMutation === null && !aiRunning && pendingGraph !== null) {
      queuedIncludeGraphRef.current = null
      triggerSilentRefresh(pendingGraph)
    }
  }, [aiRunning, gitMutation, triggerSilentRefresh])

  return { cancelQueued }
}
