/**
 * 工作区跨进程调用契约定义：供后台 Runtime、Remote 协议生成器与主进程共享类型约束。
 * 纯类型模块，不执行任何运行时逻辑，不持有外部资源。
 */
import type { GitAiAnalysis, GitAiExecution, GitAiPayload } from '../../shared/git-ai.ts'
import type {
  GitBranches,
  GitReview,
  GitReviewDiff,
  GitReviewRequest,
} from '../../shared/git-review.ts'
import type {
  ProjectPathCreatedResult,
  ProjectPathRenamedResult,
  ProjectPathTrashedResult,
} from './project-file-mutations.ts'
import type {
  GitCommitDetail,
  GitCommitFileDiff,
  GitGraphCommit,
  GitProjectSummary,
  ProjectDirectoryEntry,
  ProjectFile,
  ProjectFileWriteResult,
} from './project-service.ts'
import type {
  WorkspaceContentSearchResult,
  WorkspaceFileQueryResult,
  WorkspaceIndexStatus,
} from './workspace-index-service.ts'

/** 主进程用于建立项目目录边界的最小会话摘要列表，不包含完整对话内容。 */
export interface WorkspaceSessionBaseline {
  items: { cwd?: string; updatedAt?: number }[]
}

/** 跨进程项目操作调用载荷；各具体业务入口仍会独立校验必填项、路径与 revision。 */
export interface ProjectCallPayload extends GitReviewRequest, GitAiPayload {
  relativePath?: string
  targetRelativePath?: string
  symbol?: string
  currentRelativePath?: string
  trackRecent?: boolean
  content?: string
  expectedRevision?: string
  overwriteRevision?: string
  force?: boolean
  query?: string
  caseSensitive?: boolean
  mode?: 'working' | 'staged'
  commitHash?: string
  relativePaths?: string[]
  all?: boolean
  expectedStatusRevision?: string
  message?: string
}

/** 目录列表操作的标准返回结构。 */
export interface ProjectDirectoryListing {
  relativePath: string
  entries: ProjectDirectoryEntry[]
  truncated: boolean
}

/** 工作区或暂存区单文件 Diff 返回结构。 */
export interface ProjectGitDiff {
  relativePath: string
  mode: 'working' | 'staged'
  patch: string
  truncated: boolean
  presentation: 'text' | 'binary' | 'unavailable'
  message?: string
}

/** 创建 Git 提交后返回的最新提交哈希、仓库摘要与提交图。 */
export interface ProjectCommitResult {
  commitHash: string
  summary: GitProjectSummary
  graph: readonly GitGraphCommit[]
}

/** 所有受限项目操作的返回结果联合类型，供 Typert 协议生成器执行静态回包校验。 */
export type ProjectCallResult =
  | GitAiAnalysis
  | GitAiExecution
  | { released: boolean }
  | { stale: boolean; running: boolean; completed: GitAiExecution['completed'] }
  | ProjectDirectoryListing
  | ProjectFile
  | ProjectFileWriteResult
  | ProjectPathCreatedResult
  | ProjectPathRenamedResult
  | ProjectPathTrashedResult
  | WorkspaceIndexStatus
  | WorkspaceFileQueryResult
  | WorkspaceContentSearchResult
  | GitProjectSummary
  | ProjectGitDiff
  | readonly GitGraphCommit[]
  | GitCommitDetail
  | GitCommitFileDiff
  | ProjectCommitResult
  | GitBranches
  | GitReview
  | GitReviewDiff
  | { revealed: true }
  | null
