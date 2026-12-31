/**
 * Git Worktree 异步写操作与导航动作 Hook：运行在 renderer。
 * 将切换活跃 Worktree、新建会话、打开终端、创建/安全移除与 prune 从 Provider 拆分出来，保持状态树简洁。
 */
import { useMemo, useRef, type Dispatch, type SetStateAction } from 'react'
import type {
  GitWorktreeCreateRequest,
  GitWorktreeEntry,
  GitWorktreeListResult,
} from '../../../../shared/git-worktree.ts'
import { normalizeProjectPath, type ProjectSummary } from '../../domain/project.ts'
import type { DesktopWorktreesApi } from '../../platform/contracts.ts'
import type { WorkspaceStore } from '../../models/workspace/store.ts'

/** 格式化主进程/Runtime 抛出的 Worktree 操作错误文案。 */
export function formatWorktreeError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : fallback
  return raw
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

/** 构造 Worktree 操作集合所需的上下文依赖。 */
export interface WorktreeActionsDeps {
  readonly api: DesktopWorktreesApi | undefined
  readonly store: WorkspaceStore
  readonly selectProjectPath: (projectId: string, cwd: string) => void
  readonly project: ProjectSummary | undefined
  readonly projectAccessId: string | null
  readonly managedProjectId: string | undefined
  readonly activeCwd: string | null
  readonly listResult: GitWorktreeListResult | null
  readonly refresh: () => Promise<void>
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly setNotice: Dispatch<SetStateAction<string | null>>
}

async function attachAndSelect(
  deps: WorktreeActionsDeps,
  entry: GitWorktreeEntry,
): Promise<boolean> {
  if (deps.api === undefined || deps.project === undefined || deps.projectAccessId === null) {
    return false
  }
  if (!entry.attachedToProject) {
    const attached = await deps.api.attach({
      projectId: deps.projectAccessId,
      managedProjectId: deps.managedProjectId,
      worktreePath: entry.path,
    })
    if (attached.managedProjectUpdated) await deps.store.refreshSessions()
  }
  deps.selectProjectPath(deps.project.id, entry.path)
  return true
}

async function executeSwitch(deps: WorktreeActionsDeps, entry: GitWorktreeEntry): Promise<boolean> {
  deps.setBusy(true)
  deps.setError(null)
  deps.setNotice(null)
  try {
    const ok = await attachAndSelect(deps, entry)
    if (ok) {
      deps.setNotice(`已切换到 Worktree：${entry.branch ?? entry.head}`)
      await deps.refresh()
    }
    return ok
  } catch (caught) {
    deps.setError(formatWorktreeError(caught, '切换 Worktree 失败'))
    return false
  } finally {
    deps.setBusy(false)
  }
}

async function executeStartSession(
  deps: WorktreeActionsDeps,
  entry: GitWorktreeEntry,
): Promise<boolean> {
  if (deps.project === undefined) return false
  deps.setBusy(true)
  deps.setError(null)
  deps.setNotice(null)
  try {
    const ok = await attachAndSelect(deps, entry)
    if (!ok) return false
    const created = await deps.store.createSession(deps.project.id, undefined, {
      cwd: entry.path,
      forceNew: true,
    })
    if (created) deps.setNotice(`已在 ${entry.branch ?? entry.head} 启动新会话`)
    return created
  } catch (caught) {
    deps.setError(formatWorktreeError(caught, '在 Worktree 启动会话失败'))
    return false
  } finally {
    deps.setBusy(false)
  }
}

async function executeOpenTerminal(
  deps: WorktreeActionsDeps,
  entry: GitWorktreeEntry,
): Promise<boolean> {
  deps.setBusy(true)
  deps.setError(null)
  try {
    const ok = await attachAndSelect(deps, entry)
    if (ok) deps.store.setView('terminal')
    return ok
  } catch (caught) {
    deps.setError(formatWorktreeError(caught, '在 Worktree 打开终端失败'))
    return false
  } finally {
    deps.setBusy(false)
  }
}

