import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { shallowEqual, useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import type { GitReviewRequest } from '../../../../shared/git-review.ts'
import { useGitAiFlow } from './useGitAiFlow.ts'
import {
  useSourceControlAutoRefresh,
  type SilentGitRefreshPatch,
} from './useSourceControlAutoRefresh.ts'
import {
  diffKey,
  fetchInitialSourceControl,
  formatSourceControlError,
  reconcileOpenedDiffs,
  resolveRefreshedDiff,
  selectSourceControlWorkspace,
  type SourceControlState,
  type SourceControlTabsState,
} from './source-control-refresh.ts'
import {
  parseGitCommit,
  parseGitCommitCreation,
  parseGitDiff,
  parseGitGraph,
  parseGitSummary,
  type GitCommit,
  type GitCommitDetail,
  type GitDiff,
  type GitSummary,
} from './source-control-types.ts'

export { diffKey, type SourceControlTabsState } from './source-control-refresh.ts'

const SourceControlContext = createContext<SourceControlState | null>(null)
const SourceControlTabsContext = createContext<SourceControlTabsState | null>(null)

/** Git 投影与写操作拥有独立的项目代次；文件读取和编辑不参与 Git 刷新。 */
export function SourceControlProvider({ children }: { children: ReactNode }) {
  const store = useWorkspaceStore()
  const { projectId, projectAccessId, sessionModels, activeView } = useWorkspaceSelector(
    selectSourceControlWorkspace,
    shallowEqual,
  )
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const projectGenerationRef = useRef(0)
  const sourceControlRequestGeneration = useRef(0)
  const graphRequestGeneration = useRef(0)
  const mutationGenerationRef = useRef(0)
  const activeLoadingCountRef = useRef(0)
  const deferredGraphTimerRef = useRef<number | null>(null)
  const clearDeferredGraphTimer = useCallback(() => {
    if (deferredGraphTimerRef.current !== null) {
      window.clearTimeout(deferredGraphTimerRef.current)
      deferredGraphTimerRef.current = null
    }
  }, [])
  const [summaryByProject, setSummaryByProject] = useState<[string | null, GitSummary | null]>([
    null,
    null,
  ])
  const gitSummary = summaryByProject[0] === projectId ? summaryByProject[1] : null
  const [gitGraph, setGitGraph] = useState<GitCommit[]>([])
  const [gitRevision, setGitRevision] = useState(0)
  const [selectedCommit, setSelectedCommit] = useState<GitCommitDetail | null>(null)
  const [selectedDiff, setSelectedDiff] = useState<GitDiff | null>(null)
  const [openedDiffs, setOpenedDiffs] = useState<readonly GitDiff[]>([])
  const gitSummaryRef = useRef(gitSummary)
  gitSummaryRef.current = gitSummary
  const gitGraphRef = useRef(gitGraph)
  gitGraphRef.current = gitGraph
  const selectedDiffRef = useRef(selectedDiff)
  selectedDiffRef.current = selectedDiff
  const cancelAutoRefreshRef = useRef<() => void>(() => {})
  useEffect(() => {
    if (selectedDiff !== null)
      setOpenedDiffs(current => [
        ...current.filter(diff => diffKey(diff) !== diffKey(selectedDiff)),
        selectedDiff,
      ])
  }, [selectedDiff])
  const selectDiff = useCallback(
    (id: string) => {
      const diff = openedDiffs.find(item => diffKey(item) === id)
      if (diff) {
        setSelectedDiff(diff)
        store.setView('changes')
      }
    },
    [openedDiffs, store],
  )
  const closeDiff = useCallback(
    (id: string) => {
      const remaining = openedDiffs.filter(item => diffKey(item) !== id)
      setOpenedDiffs(remaining)
      if (selectedDiff && diffKey(selectedDiff) === id) setSelectedDiff(remaining.at(-1) ?? null)
    },
    [openedDiffs, selectedDiff],
  )
  const closeDiffs = useCallback(() => {
    sourceControlRequestGeneration.current += 1
    setOpenedDiffs([])
    setSelectedDiff(null)
    setSelectedCommit(null)
  }, [])
  const [gitMutation, setGitMutation] = useState<'stage' | 'unstage' | 'commit' | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const clearError = useCallback(() => {
    setError(null)
  }, [])
  const beginLoading = useCallback((): number => {
    activeLoadingCountRef.current += 1
    setLoading(true)
    return projectGenerationRef.current
  }, [])
  const endLoading = useCallback((projectGeneration: number) => {
    if (projectGenerationRef.current !== projectGeneration) return
    activeLoadingCountRef.current = Math.max(0, activeLoadingCountRef.current - 1)
    if (activeLoadingCountRef.current === 0) setLoading(false)
  }, [])

  useEffect(() => {
    const projectGeneration = ++projectGenerationRef.current
    const requestGeneration = ++sourceControlRequestGeneration.current
    const graphGeneration = ++graphRequestGeneration.current
    mutationGenerationRef.current += 1
    activeLoadingCountRef.current = 0
    clearDeferredGraphTimer()
    cancelAutoRefreshRef.current()
    setSummaryByProject([null, null])
    setGitGraph([])
    setGitRevision(0)
    setOpenedDiffs([])
    setSelectedCommit(null)
    setSelectedDiff(null)
    setGitMutation(null)
    setError(null)
    if (projectAccessId === null) {
      setLoading(false)
      return
    }
    beginLoading()
    fetchInitialSourceControl({
      callProject: method => store.callProject(method),
      isCurrent: () =>
        sourceControlRequestGeneration.current === requestGeneration &&
        projectIdRef.current === projectId,
      isGraphCurrent: () =>
        graphRequestGeneration.current === graphGeneration && projectIdRef.current === projectId,
      onSummary: summary => setSummaryByProject([projectId, summary]),
      onGraph: setGitGraph,
      onError: setError,
      onFinally: () => endLoading(projectGeneration),
      scheduleGraph: run => {
        deferredGraphTimerRef.current = window.setTimeout(() => {
          deferredGraphTimerRef.current = null
          run()
        }, 300)
      },
    })
    return () => {
      clearDeferredGraphTimer()
      projectGenerationRef.current += 1
      sourceControlRequestGeneration.current += 1
      graphRequestGeneration.current += 1
      mutationGenerationRef.current += 1
      activeLoadingCountRef.current = 0
    }
  }, [beginLoading, clearDeferredGraphTimer, endLoading, projectAccessId, projectId, store])

  const refresh = useCallback(async () => {
    const requestGeneration = ++sourceControlRequestGeneration.current
    graphRequestGeneration.current += 1
    const requestProjectId = projectId
    const loadingGeneration = beginLoading()
    clearDeferredGraphTimer()
    cancelAutoRefreshRef.current()
    try {
      const currentDiff = selectedDiffRef.current
      const [summary, graph] = await Promise.all([
        store.callProject('gitSummary').then(parseGitSummary),
        store.callProject('gitGraph').then(parseGitGraph),
      ])
      if (
        sourceControlRequestGeneration.current !== requestGeneration ||
        projectIdRef.current !== requestProjectId
      )
        return
      if (!summary.available && gitSummaryRef.current?.available === true) {
        throw new Error(summary.message ?? '刷新 Git 状态失败，请重试。')
      }
      const nextDiff = await resolveRefreshedDiff({
        summary,
        currentDiff,
        loadDiff: (relativePath, mode) => store.callProject('gitDiff', { relativePath, mode }),
        silent: false,
      })
      if (
        sourceControlRequestGeneration.current !== requestGeneration ||
        projectIdRef.current !== requestProjectId
      )
        return
      setSummaryByProject([requestProjectId, summary])
      setGitGraph(graph)
      setOpenedDiffs(current => reconcileOpenedDiffs(current, summary, nextDiff, diffKey))
      setSelectedDiff(current => (current === currentDiff ? nextDiff : current))
      setGitRevision(revision => revision + 1)
      setError(null)
    } catch (caught) {
      if (
        sourceControlRequestGeneration.current === requestGeneration &&
        projectIdRef.current === requestProjectId
      )
        setError(formatSourceControlError(caught))
    } finally {
      endLoading(loadingGeneration)
    }
  }, [beginLoading, clearDeferredGraphTimer, endLoading, projectId, store])

  const ai = useGitAiFlow({
    projectId: projectAccessId,
    models: sessionModels,
    refresh,
    openDiff: value => {
      setSelectedDiff(parseGitDiff(value))
      setSelectedCommit(null)
      store.setView('changes')
    },
  })

  const applySilentUpdate = useCallback((patch: SilentGitRefreshPatch) => {
    if (patch.summary !== undefined) setSummaryByProject([projectIdRef.current, patch.summary])
    if (patch.graph !== undefined) setGitGraph(patch.graph)
    setOpenedDiffs(current =>
      reconcileOpenedDiffs(current, patch.summaryForDiffs, patch.nextDiff, diffKey),
    )
    if (patch.diffChanged) {
      setSelectedDiff(current => (current === patch.previousDiff ? patch.nextDiff : current))
    }
    if (patch.changed) setGitRevision(revision => revision + 1)
  }, [])

  const { cancelQueued } = useSourceControlAutoRefresh({
    projectId,
    projectAccessId,
    activeView,
    gitMutation,
    aiRunning: ai.running,
    requestGenerationRef: sourceControlRequestGeneration,
    projectIdRef,
    gitSummaryRef,
    gitGraphRef,
    selectedDiffRef,
    callProject: (operation, payload) => store.callProject(operation, payload),
    onApply: applySilentUpdate,
  })
  cancelAutoRefreshRef.current = cancelQueued

  const openDiff = useCallback(
    async (relativePath: string, mode: 'working' | 'staged' = 'working') => {
      const requestGeneration = ++sourceControlRequestGeneration.current
      const requestProjectId = projectId
      const loadingGeneration = beginLoading()
      try {
        const diff = parseGitDiff(await store.callProject('gitDiff', { relativePath, mode }))
        if (
          sourceControlRequestGeneration.current !== requestGeneration ||
          projectIdRef.current !== requestProjectId
        )
          return
        setSelectedDiff(diff)
        setSelectedCommit(null)
        setError(null)
        store.setView('changes')
      } catch (caught) {
        if (
          sourceControlRequestGeneration.current === requestGeneration &&
          projectIdRef.current === requestProjectId
        )
          setError(formatSourceControlError(caught))
      } finally {
        endLoading(loadingGeneration)
      }
    },
    [beginLoading, endLoading, projectId, store],
  )

  const openCommit = useCallback(
    async (commitHash: string) => {
      const requestGeneration = ++sourceControlRequestGeneration.current
      const requestProjectId = projectId
      const loadingGeneration = beginLoading()
      try {
        const commit = parseGitCommit(await store.callProject('gitCommit', { commitHash }))
        if (
          sourceControlRequestGeneration.current !== requestGeneration ||
          projectIdRef.current !== requestProjectId
        )
          return
        setSelectedCommit(commit)
        setSelectedDiff(null)
        setError(null)
        store.setView('changes')
      } catch (caught) {
        if (
          sourceControlRequestGeneration.current === requestGeneration &&
          projectIdRef.current === requestProjectId
        )
          setError(formatSourceControlError(caught))
      } finally {
        endLoading(loadingGeneration)
      }
    },
    [beginLoading, endLoading, projectId, store],
  )

  const openCommitFile = useCallback(
    async (commitHash: string, relativePath: string) => {
      const requestGeneration = ++sourceControlRequestGeneration.current
      const requestProjectId = projectId
      const loadingGeneration = beginLoading()
      try {
        const diff = parseGitDiff(
          await store.callProject('gitCommitFileDiff', { commitHash, relativePath }),
        )
        if (
          sourceControlRequestGeneration.current !== requestGeneration ||
          projectIdRef.current !== requestProjectId
        )
          return
        setSelectedDiff(diff)
        setError(null)
        store.setView('changes')
      } catch (caught) {
        if (
          sourceControlRequestGeneration.current === requestGeneration &&
          projectIdRef.current === requestProjectId
        )
          setError(formatSourceControlError(caught))
      } finally {
        endLoading(loadingGeneration)
      }
    },
    [beginLoading, endLoading, projectId, store],
  )

  const closeCommit = useCallback(() => {
    sourceControlRequestGeneration.current += 1
    setSelectedCommit(null)
    setSelectedDiff(current => (current?.mode === 'commit' ? null : current))
    setError(null)
  }, [])

  const openReviewFile = useCallback(
    async (request: GitReviewRequest) => {
      const generation = ++sourceControlRequestGeneration.current
      const requestedProject = projectId
      const loadingGeneration = beginLoading()
      try {
        const diff = parseGitDiff(await store.callProject('gitReview', { ...request }))
        if (
          generation !== sourceControlRequestGeneration.current ||
          projectIdRef.current !== requestedProject
        )
          return
        setSelectedDiff(diff)
        setSelectedCommit(null)
        setError(null)
        store.setView('changes')
      } catch (caught) {
        if (
          generation === sourceControlRequestGeneration.current &&
          projectIdRef.current === requestedProject
        )
          setError(formatSourceControlError(caught))
      } finally {
        endLoading(loadingGeneration)
      }
    },
    [beginLoading, endLoading, projectId, store],
  )

  const refreshGitAfterFailure = useCallback(
    async (mutationGeneration: number, requestProjectId: string | null) => {
      try {
        const summary = parseGitSummary(await store.callProject('gitSummary'))
        if (
          mutationGenerationRef.current === mutationGeneration &&
          projectIdRef.current === requestProjectId
        )
          setSummaryByProject([requestProjectId, summary])
      } catch {
        // 保留原始写操作错误；刷新失败不应覆盖更有用的原因。
      }
    },
    [store],
  )

  const stageChanges = useCallback(
    async (relativePaths?: readonly string[]) => {
      if (ai.running) return false
      const mutationGeneration = ++mutationGenerationRef.current
      const requestGeneration = ++sourceControlRequestGeneration.current
      const requestProjectId = projectId
      const loadingGeneration = beginLoading()
      setGitMutation('stage')
      try {
        const payload =
          relativePaths === undefined ? { all: true } : { relativePaths: [...relativePaths] }
        const summary = parseGitSummary(await store.callProject('gitStage', payload))
        if (
          mutationGenerationRef.current !== mutationGeneration ||
          projectIdRef.current !== requestProjectId
        )
          return false
        setSummaryByProject([requestProjectId, summary])
        setOpenedDiffs(current => reconcileOpenedDiffs(current, summary, null, diffKey))
        if (sourceControlRequestGeneration.current === requestGeneration) setSelectedDiff(null)
        setError(null)
        return true
      } catch (caught) {
        if (
          mutationGenerationRef.current === mutationGeneration &&
          projectIdRef.current === requestProjectId
        ) {
          setError(formatSourceControlError(caught))
          await refreshGitAfterFailure(mutationGeneration, requestProjectId)
        }
        return false
      } finally {
        // 写操作锁归属于独立 mutationGeneration，不被并发的 openDiff/closeCommit 跳过而造成永久死锁。
        if (
          mutationGenerationRef.current === mutationGeneration &&
          projectIdRef.current === requestProjectId
        )
          setGitMutation(null)
        endLoading(loadingGeneration)
      }
    },
    [ai.running, beginLoading, endLoading, projectId, refreshGitAfterFailure, store],
  )

  const unstageChanges = useCallback(
    async (relativePaths?: readonly string[], expectedStatusRevision?: string) => {
      if (ai.running) return false
      const mutationGeneration = ++mutationGenerationRef.current
      const requestGeneration = ++sourceControlRequestGeneration.current
      const requestProjectId = projectId
      const loadingGeneration = beginLoading()
      setGitMutation('unstage')
      try {
        const payload =
          relativePaths === undefined
            ? { all: true, expectedStatusRevision }
            : { relativePaths: [...relativePaths] }
        const summary = parseGitSummary(await store.callProject('gitUnstage', payload))
        if (
          mutationGenerationRef.current !== mutationGeneration ||
          projectIdRef.current !== requestProjectId
        )
          return false
        setSummaryByProject([requestProjectId, summary])
        setOpenedDiffs(current => reconcileOpenedDiffs(current, summary, null, diffKey))
        if (sourceControlRequestGeneration.current === requestGeneration) setSelectedDiff(null)
        setError(null)
        return true
      } catch (caught) {
        if (
          mutationGenerationRef.current === mutationGeneration &&
          projectIdRef.current === requestProjectId
        ) {
          setError(formatSourceControlError(caught))
          await refreshGitAfterFailure(mutationGeneration, requestProjectId)
        }
        return false
      } finally {
        if (
          mutationGenerationRef.current === mutationGeneration &&
          projectIdRef.current === requestProjectId
        )
          setGitMutation(null)
        endLoading(loadingGeneration)
      }
    },
    [ai.running, beginLoading, endLoading, projectId, refreshGitAfterFailure, store],
  )

  const commitStaged = useCallback(
    async (commitMessage: string) => {
      if (ai.running) return false
      const mutationGeneration = ++mutationGenerationRef.current
      const requestGeneration = ++sourceControlRequestGeneration.current
      const requestProjectId = projectId
      const loadingGeneration = beginLoading()
      setGitMutation('commit')
      try {
        const result = parseGitCommitCreation(
          await store.callProject('gitCreateCommit', { message: commitMessage }),
        )
        if (
          mutationGenerationRef.current !== mutationGeneration ||
          projectIdRef.current !== requestProjectId
        )
          return false
        setSummaryByProject([requestProjectId, result.summary])
        setOpenedDiffs(current => reconcileOpenedDiffs(current, result.summary, null, diffKey))
        setGitGraph(result.graph)
        if (sourceControlRequestGeneration.current === requestGeneration) {
          setSelectedDiff(null)
          setSelectedCommit(null)
        }
        setError(null)
        store.setView('changes')
        return true
      } catch (caught) {
        if (
          mutationGenerationRef.current === mutationGeneration &&
          projectIdRef.current === requestProjectId
        ) {
          setError(formatSourceControlError(caught))
          await refreshGitAfterFailure(mutationGeneration, requestProjectId)
        }
        return false
      } finally {
        if (
          mutationGenerationRef.current === mutationGeneration &&
          projectIdRef.current === requestProjectId
        ) {
          setGitMutation(null)
        }
        endLoading(loadingGeneration)
      }
    },
    [ai.running, beginLoading, endLoading, projectId, refreshGitAfterFailure, store],
  )

  const tabsValue = useMemo<SourceControlTabsState>(
    () => ({ openedDiffs, selectedDiff, selectDiff, closeDiff, closeDiffs }),
    [openedDiffs, selectedDiff, selectDiff, closeDiff, closeDiffs],
  )
  const value = useMemo<SourceControlState>(
    () => ({
      ai,
      openedDiffs,
      selectDiff,
      closeDiff,
      closeDiffs,
      gitSummary,
      gitSummaryProjectId: gitSummary === null ? null : projectId,
      gitGraph,
      gitRevision,
      selectedCommit,
      selectedDiff,
      gitMutation: ai.running ? 'commit' : gitMutation,
      loading,
      error,
      clearError,
      refresh,
      openDiff,
      openCommit,
      openCommitFile,
      openReviewFile,
      closeCommit,
      stageChanges,
      unstageChanges,
      commitStaged,
    }),
    [
      ai,
      openedDiffs,
      selectDiff,
      closeDiff,
      closeDiffs,
      gitSummary,
      projectId,
      gitGraph,
      gitRevision,
      selectedCommit,
      selectedDiff,
      gitMutation,
      loading,
      error,
      clearError,
      refresh,
      openDiff,
      openCommit,
      openCommitFile,
      openReviewFile,
      closeCommit,
      stageChanges,
      unstageChanges,
      commitStaged,
    ],
  )
  return (
    <SourceControlTabsContext.Provider value={tabsValue}>
      <SourceControlContext.Provider value={value}>{children}</SourceControlContext.Provider>
    </SourceControlTabsContext.Provider>
  )
}

export function useSourceControl(): SourceControlState {
  const value = useContext(SourceControlContext)
  if (value === null) throw new Error('SourceControlProvider 尚未挂载')
  return value
}

export function useOptionalSourceControl() {
  return useContext(SourceControlContext)
}

/** 仅订阅已打开 Git 差异标签列表与切换操作，隔离工作区监听触发的高频 Git 摘要刷新。 */
export function useOptionalSourceControlTabs(): SourceControlTabsState | null {
  return useContext(SourceControlTabsContext)
}
