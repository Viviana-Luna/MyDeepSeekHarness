/**
 * 源代码管理全局 React 上下文 Provider：运行在 renderer。
 * 协调当前项目的 Git 摘要、提交图、差异标签、暂存/提交写操作、AI 提交流程与后台静默刷新；
 * 拥有延迟拉取提交图的定时器、请求代次与自动刷新订阅，在项目切换或卸载时统一清理。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { shallowEqual, useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import type { WorkspaceStore } from '../../models/workspace/store.ts'
import {
  diffKey,
  fetchInitialSourceControl,
  reconcileOpenedDiffs,
  selectSourceControlWorkspace,
  type SourceControlState,
  type SourceControlTabsState,
} from './source-control-refresh.ts'
import {
  parseGitDiff,
  type GitCommit,
  type GitCommitDetail,
  type GitDiff,
  type GitSummary,
} from './source-control-types.ts'
import { useGitAiFlow } from './useGitAiFlow.ts'
import {
  useSourceControlReadActions,
  useSourceControlWriteActions,
  type SourceControlActionContext,
} from './useSourceControlActions.ts'
import {
  useSourceControlAutoRefresh,
  type SilentGitRefreshPatch,
} from './useSourceControlAutoRefresh.ts'
import { useSourceControlTabsState } from './useSourceControlTabsState.ts'

export { diffKey, type SourceControlTabsState } from './source-control-refresh.ts'

/** 初始加载时延迟补拉提交图的错峰时长（毫秒），避免与启动阶段摘要查询竞争子进程。 */
const INITIAL_GRAPH_DELAY_MS = 300

const SourceControlContext = createContext<SourceControlState | null>(null)
const SourceControlTabsContext = createContext<SourceControlTabsState | null>(null)

interface SourceControlRefs {
  readonly projectIdRef: RefObject<string | null>
  readonly projectGenerationRef: RefObject<number>
  readonly requestGenerationRef: RefObject<number>
  readonly graphGenerationRef: RefObject<number>
  readonly mutationGenerationRef: RefObject<number>
  readonly deferredGraphTimerRef: RefObject<number | null>
  readonly cancelAutoRefreshRef: RefObject<() => void>
  readonly aiRunningRef: RefObject<boolean>
  readonly clearDeferredGraphTimer: () => void
}

function useSourceControlRefs(projectId: string | null): SourceControlRefs {
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const projectGenerationRef = useRef(0)
  const requestGenerationRef = useRef(0)
  const graphGenerationRef = useRef(0)
  const mutationGenerationRef = useRef(0)
  const deferredGraphTimerRef = useRef<number | null>(null)
  const cancelAutoRefreshRef = useRef<() => void>(() => {})
  const aiRunningRef = useRef(false)

  const clearDeferredGraphTimer = useCallback(() => {
    if (deferredGraphTimerRef.current !== null) {
      window.clearTimeout(deferredGraphTimerRef.current)
      deferredGraphTimerRef.current = null
    }
  }, [])

  return useMemo(
    () => ({
      projectIdRef,
      projectGenerationRef,
      requestGenerationRef,
      graphGenerationRef,
      mutationGenerationRef,
      deferredGraphTimerRef,
      cancelAutoRefreshRef,
      aiRunningRef,
      clearDeferredGraphTimer,
    }),
    [clearDeferredGraphTimer],
  )
}

function useLoadingCounter(projectGenerationRef: RefObject<number>) {
  const [loading, setLoading] = useState(false)
  const activeCountRef = useRef(0)

  const beginLoading = useCallback((): number => {
    activeCountRef.current += 1
    setLoading(true)
    return projectGenerationRef.current
  }, [projectGenerationRef])

  const endLoading = useCallback(
    (projectGeneration: number) => {
      if (projectGenerationRef.current !== projectGeneration) return
      activeCountRef.current = Math.max(0, activeCountRef.current - 1)
      if (activeCountRef.current === 0) setLoading(false)
    },
    [projectGenerationRef],
  )

  const resetLoading = useCallback((nextLoading: boolean) => {
    activeCountRef.current = 0
    setLoading(nextLoading)
  }, [])

  return { loading, beginLoading, endLoading, resetLoading }
}

