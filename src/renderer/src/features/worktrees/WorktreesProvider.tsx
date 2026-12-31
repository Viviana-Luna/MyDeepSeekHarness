/**
 * Git Worktree 前端状态与操作协调 Provider：运行在 renderer。
 * 统一管理当前选中代码项目的 Worktree 列表、活跃目录切换、快速在 Worktree 启动会话/终端、
 * 以及全局创建与安全移除弹窗，使变更面板、新建会话入口与 GitHub PR 插件共用同一份实时真相源。
 */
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
import type {
  GitWorktreeCreateRequest,
  GitWorktreeEntry,
  GitWorktreeListResult,
} from '../../../../shared/git-worktree.ts'
import { isWorkProject, normalizeProjectPath, type ProjectSummary } from '../../domain/project.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { useOptionalSourceControl } from '../source-control/SourceControlProvider.tsx'
import { WorktreeCreateDialog, type WorktreeCreateFormSubmission } from './WorktreeCreateDialog.tsx'
import { WorktreeRemoveDialog } from './WorktreeRemoveDialog.tsx'

const EMPTY_BRANCHES: readonly string[] = []
import { formatWorktreeError, useWorktreeActions } from './useWorktreeActions.ts'

/** 单个会话行或草稿展示的 Worktree 分支徽标信息。 */
export interface WorktreeCwdBadge {
  readonly branch: string
  readonly isMain: boolean
  readonly path: string
}

/** 全局 Worktree 上下文对外暴露的状态与操作。 */
export interface WorktreesContextValue {
  readonly project: ProjectSummary | undefined
  readonly available: boolean
  readonly unavailableMessage: string | null
  readonly loading: boolean
  readonly busy: boolean
  readonly error: string | null
  readonly notice: string | null
  readonly repoRoot: string | null
  readonly currentBranch: string | null
  readonly defaultBaseDir: string
  readonly branches: readonly string[]
  readonly worktrees: readonly GitWorktreeEntry[]
  readonly activeWorktreePath: string | null
  clearFeedback(): void
  refresh(): Promise<void>
  openCreateDialog(options?: { readonly startSession?: boolean }): void
  openRemoveDialog(entry: GitWorktreeEntry): void
  createWorktree(
    request: Omit<GitWorktreeCreateRequest, 'projectId' | 'managedProjectId'>,
    options?: { readonly openSession?: boolean; readonly switchTo?: boolean },
  ): Promise<GitWorktreeEntry | null>
  switchToWorktree(entry: GitWorktreeEntry): Promise<boolean>
  startSessionInWorktree(entry: GitWorktreeEntry): Promise<boolean>
  openTerminalInWorktree(entry: GitWorktreeEntry): Promise<boolean>
  revealWorktree(entry: GitWorktreeEntry): Promise<void>
  pruneWorktrees(): Promise<void>
  branchBadgeForCwd(cwd: string | null | undefined): WorktreeCwdBadge | null
}

const WorktreesContext = createContext<WorktreesContextValue | null>(null)

function findActiveCodeProject(
  projects: readonly ProjectSummary[],
  selectedProjectId: string | null,
): ProjectSummary | undefined {
  const selected = projects.find(item => item.id === selectedProjectId)
  return selected !== undefined && !isWorkProject(selected) ? selected : undefined
}

function useWorktreeListLoader(
  projectId: string | undefined,
  projectAccessId: string | null,
  managedProjectId: string | undefined,
  syncKey: string,
) {
  const api = window.dshDesktop?.worktrees
  const [listResult, setListResult] = useState<GitWorktreeListResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const seqRef = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current
    if (api === undefined || projectAccessId === null) {
      setListResult(null)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const next = await api.list(projectAccessId, managedProjectId)
      if (seqRef.current !== seq) return
      setListResult(next)
      setError(null)
    } catch (caught) {
      if (seqRef.current !== seq) return
      setError(formatWorktreeError(caught, '读取 Git Worktree 列表失败'))
    } finally {
      if (seqRef.current === seq) setLoading(false)
    }
  }, [api, managedProjectId, projectAccessId])

  useEffect(() => {
    setError(null)
    setNotice(null)
    void refresh()
  }, [projectId, refresh, syncKey])

  return { api, listResult, loading, error, notice, setError, setNotice, refresh }
}

