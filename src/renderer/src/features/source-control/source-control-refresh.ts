/**
 * 渲染进程 Git 状态无感刷新辅助逻辑：比较摘要、提交图与差异是否实质变化，
 * 避免后台自动刷新产生无意义重渲染、闪烁或意外关闭确认对话框。
 */
import {
  parseGitDiff,
  parseGitGraph,
  parseGitSummary,
  type GitCommit,
  type GitCommitDetail,
  type GitDiff,
  type GitSummary,
} from './source-control-types.ts'
import { normalizeProjectPath } from '../../domain/project.ts'
import type { WorkspaceSnapshot } from '../../models/workspace/store.ts'
import type { GitReviewRequest } from '../../../../shared/git-review.ts'
import type { GitAiFlow } from './useGitAiFlow.ts'

/** 供顶栏与工作标签消费的轻量 Git 差异标签上下文（独立于高频摘要与提交图刷新）。 */
export interface SourceControlTabsState {
  readonly openedDiffs: readonly GitDiff[]
  readonly selectedDiff: GitDiff | null
  selectDiff(id: string): void
  closeDiff(id: string): void
  closeDiffs(): void
}

/** 生成单个 Git 差异文档的稳定复合键，供工作标签去重与匹配使用。 */
export function diffKey(diff: GitDiff): string {
  return JSON.stringify([
    diff.mode,
    diff.relativePath,
    diff.commitHash,
    diff.reviewTitle,
    diff.sources,
  ])
}