interface CoreProjectionState {
  readonly gitSummary: GitSummary | null
  readonly gitSummaryRef: RefObject<GitSummary | null>
  readonly gitGraph: GitCommit[]
  readonly gitGraphRef: RefObject<GitCommit[]>
  readonly gitRevision: number
  readonly selectedCommit: GitCommitDetail | null
  readonly gitMutation: 'stage' | 'unstage' | 'commit' | null
  readonly error: string | null
  readonly loading: boolean
  readonly beginLoading: () => number
  readonly endLoading: (generation: number) => void
  readonly resetLoading: (nextLoading: boolean) => void
  readonly setSummaryByProject: Dispatch<SetStateAction<[string | null, GitSummary | null]>>
  readonly setGitGraph: Dispatch<SetStateAction<GitCommit[]>>
  readonly setGitRevision: Dispatch<SetStateAction<number>>
  readonly setSelectedCommit: Dispatch<SetStateAction<GitCommitDetail | null>>
  readonly setGitMutation: Dispatch<SetStateAction<'stage' | 'unstage' | 'commit' | null>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly clearError: () => void
}

function useCoreProjectionState(
  projectId: string | null,
  projectGenerationRef: RefObject<number>,
): CoreProjectionState {
  const [summaryByProject, setSummaryByProject] = useState<[string | null, GitSummary | null]>([
    null,
    null,
  ])
  const gitSummary = summaryByProject[0] === projectId ? summaryByProject[1] : null
  const [gitGraph, setGitGraph] = useState<GitCommit[]>([])
  const [gitRevision, setGitRevision] = useState(0)
  const [selectedCommit, setSelectedCommit] = useState<GitCommitDetail | null>(null)
  const [gitMutation, setGitMutation] = useState<'stage' | 'unstage' | 'commit' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { loading, beginLoading, endLoading, resetLoading } =
    useLoadingCounter(projectGenerationRef)
  const gitSummaryRef = useRef(gitSummary)
  gitSummaryRef.current = gitSummary
  const gitGraphRef = useRef(gitGraph)
  gitGraphRef.current = gitGraph
  const clearError = useCallback(() => setError(null), [])

  return {
    gitSummary,
    gitSummaryRef,
    gitGraph,
    gitGraphRef,
    gitRevision,
    selectedCommit,
    gitMutation,
    error,
    loading,
    beginLoading,
    endLoading,
    resetLoading,
    setSummaryByProject,
    setGitGraph,
    setGitRevision,
    setSelectedCommit,
    setGitMutation,
    setError,
    clearError,
  }
}

function useInitialProjectSync(options: {
  readonly store: WorkspaceStore
  readonly projectId: string | null
  readonly projectAccessId: string | null
  readonly refs: SourceControlRefs
  readonly core: CoreProjectionState
  readonly resetTabs: () => void
}): void {
  const { store, projectId, projectAccessId, refs, core, resetTabs } = options
  const {
    beginLoading,
    endLoading,
    resetLoading,
    setSummaryByProject,
    setGitGraph,
    setGitRevision,
    setSelectedCommit,
    setGitMutation,
    setError,
  } = core

  useEffect(() => {
    const projectGeneration = ++refs.projectGenerationRef.current
    const requestGeneration = ++refs.requestGenerationRef.current
    const graphGeneration = ++refs.graphGenerationRef.current
    refs.mutationGenerationRef.current += 1
    refs.clearDeferredGraphTimer()
    refs.cancelAutoRefreshRef.current()
    setSummaryByProject([null, null])
    setGitGraph([])
    setGitRevision(0)
    resetTabs()
    setSelectedCommit(null)
    setGitMutation(null)
    setError(null)
    if (projectAccessId === null) {
      resetLoading(false)
      return
    }
    resetLoading(false)
    beginLoading()
    fetchInitialSourceControl({
      callProject: method => store.callProject(method),
      isCurrent: () =>
        refs.requestGenerationRef.current === requestGeneration &&
        refs.projectIdRef.current === projectId,
      isGraphCurrent: () =>
        refs.graphGenerationRef.current === graphGeneration &&
        refs.projectIdRef.current === projectId,
      onSummary: summary => setSummaryByProject([projectId, summary]),
      onGraph: setGitGraph,
      onError: setError,
      onFinally: () => endLoading(projectGeneration),
      scheduleGraph: run => {
        refs.deferredGraphTimerRef.current = window.setTimeout(() => {
          refs.deferredGraphTimerRef.current = null
          run()
        }, INITIAL_GRAPH_DELAY_MS)
      },
    })
    return () => {
      refs.clearDeferredGraphTimer()
      refs.projectGenerationRef.current += 1
      refs.requestGenerationRef.current += 1
      refs.graphGenerationRef.current += 1
      refs.mutationGenerationRef.current += 1
      resetLoading(false)
    }
  }, [
    beginLoading,
    endLoading,
    projectAccessId,
    projectId,
    refs,
    resetLoading,
    resetTabs,
    setError,
    setGitGraph,
    setGitMutation,
    setGitRevision,
    setSelectedCommit,
    setSummaryByProject,
    store,
  ])
}

