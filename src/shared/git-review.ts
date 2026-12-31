/**
 * Git 变更审阅范围与差异展示共享契约。
 *
 * 在后台 GitReviewService、主进程项目转发与 renderer 源代码管理审阅视图之间共享。
 * 前端仅传递不可变审阅标识与项目内相对路径，不自行指定磁盘工作目录；本模块不持有运行时资源。
 */

/** Git 审阅结果中的单个变更文件摘要。 */
export interface GitReviewFile {
  relativePath: string
  status: string
  additions: number
  deletions: number
  binary: boolean
}

/** 分支对比或轮次快照对比的审阅概览结果。 */
export interface GitReview {
  kind: 'git-review'
  available: boolean
  reviewId: string
  title: string
  sources: string[]
  files: GitReviewFile[]
  message?: string
}

/** 仓库可用比较分支及默认基准分支信息。 */
export interface GitBranches {
  kind: 'git-branches'
  branches: string[]
  current: string
  defaultBase: string
}

/** 审阅范围内单个文件的统一补丁差异展示数据。 */
export interface GitReviewDiff {
  kind: 'git-review-diff'
  mode: 'review'
  relativePath: string
  reviewTitle: string
  sources: string[]
  patch: string
  truncated: boolean
  presentation: 'text' | 'binary' | 'unavailable'
  message?: string
}

/** 查询分支或轮次审阅清单及单文件差异的请求参数。 */
export interface GitReviewRequest {
  comparison?: 'branch' | 'turn'
  baseRef?: string
  sessionId?: string
  reviewId?: string
  relativePath?: string
}