/** 清理 Git 远程调用异常中的 Electron IPC 包装前缀。 */
export function formatSourceControlError(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'Git 操作失败'
  return raw
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

/** 源代码管理上下文状态契约。 */
export interface SourceControlState extends SourceControlTabsState {
  ai: GitAiFlow
  gitSummary: GitSummary | null
  gitSummaryProjectId?: string | null
  gitGraph: readonly GitCommit[]
  gitRevision: number
  selectedCommit: GitCommitDetail | null
  selectedDiff: GitDiff | null
  gitMutation: 'stage' | 'unstage' | 'commit' | null
  loading: boolean
  error: string | null
  clearError(): void
  refresh(): Promise<void>
  openDiff(relativePath: string, mode?: 'working' | 'staged'): Promise<void>
  openCommit(commitHash: string): Promise<void>
  openCommitFile(commitHash: string, relativePath: string): Promise<void>
  openReviewFile(request: GitReviewRequest): Promise<void>
  closeCommit(): void
  stageChanges(relativePaths?: readonly string[]): Promise<boolean>
  unstageChanges(
    relativePaths?: readonly string[],
    expectedStatusRevision?: string,
  ): Promise<boolean>
  commitStaged(message: string): Promise<boolean>
}

/** 判断 Diff 是否属于可随工作区/暂存区变化自动刷新的类型。 */
export function isTrackableGitDiff(diff: GitDiff | null): diff is GitDiff & {
  mode: 'working' | 'staged'
} {
  return diff !== null && (diff.mode === 'working' || diff.mode === 'staged')
}

/** 按最新 Git 摘要刷新或清理当前打开的工作区/暂存区 Diff。 */
export async function resolveRefreshedDiff(options: {
  summary: GitSummary
  currentDiff: GitDiff | null
  loadDiff: (relativePath: string, mode: 'working' | 'staged') => Promise<unknown>
  silent: boolean
}): Promise<GitDiff | null> {
  const { summary, currentDiff, loadDiff, silent } = options
  if (!isTrackableGitDiff(currentDiff)) return currentDiff
  if (!hasMatchingFileChange(summary, currentDiff)) return null
  try {
    return parseGitDiff(await loadDiff(currentDiff.relativePath, currentDiff.mode))
  } catch (error) {
    if (silent) return currentDiff
    throw error
  }
}

/** 判断两次 Git 摘要在界面可感知的字段上是否完全一致，用于保持旧对象引用避免抖动。 */
export function isSameGitSummary(previous: GitSummary | null, next: GitSummary): boolean {
  if (previous === null) return false
  if (
    previous.available !== next.available ||
    previous.branch !== next.branch ||
    previous.upstream !== next.upstream ||
    previous.ahead !== next.ahead ||
    previous.behind !== next.behind ||
    previous.additions !== next.additions ||
    previous.deletions !== next.deletions ||
    previous.message !== next.message ||
    previous.files.length !== next.files.length
  ) {
    return false
  }
  if (previous.statusRevision !== undefined && next.statusRevision !== undefined) {
    return previous.statusRevision === next.statusRevision
  }
  return previous.files.every((file, index) => {
    const other = next.files[index]
    return (
      other !== undefined &&
      file.relativePath === other.relativePath &&
      file.indexStatus === other.indexStatus &&
      file.workingTreeStatus === other.workingTreeStatus &&
      file.staged === other.staged &&
      file.conflict === other.conflict &&
      file.additions === other.additions &&
      file.deletions === other.deletions
    )
  })
}

/** 判断两次提交图快照是否实质一致（对比数量与每个节点的哈希及装饰标签）。 */
export function isSameGitGraph(
  previous: readonly GitCommit[],
  next: readonly GitCommit[],
): boolean {
  if (previous.length !== next.length) return false
  return previous.every((commit, index) => {
    const other = next[index]
    return (
      other !== undefined &&
      commit.hash === other.hash &&
      commit.decorations.length === other.decorations.length &&
      commit.decorations.every((item, itemIndex) => item === other.decorations[itemIndex])
    )
  })
}

/** 判断两次工作区或暂存区 Diff 内容是否实质一致。 */
export function isSameGitDiff(previous: GitDiff | null, next: GitDiff | null): boolean {
  if (previous === next) return true
  if (previous === null || next === null) return false
  return (
    previous.mode === next.mode &&
    previous.relativePath === next.relativePath &&
    previous.presentation === next.presentation &&
    previous.truncated === next.truncated &&
    previous.message === next.message &&
    previous.patch === next.patch
  )
}

/** 判断当前打开的工作区/暂存区 Diff 对应的文件在最新摘要中是否仍然存在对应模式的变更。 */
export function hasMatchingFileChange(summary: GitSummary, diff: GitDiff): boolean {
  if (!summary.available) return false
  const file = summary.files.find(item => item.relativePath === diff.relativePath)
  if (file === undefined) return false
  if (diff.mode === 'staged') return file.staged && !file.conflict
  if (diff.mode === 'working') {
    return file.conflict || file.workingTreeStatus !== '.' || file.indexStatus === '?'
  }
  return true
}

/**
 * 按最新摘要裁剪已消失的工作区/暂存区标签，并用新拉取的 Diff 更新对应条目；
 * 若列表无实质变化则返回原引用，避免触发无关重渲染。
 */
export function reconcileOpenedDiffs(
  opened: readonly GitDiff[],
  summary: GitSummary,
  updatedDiff: GitDiff | null,
  keyOf: (diff: GitDiff) => string,
): readonly GitDiff[] {
  const updatedKey = updatedDiff === null ? null : keyOf(updatedDiff)
  let changed = false
  const next: GitDiff[] = []
  for (const item of opened) {
    if (item.mode === 'working' || item.mode === 'staged') {
      if (!hasMatchingFileChange(summary, item)) {
        changed = true
        continue
      }
      if (updatedDiff !== null && updatedKey === keyOf(item) && !isSameGitDiff(item, updatedDiff)) {
        changed = true
        next.push(updatedDiff)
        continue
      }
    }
    next.push(item)
  }
  return changed ? next : opened
}

/** 解析当前工作台快照下源代码管理应绑定的目标项目标识与受信任项目访问标识。 */
export function resolveSourceControlTarget(snapshot: {
  readonly selectedProjectId: string | null
  readonly selectedSessionId: string | null
  readonly newSessionProjectId: string | null
  readonly sessions: readonly { readonly sessionId: string; readonly cwd?: string | undefined }[]
  readonly projects: readonly {
    readonly id: string
    readonly cwd?: string | undefined
    readonly projectAccessId?: string | undefined
    readonly paths?: readonly { readonly cwd: string }[] | undefined
  }[]
}): { readonly projectId: string | null; readonly projectAccessId: string | null } {
  const selectedSession = snapshot.sessions.find(
    session => session.sessionId === snapshot.selectedSessionId,
  )
  const sessionCwdKey = normalizeProjectPath(selectedSession?.cwd)
  const matchedBySession =
    sessionCwdKey === ''
      ? undefined
      : snapshot.projects.find(project => {
          if (normalizeProjectPath(project.cwd) === sessionCwdKey) return true
          return (
            project.paths?.some(entry => normalizeProjectPath(entry.cwd) === sessionCwdKey) ?? false
          )
        })
  const projectId =
    snapshot.selectedProjectId ??
    (selectedSession === undefined ? snapshot.newSessionProjectId : null) ??
    matchedBySession?.id ??
    null
  const projectAccessId =
    snapshot.projects.find(project => project.id === projectId)?.projectAccessId ?? null
  return { projectId, projectAccessId }
}

/** 提取源代码管理上下文订阅所需的最小工作台快照切片，隔离流式消息与界面细节变动。 */
export function selectSourceControlWorkspace(snapshot: WorkspaceSnapshot) {
  const target = resolveSourceControlTarget(snapshot)
  return {
    projectId: target.projectId,
    projectAccessId: target.projectAccessId,
    sessionModels: snapshot.sessionModels,
    activeView:
      snapshot.activeView === 'changes' || snapshot.navigationView === 'changes'
        ? 'changes'
        : snapshot.activeView,
  }
}

/** 切换项目后先拉取 Git 摘要，再错峰 300ms 补拉提交历史图，避免启动期子进程并发抢占。 */
export function fetchInitialSourceControl(options: {
  readonly callProject: (method: 'gitSummary' | 'gitGraph') => Promise<unknown>
  readonly isCurrent: () => boolean
  readonly isGraphCurrent?: () => boolean
  readonly onSummary: (summary: GitSummary) => void
  readonly onGraph: (graph: GitCommit[]) => void
  readonly onError: (message: string) => void
  readonly onFinally: () => void
  readonly scheduleGraph: (run: () => void) => void
}): void {
  const graphCurrent = options.isGraphCurrent ?? options.isCurrent
  void options
    .callProject('gitSummary')
    .then(parseGitSummary)
    .then(summary => {
      if (!options.isCurrent()) return
      options.onSummary(summary)
      options.scheduleGraph(() => {
        if (!graphCurrent()) return
        void options
          .callProject('gitGraph')
          .then(parseGitGraph)
          .then(graph => {
            if (graphCurrent()) options.onGraph(graph)
          })
          .catch(() => undefined)
      })
    })
    .catch((caught: unknown) => {
      if (options.isCurrent()) options.onError(formatSourceControlError(caught))
    })
    .finally(options.onFinally)
}
