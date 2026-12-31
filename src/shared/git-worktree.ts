/**
 * Git Worktree 共享契约、通道常量与输入边界校验：供主进程、后台 Runtime 与 renderer 共用，
 * 统一规范 Worktree 列表、默认路径规则、创建/移除/清理参数及 porcelain 解析逻辑。
 */

/** 桌面端 Git Worktree 私有 IPC 通道集合。 */
export const DESKTOP_WORKTREE_CHANNELS = Object.freeze({
  list: 'dsh-desktop:worktree:list',
  suggestPath: 'dsh-desktop:worktree:suggest-path',
  create: 'dsh-desktop:worktree:create',
  remove: 'dsh-desktop:worktree:remove',
  prune: 'dsh-desktop:worktree:prune',
  attach: 'dsh-desktop:worktree:attach',
  reveal: 'dsh-desktop:worktree:reveal',
})

/** Worktree 创建来源模式：新建分支、检出已有分支、或拉取远端 PR 引用。 */
export type GitWorktreeCreateMode = 'new-branch' | 'existing-branch' | 'pr-ref'

/** 单个 Git Worktree 实时状态条目。 */
export interface GitWorktreeEntry {
  readonly path: string
  readonly branch: string | null
  readonly head: string
  readonly isMain: boolean
  readonly dirty: boolean
  readonly dirtyCount: number
  readonly locked: boolean
  readonly lockReason?: string | undefined
  readonly prunable: boolean
  readonly pruneReason?: string | undefined
  readonly attachedToProject: boolean
}

/** 列出当前项目 Git Worktree 的聚合结果。 */
export interface GitWorktreeListResult {
  readonly available: boolean
  readonly message?: string | undefined
  readonly repoRoot: string | null
  readonly currentBranch: string | null
  readonly defaultBaseDir: string
  readonly branches: readonly string[]
  readonly worktrees: readonly GitWorktreeEntry[]
}

/** 预览新 Worktree 默认落地目录的请求参数。 */
export interface GitWorktreeSuggestPathRequest {
  readonly projectId: string
  readonly managedProjectId?: string | undefined
  readonly branch: string
}

/** 创建新 Git Worktree 的请求参数。 */
export interface GitWorktreeCreateRequest {
  readonly projectId: string
  readonly managedProjectId?: string | undefined
  readonly mode: GitWorktreeCreateMode
  readonly branch: string
  readonly baseRef?: string | undefined
  readonly customPath?: string | undefined
  readonly prNumber?: number | undefined
  readonly remote?: string | undefined
}

/** 创建 Git Worktree 后的返回结果。 */
export interface GitWorktreeCreateResult {
  readonly entry: GitWorktreeEntry
  readonly managedProjectUpdated: boolean
}

/** 安全移除单个 Git Worktree 的请求参数。 */
export interface GitWorktreeRemoveRequest {
  readonly projectId: string
  readonly managedProjectId?: string | undefined
  readonly worktreePath: string
  readonly force?: boolean | undefined
}

/** 移除 Git Worktree 后的返回结果（含未提交改动保护拦截信息）。 */
export interface GitWorktreeRemoveResult {
  readonly removed: boolean
  readonly requiresForce?: boolean | undefined
  readonly dirtyCount?: number | undefined
  readonly message?: string | undefined
  readonly managedProjectUpdated: boolean
}

/** 清理失效 Worktree 元数据的返回结果。 */
export interface GitWorktreePruneResult {
  readonly prunedCount: number
  readonly output: string
}

/** 将外部已存在的 Worktree 挂入当前受管项目的请求参数。 */
export interface GitWorktreeAttachRequest {
  readonly projectId: string
  readonly managedProjectId?: string | undefined
  readonly worktreePath: string
}

/** 在系统文件管理器中定位 Worktree 目录的请求参数。 */
export interface GitWorktreeRevealRequest {
  readonly projectId: string
  readonly worktreePath: string
}

/** 从 `git worktree list --porcelain` 解析出的单条原始记录。 */
export interface ParsedGitWorktreePorcelainEntry {
  readonly path: string
  readonly head: string
  readonly branch: string | null
  readonly bare: boolean
  readonly locked: boolean
  readonly lockReason?: string | undefined
  readonly prunable: boolean
  readonly pruneReason?: string | undefined
}

const RESERVED_WINDOWS_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
])

const MAX_BRANCH_LENGTH = 200
const MAX_PATH_LENGTH = 2_048

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalString(
  value: unknown,
  maxLength: number,
  fieldName: string,
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new Error(`${fieldName}格式无效`)
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > maxLength || trimmed.includes('\0')) {
    throw new Error(`${fieldName}包含非法字符或超出长度上限`)
  }
  return trimmed
}

/** 将项目名或分支名转为跨平台安全的单段目录名（兼容 Windows 保留名与斜杠分支）。 */
export function slugifyWorktreeSegment(raw: string, fallback = 'worktree'): string {
  const normalized = raw
    .trim()
    .replace(/^refs\/heads\//u, '')
    .replaceAll(/[\\/]+/gu, '-')
    .replaceAll(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/gu, '-')
    .replaceAll(/-+/gu, '-')
    .replace(/^[.-]+|[.-]+$/gu, '')
    .slice(0, 80)
  if (normalized === '' || normalized === '.' || normalized === '..') return fallback
  if (RESERVED_WINDOWS_NAMES.has(normalized.toLowerCase())) return `${normalized}-wt`
  return normalized
}

function hasInvalidGitRefChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return /[ ~^:?*[\]\\]/u.test(value)
}

