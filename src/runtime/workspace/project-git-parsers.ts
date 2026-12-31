/**
 * 项目 Git 输出解析与差异格式化纯函数模块：运行在后台 Runtime 进程。
 * 负责解析 `git status --porcelain=v2`、`--numstat -z`、`git log` 记录与提交文件清单，
 * 并提供补丁截断、二进制识别、未跟踪文本补丁合成及中文错误转换；不执行 IO 或持有资源。
 */
import { isRecord } from '../../shared/validation.ts'

const MAX_DIFF_LINES = 6_000

/** `git log` / `git show` 共用的字段分隔格式化模板。 */
export const GIT_COMMIT_PRETTY_FORMAT = '%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%at%x1f%s%x1e'

/** 单个变更文件的工作区与暂存区状态及增删行统计。 */
export interface GitChangedFile {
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

/** 项目级 Git 仓库摘要（分支、上下游领先落后与变更文件清单）。 */
export interface GitProjectSummary {
  available: boolean
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: GitChangedFile[]
  additions: number
  deletions: number
  statusRevision?: string
  message?: string
}

/** 提交图视图中的单条提交节点元数据。 */
export interface GitGraphCommit {
  hash: string
  shortHash: string
  parents: string[]
  decorations: string[]
  author: string
  time: number
  subject: string
}

/** 单个提交的详细信息及所涉文件变更清单。 */
export interface GitCommitDetail extends GitGraphCommit {
  files: Array<{
    relativePath: string
    originalPath?: string
    status: string
    additions: number
    deletions: number
    binary: boolean
  }>
}

/** 历史提交中单个文件的差异展示载荷。 */
export interface GitCommitFileDiff {
  relativePath: string
  commitHash: string
  mode: 'commit'
  patch: string
  truncated: boolean
  presentation: 'text' | 'binary' | 'unavailable'
  message?: string
}

/** 经 porcelain v2 解析出的分支头与变更条目集合。 */
export interface ParsedGitStatus {
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: GitChangedFile[]
}

/** 单文件的增删行数与二进制标记。 */
export interface FileDiffStats {
  additions: number
  deletions: number
  binary: boolean
}

function createChangedFile(options: {
  relativePath: string
  originalPath?: string | undefined
  indexStatus: string
  workingTreeStatus: string
  staged: boolean
  conflict: boolean
}): GitChangedFile {
  return {
    relativePath: options.relativePath,
    ...(options.originalPath === undefined || options.originalPath === ''
      ? {}
      : { originalPath: options.originalPath }),
    indexStatus: options.indexStatus,
    workingTreeStatus: options.workingTreeStatus,
    staged: options.staged,
    conflict: options.conflict,
    additions: 0,
    deletions: 0,
    binary: false,
    workingAdditions: 0,
    workingDeletions: 0,
    workingBinary: false,
    stagedAdditions: 0,
    stagedDeletions: 0,
    stagedBinary: false,
  }
}

function parseBranchHeader(record: string, state: ParsedGitStatus): boolean {
  if (record.startsWith('# branch.head ')) {
    const value = record.slice('# branch.head '.length)
    state.branch = value === '(detached)' ? null : value
    return true
  }
  if (record.startsWith('# branch.upstream ')) {
    state.upstream = record.slice('# branch.upstream '.length)
    return true
  }
  if (record.startsWith('# branch.ab ')) {
    const match = /^# branch\.ab \+(\d+) -(\d+)$/u.exec(record)
    if (match !== null) {
      state.ahead = Number(match[1])
      state.behind = Number(match[2])
    }
    return true
  }
  return false
}

/** 解析 `git status --porcelain=v2 --branch -z` 输出为结构化分支与变更列表。 */
export function parsePorcelainV2Status(output: string): ParsedGitStatus {
  const state: ParsedGitStatus = {
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
  }
  const records = output.split('\0')
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (record === undefined || record === '' || parseBranchHeader(record, state)) continue
    if (record.startsWith('? ')) {
      state.files.push(
        createChangedFile({
          relativePath: record.slice(2),
          indexStatus: '?',
          workingTreeStatus: '?',
          staged: false,
          conflict: false,
        }),
      )
      continue
    }
    const ordinary = /^1 ([^ ]{2}) \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/su.exec(record)
    if (ordinary !== null) {
      const xy = ordinary[1] ?? '..'
      state.files.push(
        createChangedFile({
          relativePath: ordinary[2] ?? '',
          indexStatus: xy[0] ?? '.',
          workingTreeStatus: xy[1] ?? '.',
          staged: xy[0] !== '.',
          conflict: false,
        }),
      )
      continue
    }
    const renamed = /^2 ([^ ]{2}) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/su.exec(record)
    if (renamed !== null) {
      const xy = renamed[1] ?? '..'
      const originalPath = records[index + 1]
      if (originalPath !== undefined) index += 1
      state.files.push(
        createChangedFile({
          relativePath: renamed[2] ?? '',
          originalPath,
          indexStatus: xy[0] ?? '.',
          workingTreeStatus: xy[1] ?? '.',
          staged: xy[0] !== '.',
          conflict: false,
        }),
      )
      continue
    }
    const unmerged = /^u ([^ ]{2}) \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/su.exec(record)
    if (unmerged !== null) {
      const xy = unmerged[1] ?? 'UU'
      state.files.push(
        createChangedFile({
          relativePath: unmerged[2] ?? '',
          indexStatus: xy[0] ?? 'U',
          workingTreeStatus: xy[1] ?? 'U',
          staged: true,
          conflict: true,
        }),
      )
    }
  }
  return state
}