function useSilentPatchApplier(options: {
  readonly refs: SourceControlRefs
  readonly setSummaryByProject: Dispatch<SetStateAction<[string | null, GitSummary | null]>>
  readonly setGitGraph: Dispatch<SetStateAction<GitCommit[]>>
  readonly setGitRevision: Dispatch<SetStateAction<number>>
  readonly setOpenedDiffs: Dispatch<SetStateAction<readonly GitDiff[]>>
  readonly setSelectedDiff: Dispatch<SetStateAction<GitDiff | null>>
}) {
  const {
    refs,
    setSummaryByProject,
    setGitGraph,
    setGitRevision,
    setOpenedDiffs,
    setSelectedDiff,
  } = options
  return useCallback(
    (patch: SilentGitRefreshPatch) => {
      if (patch.summary !== undefined) {
        setSummaryByProject([refs.projectIdRef.current, patch.summary])
      }
      if (patch.graph !== undefined) {
        refs.clearDeferredGraphTimer()
        refs.graphGenerationRef.current += 1
        setGitGraph(patch.graph)
      }
      setOpenedDiffs(current =>
        reconcileOpenedDiffs(current, patch.summaryForDiffs, patch.nextDiff, diffKey),
      )
      if (patch.diffChanged) {
        setSelectedDiff(current => (current === patch.previousDiff ? patch.nextDiff : current))
      }
      if (patch.changed) setGitRevision(revision => revision + 1)
    },
    [refs, setGitGraph, setGitRevision, setOpenedDiffs, setSelectedDiff, setSummaryByProject],
  )
}

/**
 * 为工作台提供源代码管理状态与操作接口。
 * 拆分独立的 SourceControlTabsContext，保证高频 Git 摘要静默刷新不触发顶栏标签重渲染。
 */
