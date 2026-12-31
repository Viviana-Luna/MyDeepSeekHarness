/**
 * 源代码管理前端数据结构与 IPC 载荷校验器：运行在 renderer。
 * 将主进程项目服务返回的未知对象解析为可信的 Git 摘要、提交历史、提交详情与差异类型，
 * 不持有任何运行时资源或副作用。
 */
import { isRecord } from '../../../../shared/validation.ts'

/** 单个受跟踪或未跟踪变更文件在工作区与暂存区的状态及增删统计。 */
export interface ChangedFile {
  relativePath: string
  originalPath?: string
  indexStatus: string
  workingTreeStatus: string
  staged: boolean
  conflict: boolean
  additions: number
  deletions: number
  binary: boolean
  workingAdditions: number
  workingDeletions: number
  workingBinary: boolean
  stagedAdditions: number
  stagedDeletions: number
  stagedBinary: boolean
}

/** 当前项目工作区的 Git 分支、远端同步与变更文件概览。 */
export interface GitSummary {
  available: boolean
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: ChangedFile[]
  additions: number
  deletions: number
  statusRevision?: string
  message?: string
}

/** 提交历史图中的单条提交节点元数据。 */
export interface GitCommit {
  hash: string
  shortHash: string
  parents: string[]
  decorations: string[]
  author: string
  time: number
  subject: string
}

/** 展开某个历史提交后展示的详情及受影响文件列表。 */
export interface GitCommitDetail extends GitCommit {
  files: Array<{
    relativePath: string
    originalPath?: string
    status: string
    additions: number
    deletions: number
    binary: boolean
  }>
}

/** 单文件代码差异文档，覆盖工作区、暂存区、历史提交与分支/轮次审阅四种来源。 */
export interface GitDiff {
  relativePath: string
  mode: 'working' | 'staged' | 'commit' | 'review'
  reviewTitle?: string
  sources?: string[]
  commitHash?: string
  patch: string
  truncated: boolean
  presentation: 'text' | 'binary' | 'unavailable'
  message?: string
}

const VALID_DIFF_MODES = new Set<GitDiff['mode']>(['working', 'staged', 'commit', 'review'])

function readNumberOrZero(value: unknown): number {
  return Number(value) || 0
}

