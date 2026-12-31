/**
 * 源代码管理读写动作 Hook：运行在 renderer。
 * 统一封装手动刷新、打开工作区/暂存区/提交/审阅差异、暂存、取消暂存与创建本地提交的异步调用，
 * 通过独立请求代次与写操作代次防止并发读操作打断写锁或回写过期项目数据。
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { GitReviewRequest } from '../../../../shared/git-review.ts'
import type { WorkspaceStore } from '../../models/workspace/store.ts'
import {
  diffKey,
  formatSourceControlError,
  reconcileOpenedDiffs,
  resolveRefreshedDiff,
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

/** 源代码管理动作 Hook 共享的代次引用与状态写入口。 */
export interface SourceControlActionContext {
  readonly store: WorkspaceStore
  readonly projectId: string | null
  readonly projectIdRef: RefObject<string | null>
  readonly requestGenerationRef: RefObject<number>
  readonly graphGenerationRef: RefObject<number>
  readonly mutationGenerationRef: RefObject<number>
  readonly gitSummaryRef: RefObject<GitSummary | null>
  readonly selectedDiffRef: RefObject<GitDiff | null>
  readonly aiRunningRef: RefObject<boolean>
  readonly cancelAutoRefreshRef: RefObject<() => void>
  readonly beginLoading: () => number
  readonly endLoading: (projectGeneration: number) => void
  readonly clearDeferredGraphTimer: () => void
  readonly setSummaryByProject: Dispatch<SetStateAction<[string | null, GitSummary | null]>>
  readonly setGitGraph: Dispatch<SetStateAction<GitCommit[]>>
  readonly setGitRevision: Dispatch<SetStateAction<number>>
  readonly setSelectedCommit: Dispatch<SetStateAction<GitCommitDetail | null>>
  readonly setSelectedDiff: Dispatch<SetStateAction<GitDiff | null>>
  readonly setOpenedDiffs: Dispatch<SetStateAction<readonly GitDiff[]>>
  readonly setGitMutation: Dispatch<SetStateAction<'stage' | 'unstage' | 'commit' | null>>
  readonly setError: Dispatch<SetStateAction<string | null>>
}

function isRequestActive(
  ctx: SourceControlActionContext,
  expectedGeneration: number,
  expectedProjectId: string | null,
): boolean {
  return (
    ctx.requestGenerationRef.current === expectedGeneration &&
    ctx.projectIdRef.current === expectedProjectId
  )
}

function isMutationActive(
  ctx: SourceControlActionContext,
  expectedGeneration: number,
  expectedProjectId: string | null,
): boolean {
  return (
    ctx.mutationGenerationRef.current === expectedGeneration &&
    ctx.projectIdRef.current === expectedProjectId
  )
}

async function runReadAction<T>(options: {
  readonly ctx: SourceControlActionContext
  readonly run: () => Promise<T>
  readonly onSuccess: (result: T) => void
}): Promise<void> {
  const { ctx, run, onSuccess } = options
  const expectedGeneration = ++ctx.requestGenerationRef.current
  const expectedProjectId = ctx.projectId
  const loadingGeneration = ctx.beginLoading()
  try {
    const result = await run()
    if (!isRequestActive(ctx, expectedGeneration, expectedProjectId)) return
    onSuccess(result)
    ctx.setError(null)
    ctx.store.setView('changes')
  } catch (caught) {
    if (isRequestActive(ctx, expectedGeneration, expectedProjectId)) {
      ctx.setError(formatSourceControlError(caught))
    }
  } finally {
    ctx.endLoading(loadingGeneration)
  }
}