export function SourceControlProvider({ children }: { children: ReactNode }) {
  const store = useWorkspaceStore()
  const { projectId, projectAccessId, sessionModels, activeView } = useWorkspaceSelector(
    selectSourceControlWorkspace,
    shallowEqual,
  )
  const refs = useSourceControlRefs(projectId)
  const core = useCoreProjectionState(projectId, refs.projectGenerationRef)

  const activateChangesView = useCallback(() => store.setView('changes'), [store])
  const clearAllDiffsSideEffects = useCallback(() => {
    refs.requestGenerationRef.current += 1
    core.setSelectedCommit(null)
  }, [core.setSelectedCommit, refs])
  const tabs = useSourceControlTabsState({
    onActivateChangesView: activateChangesView,
    onClearAllDiffs: clearAllDiffsSideEffects,
  })

  useInitialProjectSync({
    store,
    projectId,
    projectAccessId,
    refs,
    core,
    resetTabs: tabs.resetTabs,
  })

  const actionContext = useMemo<SourceControlActionContext>(
    () => ({
      store,
      projectId,
      ...refs,
      gitSummaryRef: core.gitSummaryRef,
      selectedDiffRef: tabs.selectedDiffRef,
      beginLoading: core.beginLoading,
      endLoading: core.endLoading,
      setSummaryByProject: core.setSummaryByProject,
      setGitGraph: core.setGitGraph,
      setGitRevision: core.setGitRevision,
      setSelectedCommit: core.setSelectedCommit,
      setSelectedDiff: tabs.setSelectedDiff,
      setOpenedDiffs: tabs.setOpenedDiffs,
      setGitMutation: core.setGitMutation,
      setError: core.setError,
    }),
    [
      core.beginLoading,
      core.endLoading,
      core.gitSummaryRef,
      core.setError,
      core.setGitGraph,
      core.setGitMutation,
      core.setGitRevision,
      core.setSelectedCommit,
      core.setSummaryByProject,
      projectId,
      refs,
      store,
      tabs.selectedDiffRef,
      tabs.setOpenedDiffs,
      tabs.setSelectedDiff,
    ],
  )
  const readActions = useSourceControlReadActions(actionContext)
  const writeActions = useSourceControlWriteActions(actionContext)

  const openAiDiff = useCallback(
    (rawDiff: unknown) => {
      tabs.setSelectedDiff(parseGitDiff(rawDiff))
      core.setSelectedCommit(null)
      store.setView('changes')
    },
    [core.setSelectedCommit, store, tabs.setSelectedDiff],
  )
  const ai = useGitAiFlow({
    projectId: projectAccessId,
    models: sessionModels,
    refresh: readActions.refresh,
    openDiff: openAiDiff,
  })
  refs.aiRunningRef.current = ai.running

  const applySilentUpdate = useSilentPatchApplier({
    refs,
    setSummaryByProject: core.setSummaryByProject,
    setGitGraph: core.setGitGraph,
    setGitRevision: core.setGitRevision,
    setOpenedDiffs: tabs.setOpenedDiffs,
    setSelectedDiff: tabs.setSelectedDiff,
  })
  const { cancelQueued } = useSourceControlAutoRefresh({
    projectId,
    projectAccessId,
    activeView,
    gitMutation: core.gitMutation,
    aiRunning: ai.running,
    requestGenerationRef: refs.requestGenerationRef,
    projectIdRef: refs.projectIdRef,
    gitSummaryRef: core.gitSummaryRef,
    gitGraphRef: core.gitGraphRef,
    selectedDiffRef: tabs.selectedDiffRef,
    callProject: (operation, payload) => store.callProject(operation, payload),
    onApply: applySilentUpdate,
  })
  refs.cancelAutoRefreshRef.current = cancelQueued

  const value = useMemo<SourceControlState>(
    () => ({
      ai,
      openedDiffs: tabs.openedDiffs,
      selectDiff: tabs.selectDiff,
      closeDiff: tabs.closeDiff,
      closeDiffs: tabs.closeDiffs,
      gitSummary: core.gitSummary,
      gitSummaryProjectId: core.gitSummary === null ? null : projectId,
      gitGraph: core.gitGraph,
      gitRevision: core.gitRevision,
      selectedCommit: core.selectedCommit,
      selectedDiff: tabs.selectedDiff,
      gitMutation: ai.running ? 'commit' : core.gitMutation,
      loading: core.loading,
      error: core.error,
      clearError: core.clearError,
      ...readActions,
      ...writeActions,
    }),
    [
      ai,
      core.clearError,
      core.error,
      core.gitGraph,
      core.gitMutation,
      core.gitRevision,
      core.gitSummary,
      core.loading,
      core.selectedCommit,
      projectId,
      readActions,
      tabs.closeDiff,
      tabs.closeDiffs,
      tabs.openedDiffs,
      tabs.selectDiff,
      tabs.selectedDiff,
      writeActions,
    ],
  )

  return (
    <SourceControlTabsContext.Provider value={tabs.tabsValue}>
      <SourceControlContext.Provider value={value}>{children}</SourceControlContext.Provider>
    </SourceControlTabsContext.Provider>
  )
}

/**
 * 读取源代码管理上下文状态。
 * @throws 当组件不在 SourceControlProvider 子树内时抛出错误。
 */
export function useSourceControl(): SourceControlState {
  const value = useContext(SourceControlContext)
  if (value === null) throw new Error('SourceControlProvider 尚未挂载')
  return value
}

/** 可选读取源代码管理上下文，在未挂载 Provider 时返回 null。 */
export function useOptionalSourceControl(): SourceControlState | null {
  return useContext(SourceControlContext)
}

/** 仅订阅已打开 Git 差异标签列表与切换操作，隔离工作区监听触发的高频 Git 摘要刷新。 */
export function useOptionalSourceControlTabs(): SourceControlTabsState | null {
  return useContext(SourceControlTabsContext)
}