function useWorktreeModals(actions: ReturnType<typeof useWorktreeActions>) {
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [createDefaultSession, setCreateDefaultSession] = useState(true)
  const [removeTarget, setRemoveTarget] = useState<GitWorktreeEntry | null>(null)
  const [removeDirtyWarning, setRemoveDirtyWarning] = useState<{
    readonly dirtyCount: number
    readonly message?: string | undefined
  } | null>(null)
  const [removeError, setRemoveError] = useState<string | null>(null)

  const openCreateDialog = useCallback((options?: { readonly startSession?: boolean }) => {
    setCreateDefaultSession(options?.startSession ?? true)
    setCreateDialogOpen(true)
  }, [])

  const openRemoveDialog = useCallback((entry: GitWorktreeEntry) => {
    setRemoveError(null)
    setRemoveDirtyWarning(entry.dirty ? { dirtyCount: entry.dirtyCount } : null)
    setRemoveTarget(entry)
  }, [])

  const handleDialogCreate = useCallback(
    async (submission: WorktreeCreateFormSubmission) => {
      await actions.createWorktree(
        {
          mode: submission.mode,
          branch: submission.branch,
          baseRef: submission.baseRef,
          customPath: submission.customPath,
        },
        { openSession: submission.openSession, switchTo: true },
      )
      setCreateDialogOpen(false)
    },
    [actions],
  )

  const handleConfirmRemove = useCallback(
    async (force: boolean) => {
      if (removeTarget === null) return
      setRemoveError(null)
      try {
        const result = await actions.removeWorktree(removeTarget, force)
        if (result === null) return
        if (!result.removed && result.requiresForce) {
          setRemoveDirtyWarning({
            dirtyCount: result.dirtyCount ?? Math.max(1, removeTarget.dirtyCount),
            message: result.message,
          })
          return
        }
        setRemoveTarget(null)
        setRemoveDirtyWarning(null)
      } catch (caught) {
        setRemoveError(formatWorktreeError(caught, '移除 Worktree 失败'))
      }
    },
    [actions, removeTarget],
  )

  return {
    createDialogOpen,
    createDefaultSession,
    removeTarget,
    removeDirtyWarning,
    removeError,
    openCreateDialog,
    openRemoveDialog,
    closeCreateDialog: () => setCreateDialogOpen(false),
    closeRemoveDialog: () => {
      setRemoveTarget(null)
      setRemoveDirtyWarning(null)
      setRemoveError(null)
    },
    handleDialogCreate,
    handleConfirmRemove,
  }
}