async function executeRefresh(
  ctx: SourceControlActionContext,
  expectedProjectId: string | null,
): Promise<void> {
  const expectedGeneration = ++ctx.requestGenerationRef.current
  ctx.graphGenerationRef.current += 1
  const loadingGeneration = ctx.beginLoading()
  ctx.clearDeferredGraphTimer()
  ctx.cancelAutoRefreshRef.current()
  try {
    const currentDiff = ctx.selectedDiffRef.current
    const [summary, graph] = await Promise.all([
      ctx.store.callProject('gitSummary').then(parseGitSummary),
      ctx.store.callProject('gitGraph').then(parseGitGraph),
    ])
    if (!isRequestActive(ctx, expectedGeneration, expectedProjectId)) return
    if (!summary.available && ctx.gitSummaryRef.current?.available === true) {
      throw new Error(summary.message ?? '刷新 Git 状态失败，请重试。')
    }
    const nextDiff = await resolveRefreshedDiff({
      summary,
      currentDiff,
      loadDiff: (relativePath, mode) => ctx.store.callProject('gitDiff', { relativePath, mode }),
      silent: false,
    })
    if (!isRequestActive(ctx, expectedGeneration, expectedProjectId)) return
    ctx.setSummaryByProject([expectedProjectId, summary])
    ctx.setGitGraph(graph)
    ctx.setOpenedDiffs(current => reconcileOpenedDiffs(current, summary, nextDiff, diffKey))
    ctx.setSelectedDiff(current => (current === currentDiff ? nextDiff : current))
    ctx.setGitRevision(revision => revision + 1)
    ctx.setError(null)
  } catch (caught) {
    if (isRequestActive(ctx, expectedGeneration, expectedProjectId)) {
      ctx.setError(formatSourceControlError(caught))
    }
  } finally {
    ctx.endLoading(loadingGeneration)
  }
}

async function refreshSummaryAfterMutationFailure(
  ctx: SourceControlActionContext,
  mutationGeneration: number,
  expectedProjectId: string | null,
): Promise<void> {
  try {
    const summary = parseGitSummary(await ctx.store.callProject('gitSummary'))
    if (isMutationActive(ctx, mutationGeneration, expectedProjectId)) {
      ctx.setSummaryByProject([expectedProjectId, summary])
    }
  } catch {
    // 保留原始写操作失败提示，避免状态回读错误覆盖更有价值的根因。
  }
}

async function executeStageMutation(options: {
  readonly ctx: SourceControlActionContext
  readonly expectedProjectId: string | null
  readonly kind: 'stage' | 'unstage'
  readonly relativePaths?: readonly string[] | undefined
  readonly expectedStatusRevision?: string | undefined
}): Promise<boolean> {
  const { ctx, expectedProjectId, kind, relativePaths, expectedStatusRevision } = options
  if (ctx.aiRunningRef.current) return false
  const mutationGeneration = ++ctx.mutationGenerationRef.current
  const requestGeneration = ++ctx.requestGenerationRef.current
  const loadingGeneration = ctx.beginLoading()
  ctx.setGitMutation(kind)
  try {
    const allPayload = kind === 'unstage' ? { all: true, expectedStatusRevision } : { all: true }
    const payload = relativePaths === undefined ? allPayload : { relativePaths: [...relativePaths] }
    const operation = kind === 'stage' ? 'gitStage' : 'gitUnstage'
    const summary = parseGitSummary(await ctx.store.callProject(operation, payload))
    if (!isMutationActive(ctx, mutationGeneration, expectedProjectId)) return false
    ctx.setSummaryByProject([expectedProjectId, summary])
    ctx.setOpenedDiffs(current => reconcileOpenedDiffs(current, summary, null, diffKey))
    if (ctx.requestGenerationRef.current === requestGeneration) ctx.setSelectedDiff(null)
    ctx.setError(null)
    return true
  } catch (caught) {
    if (isMutationActive(ctx, mutationGeneration, expectedProjectId)) {
      ctx.setError(formatSourceControlError(caught))
      await refreshSummaryAfterMutationFailure(ctx, mutationGeneration, expectedProjectId)
    }
    return false
  } finally {
    // 写锁由独立 mutationGeneration 守护，避免并发读操作跳过释放导致界面永久卡死。
    if (isMutationActive(ctx, mutationGeneration, expectedProjectId)) {
      ctx.setGitMutation(null)
    }
    ctx.endLoading(loadingGeneration)
  }
}