/** 将仓库根级状态按 `git rev-parse --show-prefix` 裁剪为当前子目录项目的相对路径视图。 */
export function scopeStatusToProjectPrefix(
  statusOutput: string,
  prefixOutput: string,
): ParsedGitStatus {
  const parsed = parsePorcelainV2Status(statusOutput)
  const prefix = prefixOutput.replace(/\n$/u, '')
  parsed.files = parsed.files.filter(file => file.relativePath.startsWith(prefix))
  for (const file of parsed.files) {
    file.relativePath = file.relativePath.slice(prefix.length)
    if (file.originalPath?.startsWith(prefix)) {
      file.originalPath = file.originalPath.slice(prefix.length)
    } else {
      delete file.originalPath
    }
  }
  return parsed
}

/** 解析 `git diff --numstat -z` 输出，兼容重命名双路径条目并累加同路径统计。 */
export function parseNumstatRecords(output: string): Map<string, FileDiffStats> {
  const statsByPath = new Map<string, FileDiffStats>()
  const records = output.split('\0')
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (record === undefined || record === '') continue
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/u.exec(record)
    if (match === null) continue
    let filePath = match[3]
    if (filePath === '') {
      const renamedTarget = records[index + 2]
      if (renamedTarget === undefined || renamedTarget === '') continue
      filePath = renamedTarget
      index += 2
    }
    if (filePath === undefined || filePath === '') continue
    const isBinary = match[1] === '-' || match[2] === '-'
    const additions = match[1] === '-' ? 0 : Number(match[1])
    const deletions = match[2] === '-' ? 0 : Number(match[2])
    const existing = statsByPath.get(filePath) ?? { additions: 0, deletions: 0, binary: false }
    existing.additions += additions
    existing.deletions += deletions
    existing.binary ||= isBinary
    statsByPath.set(filePath, existing)
  }
  return statsByPath
}

/** 解析以 `GIT_COMMIT_PRETTY_FORMAT` 导出的提交记录列表。 */
export function parseCommitLogRecords(output: string): GitGraphCommit[] {
  return output.split('\x1e').flatMap(rawRecord => {
    const trimmed = rawRecord.trim()
    if (trimmed === '') return []
    const [
      hash,
      shortHash,
      parents = '',
      decorations = '',
      author = '',
      unixSeconds = '',
      subject = '',
    ] = trimmed.split('\x1f')
    if (hash === undefined || shortHash === undefined) return []
    return [
      {
        hash,
        shortHash,
        parents: parents === '' ? [] : parents.split(' '),
        decorations: decorations === '' ? [] : decorations.split(', ').filter(Boolean),
        author,
        time: Number(unixSeconds) * 1_000,
        subject,
      },
    ]
  })
}

/** 将 `git diff-tree --name-status -z` 与 numstat 统计合并为提交详情文件清单。 */
export function parseCommitChangedFiles(
  statusOutput: string,
  statsByPath: ReadonlyMap<string, FileDiffStats>,
): GitCommitDetail['files'] {
  const tokens = statusOutput.split('\0')
  const files: GitCommitDetail['files'] = []
  let index = 0
  while (index < tokens.length) {
    const statusToken = tokens[index++]
    if (statusToken === undefined || statusToken === '') continue
    const kind = statusToken[0] ?? 'M'
    const isRenameOrCopy = kind === 'R' || kind === 'C'
    const originalPath = isRenameOrCopy ? tokens[index++] : undefined
    const relativePath = tokens[index++]
    if (relativePath === undefined || relativePath === '') continue
    const stats = statsByPath.get(relativePath)
    files.push({
      relativePath,
      ...(originalPath === undefined || originalPath === '' ? {} : { originalPath }),
      status: kind,
      additions: stats?.additions ?? 0,
      deletions: stats?.deletions ?? 0,
      binary: stats?.binary ?? false,
    })
  }
  return files
}

/** 判断补丁输出是否表示 Git 二进制差异。 */
export function isBinaryPatchOutput(patch: string): boolean {
  return /^(?:Binary files .+ differ|GIT binary patch)$/mu.test(patch)
}

/** 将补丁行数限制在 6,000 行以内，超出时附加截断提示。 */
export function truncateDiffPatch(patch: string): {
  readonly patch: string
  readonly truncated: boolean
} {
  const lines = patch.split('\n')
  if (lines.length <= MAX_DIFF_LINES) return { patch, truncated: false }
  return {
    patch: `${lines.slice(0, MAX_DIFF_LINES).join('\n')}\n… Diff 已截断 …`,
    truncated: true,
  }
}

/** 为未跟踪的纯文本文件构造统一格式的新文件补丁。 */
export function buildUntrackedTextPatch(relativePath: string, content: string): string {
  const lines = content.split('\n')
  return [
    `diff --git a/${relativePath} b/${relativePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relativePath}`,
    `@@ -0,0 +1,${String(lines.length)} @@`,
    ...lines.map(line => `+${line}`),
  ].join('\n')
}

/** 将 Git 写操作子进程异常转换为面向用户的中文提示，并识别常见配置与锁冲突错误。 */
export function formatGitMutationError(action: string, error: unknown): Error {
  const stderr =
    isRecord(error) && typeof error.stderr === 'string'
      ? error.stderr.trim().replace(/\s+/gu, ' ').slice(0, 1_200)
      : ''
  if (/Please tell me who you are|unable to auto-detect email address/iu.test(stderr)) {
    return new Error(`${action}失败：Git 尚未配置提交者姓名或邮箱`)
  }
  if (/index\.lock/iu.test(stderr)) {
    return new Error(`${action}失败：Git 索引正被其他进程占用`)
  }
  return new Error(stderr === '' ? `${action}失败` : `${action}失败：${stderr}`)
}