/** 挂载当前项目的 Git Worktree 管理状态与全局创建/移除弹窗。 */
export function WorktreesProvider({ children }: { readonly children: ReactNode }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const projectWorkspace = useOptionalProjectWorkspace()
  const sourceControl = useOptionalSourceControl()
  const project = useMemo(
    () => findActiveCodeProject(snapshot.projects, snapshot.selectedProjectId),
    [snapshot.projects, snapshot.selectedProjectId],
  )
  const activeCwd = project?.cwd ?? null
  const loader = useWorktreeListLoader(
    project?.id,
    project?.projectAccessId ?? null,
    project?.managedProjectId,
    `${activeCwd ?? ''}:${String(sourceControl?.gitRevision ?? 0)}`,
  )
  const [busy, setBusy] = useState(false)

  const selectProjectPath = useCallback(
    (projectId: string, cwd: string) => {
      if (typeof projectWorkspace?.selectProjectPath === 'function') {
        projectWorkspace.selectProjectPath(projectId, cwd)
      } else {
        store.selectProjectPath(projectId, cwd)
      }
    },
    [projectWorkspace, store],
  )

  const actions = useWorktreeActions({
    api: loader.api,
    store,
    selectProjectPath,
    project,
    projectAccessId: project?.projectAccessId ?? null,
    managedProjectId: project?.managedProjectId,
    activeCwd,
    listResult: loader.listResult,
    refresh: loader.refresh,
    setBusy,
    setError: loader.setError,
    setNotice: loader.setNotice,
  })
  const modals = useWorktreeModals(actions)

  const badgeIndex = useMemo(() => {
    const map = new Map<string, WorktreeCwdBadge>()
    for (const entry of loader.listResult?.worktrees ?? []) {
      map.set(normalizeProjectPath(entry.path), {
        branch: entry.branch ?? entry.head,
        isMain: entry.isMain,
        path: entry.path,
      })
    }
    return map
  }, [loader.listResult?.worktrees])

  const branchBadgeForCwd = useCallback(
    (cwd: string | null | undefined): WorktreeCwdBadge | null => {
      const key = normalizeProjectPath(cwd)
      return key === '' ? null : (badgeIndex.get(key) ?? null)
    },
    [badgeIndex],
  )

  const value = useMemo<WorktreesContextValue>(
    () => ({
      project,
      available: loader.listResult?.available === true,
      unavailableMessage:
        loader.listResult?.available === false ? (loader.listResult.message ?? null) : null,
      loading: loader.loading,
      busy,
      error: loader.error,
      notice: loader.notice,
      repoRoot: loader.listResult?.repoRoot ?? null,
      currentBranch: loader.listResult?.currentBranch ?? null,
      defaultBaseDir: loader.listResult?.defaultBaseDir ?? '',
      branches: loader.listResult?.branches ?? [],
      worktrees: loader.listResult?.worktrees ?? [],
      activeWorktreePath: activeCwd,
      clearFeedback: () => {
        loader.setError(null)
        loader.setNotice(null)
      },
      refresh: loader.refresh,
      openCreateDialog: modals.openCreateDialog,
      openRemoveDialog: modals.openRemoveDialog,
      createWorktree: actions.createWorktree,
      switchToWorktree: actions.switchToWorktree,
      startSessionInWorktree: actions.startSessionInWorktree,
      openTerminalInWorktree: actions.openTerminalInWorktree,
      revealWorktree: actions.revealWorktree,
      pruneWorktrees: actions.pruneWorktrees,
      branchBadgeForCwd,
    }),
    [
      actions,
      activeCwd,
      branchBadgeForCwd,
      busy,
      loader,
      modals.openCreateDialog,
      modals.openRemoveDialog,
      project,
    ],
  )

  return (
    <WorktreesContext.Provider value={value}>
      {children}
      <WorktreeCreateDialog
        open={modals.createDialogOpen}
        projectName={project?.name ?? '项目'}
        currentBranch={loader.listResult?.currentBranch ?? null}
        defaultBaseDir={loader.listResult?.defaultBaseDir ?? ''}
        branches={loader.listResult?.branches ?? EMPTY_BRANCHES}
        busy={busy}
        defaultOpenSession={modals.createDefaultSession}
        onPickDirectory={() => store.pickProjectDirectory()}
        onCancel={modals.closeCreateDialog}
        onSubmit={modals.handleDialogCreate}
      />
      <WorktreeRemoveDialog
        target={modals.removeTarget}
        busy={busy}
        dirtyWarning={modals.removeDirtyWarning}
        error={modals.removeError}
        onCancel={modals.closeRemoveDialog}
        onConfirm={modals.handleConfirmRemove}
      />
    </WorktreesContext.Provider>
  )
}

/** 读取当前项目的 Git Worktree 上下文（必须位于 `WorktreesProvider` 内）。 */
export function useWorktrees(): WorktreesContextValue {
  const value = useContext(WorktreesContext)
  if (value === null) throw new Error('useWorktrees 必须在 WorktreesProvider 内部使用')
  return value
}

/** 可选读取 Git Worktree 上下文；未挂载 Provider 时安全返回 null。 */
export function useOptionalWorktrees(): WorktreesContextValue | null {
  return useContext(WorktreesContext)
}