async function executeCommitStaged(
  ctx: SourceControlActionContext,
  expectedProjectId: string | null,
  commitMessage: string,
): Promise<boolean> {
  if (ctx.aiRunningRef.current) return false
  const mutationGeneration = ++ctx.mutationGenerationRef.current
  const requestGeneration = ++ctx.requestGenerationRef.current
  const loadingGeneration = ctx.beginLoading()
  ctx.setGitMutation('commit')
  try {
    const result = parseGitCommitCreation(
      await ctx.store.callProject('gitCreateCommit', { message: commitMessage }),
    )
    if (!isMutationActive(ctx, mutationGeneration, expectedProjectId)) return false
    ctx.setSummaryByProject([expectedProjectId, result.summary])
    ctx.setOpenedDiffs(current => reconcileOpenedDiffs(current, result.summary, null, diffKey))
    ctx.clearDeferredGraphTimer()
    ctx.graphGenerationRef.current += 1
    ctx.setGitGraph(result.graph)
    if (ctx.requestGenerationRef.current === requestGeneration) {
      ctx.setSelectedDiff(null)
      ctx.setSelectedCommit(null)
    }
    ctx.setError(null)
    ctx.store.setView('changes')
    return true
  } catch (caught) {
    if (isMutationActive(ctx, mutationGeneration, expectedProjectId)) {
      ctx.setError(formatSourceControlError(caught))
      await refreshSummaryAfterMutationFailure(ctx, mutationGeneration, expectedProjectId)
    }
    return false
  } finally {
    if (isMutationActive(ctx, mutationGeneration, expectedProjectId)) {
      ctx.setGitMutation(null)
    }
    ctx.endLoading(loadingGeneration)
  }
}

/** 构造源代码管理上下文的读操作集合（手动刷新与各类 Diff / 提交详情打开）。 */
export function useSourceControlReadActions(ctx: SourceControlActionContext) {
  const { store, projectId } = ctx

  const refresh = useCallback(() => executeRefresh(ctx, projectId), [ctx, projectId])

  const openDiff = useCallback(
    (relativePath: string, mode: 'working' | 'staged' = 'working') =>
      runReadAction({
        ctx,
        run: () => store.callProject('gitDiff', { relativePath, mode }).then(parseGitDiff),
        onSuccess: diff => {
          ctx.setSelectedDiff(diff)
          ctx.setSelectedCommit(null)
        },
      }),
    [ctx, store],
  )

  const openCommit = useCallback(
    (commitHash: string) =>
      runReadAction({
        ctx,
        run: () => store.callProject('gitCommit', { commitHash }).then(parseGitCommit),
        onSuccess: commit => {
          ctx.setSelectedCommit(commit)
          ctx.setSelectedDiff(null)
        },
      }),
    [ctx, store],
  )

  const openCommitFile = useCallback(
    (commitHash: string, relativePath: string) =>
      runReadAction({
        ctx,
        run: () =>
          store.callProject('gitCommitFileDiff', { commitHash, relativePath }).then(parseGitDiff),
        onSuccess: diff => {
          ctx.setSelectedDiff(diff)
        },
      }),
    [ctx, store],
  )

  const openReviewFile = useCallback(
    (request: GitReviewRequest) =>
      runReadAction({
        ctx,
        run: () => store.callProject('gitReview', { ...request }).then(parseGitDiff),
        onSuccess: diff => {
          ctx.setSelectedDiff(diff)
          ctx.setSelectedCommit(null)
        },
      }),
    [ctx, store],
  )

  const closeCommit = useCallback(() => {
    ctx.requestGenerationRef.current += 1
    ctx.setSelectedCommit(null)
    ctx.setSelectedDiff(current => (current?.mode === 'commit' ? null : current))
    ctx.setError(null)
  }, [ctx])

  return { refresh, openDiff, openCommit, openCommitFile, openReviewFile, closeCommit }
}

/** 构造源代码管理上下文的写操作集合（暂存、取消暂存与创建本地提交）。 */
export function useSourceControlWriteActions(ctx: SourceControlActionContext) {
  const { projectId } = ctx

  const stageChanges = useCallback(
    (relativePaths?: readonly string[]) =>
      executeStageMutation({ ctx, expectedProjectId: projectId, kind: 'stage', relativePaths }),
    [ctx, projectId],
  )

  const unstageChanges = useCallback(
    (relativePaths?: readonly string[], expectedStatusRevision?: string) =>
      executeStageMutation({
        ctx,
        expectedProjectId: projectId,
        kind: 'unstage',
        relativePaths,
        expectedStatusRevision,
      }),
    [ctx, projectId],
  )

  const commitStaged = useCallback(
    (commitMessage: string) => executeCommitStaged(ctx, projectId, commitMessage),
    [ctx, projectId],
  )

  return { stageChanges, unstageChanges, commitStaged }
}