/** 严格校验 Git 分支名或引用名，防止参数注入与非法 ref 语法。 */
export function validateGitBranchName(raw: string, fieldLabel = '分支名称'): string {
  const value = raw.trim()
  if (value === '') throw new Error(`${fieldLabel}不能为空`)
  if (value.length > MAX_BRANCH_LENGTH) throw new Error(`${fieldLabel}过长`)
  if (
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('@{') ||
    value.includes('//') ||
    hasInvalidGitRefChar(value)
  ) {
    throw new Error(`${fieldLabel}不符合 Git 分支命名规范`)
  }
  if (
    value
      .split('/')
      .some(part => part === '' || part === '.' || part === '..' || part.startsWith('.'))
  ) {
    throw new Error(`${fieldLabel}不能包含非法路径段`)
  }
  return value
}

/** 解析 `git worktree list --porcelain` 标准输出为结构化 Worktree 列表。 */
export function parseGitWorktreePorcelain(stdout: string): ParsedGitWorktreePorcelainEntry[] {
  const blocks = stdout
    .replaceAll('\r\n', '\n')
    .split(/\n{2,}/u)
    .map(block => block.trim())
    .filter(Boolean)
  const entries: ParsedGitWorktreePorcelainEntry[] = []
  for (const block of blocks) {
    let path = ''
    let head = ''
    let branch: string | null = null
    let bare = false
    let locked = false
    let lockReason: string | undefined
    let prunable = false
    let pruneReason: string | undefined
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim()
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim()
      else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim()
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      } else if (line === 'bare') bare = true
      else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true
        lockReason = line.slice('locked'.length).trim() || undefined
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        prunable = true
        pruneReason = line.slice('prunable'.length).trim() || undefined
      }
    }
    if (path !== '') {
      entries.push({ path, head, branch, bare, locked, lockReason, prunable, pruneReason })
    }
  }
  return entries
}

/** 校验创建 Worktree 请求体。 */
export function parseWorktreeCreateRequest(value: unknown): GitWorktreeCreateRequest {
  if (!isRecord(value)) throw new Error('Worktree 创建参数无效')
  const projectId = readOptionalString(value.projectId, 256, '项目标识')
  if (projectId === undefined) throw new Error('缺少目标项目标识')
  const mode = value.mode
  if (mode !== 'new-branch' && mode !== 'existing-branch' && mode !== 'pr-ref') {
    throw new Error('不支持的 Worktree 创建模式')
  }
  const managedProjectId = readOptionalString(value.managedProjectId, 256, '受管项目标识')
  const customPath = readOptionalString(value.customPath, MAX_PATH_LENGTH, 'Worktree 路径')
  const baseRef = readOptionalString(value.baseRef, MAX_BRANCH_LENGTH, '基准引用')
  if (baseRef !== undefined) validateGitBranchName(baseRef, '基准分支')
  const remote = readOptionalString(value.remote, 128, '远端名称')
  if (remote !== undefined) validateGitBranchName(remote, '远端名称')
  let prNumber: number | undefined
  if (mode === 'pr-ref') {
    if (
      typeof value.prNumber !== 'number' ||
      !Number.isInteger(value.prNumber) ||
      value.prNumber <= 0
    ) {
      throw new Error('PR 编号必须是正整数')
    }
    prNumber = value.prNumber
  }
  let rawBranch = ''
  if (typeof value.branch === 'string' && value.branch.trim() !== '') {
    rawBranch = value.branch
  } else if (prNumber !== undefined) {
    rawBranch = `pr-${String(prNumber)}`
  }
  const branch = validateGitBranchName(rawBranch)
  return { projectId, managedProjectId, mode, branch, baseRef, customPath, prNumber, remote }
}

/** 校验移除 Worktree 请求体。 */
export function parseWorktreeRemoveRequest(value: unknown): GitWorktreeRemoveRequest {
  if (!isRecord(value)) throw new Error('Worktree 移除参数无效')
  const projectId = readOptionalString(value.projectId, 256, '项目标识')
  const worktreePath = readOptionalString(value.worktreePath, MAX_PATH_LENGTH, 'Worktree 路径')
  if (projectId === undefined || worktreePath === undefined) {
    throw new Error('缺少项目标识或 Worktree 路径')
  }
  const managedProjectId = readOptionalString(value.managedProjectId, 256, '受管项目标识')
  if (value.force !== undefined && typeof value.force !== 'boolean') {
    throw new Error('强制移除参数无效')
  }
  return { projectId, managedProjectId, worktreePath, force: value.force === true }
}

/** 校验挂接已有 Worktree 到项目的请求体。 */
export function parseWorktreeAttachRequest(value: unknown): GitWorktreeAttachRequest {
  if (!isRecord(value)) throw new Error('Worktree 挂接参数无效')
  const projectId = readOptionalString(value.projectId, 256, '项目标识')
  const worktreePath = readOptionalString(value.worktreePath, MAX_PATH_LENGTH, 'Worktree 路径')
  if (projectId === undefined || worktreePath === undefined) {
    throw new Error('缺少项目标识或 Worktree 路径')
  }
  const managedProjectId = readOptionalString(value.managedProjectId, 256, '受管项目标识')
  return { projectId, managedProjectId, worktreePath }
}

/** 校验预览默认 Worktree 路径的请求体。 */
export function parseWorktreeSuggestPathRequest(value: unknown): GitWorktreeSuggestPathRequest {
  if (!isRecord(value)) throw new Error('路径预览参数无效')
  const projectId = readOptionalString(value.projectId, 256, '项目标识')
  if (projectId === undefined) throw new Error('缺少目标项目标识')
  const managedProjectId = readOptionalString(value.managedProjectId, 256, '受管项目标识')
  const branch = typeof value.branch === 'string' ? value.branch.trim() : ''
  return { projectId, managedProjectId, branch }
}