async function executeCreate(
  deps: WorktreeActionsDeps,
  request: Omit<GitWorktreeCreateRequest, 'projectId' | 'managedProjectId'>,
  options?: { readonly openSession?: boolean; readonly switchTo?: boolean },
): Promise<GitWorktreeEntry | null> {
  if (deps.api === undefined || deps.project === undefined || deps.projectAccessId === null) {
    throw new Error('当前项目不支持 Git Worktree 操作')
  }
  deps.setBusy(true)
  deps.setError(null)
  deps.setNotice(null)
  try {
    const result = await deps.api.create({
      ...request,
      projectId: deps.projectAccessId,
      managedProjectId: deps.managedProjectId,
    })
    if (result.managedProjectUpdated) await deps.store.refreshSessions()
    if (options?.switchTo !== false || options?.openSession === true) {
      deps.selectProjectPath(deps.project.id, result.entry.path)
    }
    if (options?.openSession) {
      await deps.store.createSession(deps.project.id, undefined, {
        cwd: result.entry.path,
        forceNew: true,
      })
    }
    await deps.refresh()
    deps.setNotice(`已创建 Worktree：${result.entry.branch ?? result.entry.head}`)
    return result.entry
  } finally {
    deps.setBusy(false)
  }
}

async function executeRemove(deps: WorktreeActionsDeps, entry: GitWorktreeEntry, force: boolean) {
  if (deps.api === undefined || deps.project === undefined || deps.projectAccessId === null) {
    return null
  }
  deps.setBusy(true)
  try {
    const result = await deps.api.remove({
      projectId: deps.projectAccessId,
      managedProjectId: deps.managedProjectId,
      worktreePath: entry.path,
      force,
    })
    if (!result.removed) return result
    if (result.managedProjectUpdated) await deps.store.refreshSessions()
    const mainEntry = deps.listResult?.worktrees.find(item => item.isMain)
    if (
      mainEntry !== undefined &&
      normalizeProjectPath(deps.activeCwd) === normalizeProjectPath(entry.path)
    ) {
      deps.selectProjectPath(deps.project.id, mainEntry.path)
    }
    deps.setNotice(`已移除 Worktree：${entry.branch ?? entry.head}`)
    await deps.refresh()
    return result
  } finally {
    deps.setBusy(false)
  }
}

async function executePrune(deps: WorktreeActionsDeps): Promise<void> {
  if (deps.api === undefined || deps.projectAccessId === null) return
  deps.setBusy(true)
  deps.setError(null)
  deps.setNotice(null)
  try {
    const result = await deps.api.prune(deps.projectAccessId)
    deps.setNotice(
      result.prunedCount > 0
        ? `已清理 ${String(result.prunedCount)} 条失效 Worktree 记录。`
        : '没有需要清理的失效 Worktree 记录。',
    )
    await deps.refresh()
  } catch (caught) {
    deps.setError(formatWorktreeError(caught, '清理失效 Worktree 失败'))
  } finally {
    deps.setBusy(false)
  }
}

/** 构造切换、新建会话、开终端、创建、移除与 prune 等 Worktree 操作回调。 */
export function useWorktreeActions(deps: WorktreeActionsDeps) {
  const depsRef = useRef(deps)
  depsRef.current = deps
  return useMemo(
    () => ({
      switchToWorktree: (entry: GitWorktreeEntry) => executeSwitch(depsRef.current, entry),
      startSessionInWorktree: (entry: GitWorktreeEntry) =>
        executeStartSession(depsRef.current, entry),
      openTerminalInWorktree: (entry: GitWorktreeEntry) =>
        executeOpenTerminal(depsRef.current, entry),
      revealWorktree: async (entry: GitWorktreeEntry): Promise<void> => {
        const current = depsRef.current
        if (current.api === undefined || current.projectAccessId === null) return
        try {
          await current.api.reveal(current.projectAccessId, entry.path)
        } catch (caught) {
          current.setError(formatWorktreeError(caught, '在系统文件管理器中显示失败'))
        }
      },
      createWorktree: (
        request: Omit<GitWorktreeCreateRequest, 'projectId' | 'managedProjectId'>,
        options?: { readonly openSession?: boolean; readonly switchTo?: boolean },
      ) => executeCreate(depsRef.current, request, options),
      removeWorktree: (entry: GitWorktreeEntry, force: boolean) =>
        executeRemove(depsRef.current, entry, force),
      pruneWorktrees: () => executePrune(depsRef.current),
    }),
    [],
  )
}