function readStringOrDefault(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function parseChangedFile(value: unknown): ChangedFile | null {
  if (!isRecord(value) || typeof value.relativePath !== 'string') return null
  const result: ChangedFile = {
    relativePath: value.relativePath,
    indexStatus: readStringOrDefault(value.indexStatus, '.'),
    workingTreeStatus: readStringOrDefault(value.workingTreeStatus, '.'),
    staged: value.staged === true,
    conflict: value.conflict === true,
    additions: readNumberOrZero(value.additions),
    deletions: readNumberOrZero(value.deletions),
    binary: value.binary === true,
    workingAdditions: readNumberOrZero(value.workingAdditions),
    workingDeletions: readNumberOrZero(value.workingDeletions),
    workingBinary: value.workingBinary === true,
    stagedAdditions: readNumberOrZero(value.stagedAdditions),
    stagedDeletions: readNumberOrZero(value.stagedDeletions),
    stagedBinary: value.stagedBinary === true,
  }
  if (typeof value.originalPath === 'string') result.originalPath = value.originalPath
  return result
}

function parseCommitBase(value: Record<string, unknown>): GitCommit | null {
  if (typeof value.hash !== 'string' || typeof value.shortHash !== 'string') return null
  return {
    hash: value.hash,
    shortHash: value.shortHash,
    parents: readStringArray(value.parents),
    decorations: readStringArray(value.decorations),
    author: readStringOrDefault(value.author, ''),
    time: readNumberOrZero(value.time),
    subject: readStringOrDefault(value.subject, ''),
  }
}

function parseCommitFile(value: unknown): GitCommitDetail['files'][number] | null {
  if (!isRecord(value) || typeof value.relativePath !== 'string') return null
  const file: GitCommitDetail['files'][number] = {
    relativePath: value.relativePath,
    status: readStringOrDefault(value.status, 'M'),
    additions: readNumberOrZero(value.additions),
    deletions: readNumberOrZero(value.deletions),
    binary: value.binary === true,
  }
  if (typeof value.originalPath === 'string') file.originalPath = value.originalPath
  return file
}

function parseDiffPresentation(value: unknown): GitDiff['presentation'] {
  if (value === 'binary' || value === 'unavailable') return value
  return 'text'
}

/**
 * 校验并解析项目服务返回的 Git 状态摘要。
 * @throws 当返回值不是对象结构时抛出中文错误。
 */
export function parseGitSummary(value: unknown): GitSummary {
  if (!isRecord(value)) throw new Error('项目服务返回了无效的 Git 状态')
  const files: ChangedFile[] = []
  if (Array.isArray(value.files)) {
    for (const entry of value.files) {
      const parsed = parseChangedFile(entry)
      if (parsed !== null) files.push(parsed)
    }
  }
  const summary: GitSummary = {
    available: value.available === true,
    branch: readNullableString(value.branch),
    upstream: readNullableString(value.upstream),
    ahead: readNumberOrZero(value.ahead),
    behind: readNumberOrZero(value.behind),
    files,
    additions: readNumberOrZero(value.additions),
    deletions: readNumberOrZero(value.deletions),
  }
  if (typeof value.statusRevision === 'string') summary.statusRevision = value.statusRevision
  if (typeof value.message === 'string') summary.message = value.message
  return summary
}

/** 将提交历史响应解析为有效提交数组，非数组或格式残缺的条目会被安全忽略。 */
export function parseGitGraph(value: unknown): GitCommit[] {
  if (!Array.isArray(value)) return []
  const commits: GitCommit[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const commit = parseCommitBase(entry)
    if (commit !== null) commits.push(commit)
  }
  return commits
}

/**
 * 校验并解析单个历史提交详情及其变更文件列表。
 * @throws 当提交哈希缺失或文件列表不是数组时抛出中文错误。
 */
export function parseGitCommit(value: unknown): GitCommitDetail {
  if (!isRecord(value) || !Array.isArray(value.files)) {
    throw new Error('项目服务返回了无效的 Git 提交详情')
  }
  const base = parseCommitBase(value)
  if (base === null) throw new Error('项目服务返回了无效的 Git 提交详情')
  const files: GitCommitDetail['files'] = []
  for (const entry of value.files) {
    const parsed = parseCommitFile(entry)
    if (parsed !== null) files.push(parsed)
  }
  return { ...base, files }
}

/**
 * 校验并解析单文件 Diff 载荷。
 * @throws 当路径、补丁或模式非法，或提交模式缺少 commitHash 时抛出中文错误。
 */
export function parseGitDiff(value: unknown): GitDiff {
  if (
    !isRecord(value) ||
    typeof value.relativePath !== 'string' ||
    typeof value.patch !== 'string' ||
    !VALID_DIFF_MODES.has(value.mode as GitDiff['mode'])
  ) {
    throw new Error('项目服务返回了无效的 Git Diff')
  }
  const mode = value.mode as GitDiff['mode']
  if (mode === 'commit' && typeof value.commitHash !== 'string') {
    throw new Error('项目服务返回了无效的提交文件 Diff')
  }
  const diff: GitDiff = {
    relativePath: value.relativePath,
    mode,
    patch: value.patch,
    truncated: value.truncated === true,
    presentation: parseDiffPresentation(value.presentation),
  }
  if (typeof value.reviewTitle === 'string') diff.reviewTitle = value.reviewTitle
  if (Array.isArray(value.sources)) diff.sources = readStringArray(value.sources)
  if (typeof value.commitHash === 'string') diff.commitHash = value.commitHash
  if (typeof value.message === 'string') diff.message = value.message
  return diff
}

/**
 * 校验并解析本地提交创建接口的返回结果，同时还原最新状态摘要与提交历史图。
 * @throws 当提交哈希缺失或嵌套的摘要无效时抛出中文错误。
 */
export function parseGitCommitCreation(value: unknown): {
  commitHash: string
  summary: GitSummary
  graph: GitCommit[]
} {
  if (!isRecord(value) || typeof value.commitHash !== 'string') {
    throw new Error('项目服务返回了无效的 Git 提交结果')
  }
  return {
    commitHash: value.commitHash,
    summary: parseGitSummary(value.summary),
    graph: parseGitGraph(value.graph),
  }
}
