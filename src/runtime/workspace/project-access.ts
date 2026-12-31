/**
 * 项目访问边界注册表与输入校验模块：运行在后台 Runtime 进程。
 * 负责维护由已授权根目录与会话目录聚合而成的项目白名单，校验相对路径、符号链接边界、
 * 拖入文件引用及各类操作参数；不持有子进程或文件句柄，清理通过 `clear()` 完成。
 */
import { createHash } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { lstat, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  DESKTOP_FILE_REFERENCE_MAX_CANDIDATES,
  formatDesktopFileMention,
  type DesktopFileReferenceCandidate,
} from '../../shared/file-references.ts'
import { GIT_AI_OPERATIONS } from '../../shared/git-ai.ts'
import { isRecord, type UnknownRecord } from '../../shared/validation.ts'

// Windows 上普通 fs.realpath 不归一盘符与目录大小写，使用 native 变体与真实磁盘路径保持一致。
const realpathNative = promisify(fsRealpath.native)
const MAX_PROJECTS = 256
const MAX_RELATIVE_PATH_LENGTH = 4_096
const MAX_DROPPED_PATH_LENGTH = 32_768
const MAX_GIT_PATHS = 200
const MAX_COMMIT_MESSAGE_BYTES = 16 * 1024
const SHA256_REVISION_PATTERN = /^sha256:[a-f0-9]{64}$/u
const COMMIT_HASH_PATTERN = /^[a-f0-9]{40,64}$/u

/** 桌面端与后台 Runtime 共享的全部受限项目操作白名单。 */
export const PROJECT_OPERATIONS = [
  ...GIT_AI_OPERATIONS,
  'listDirectory',
  'readFile',
  'writeFile',
  'createFile',
  'createDirectory',
  'renamePath',
  'trashPath',
  'findSymbolDefinitions',
  'buildFileIndex',
  'queryFiles',
  'searchContent',
  'cancelContentSearch',
  'gitSummary',
  'gitDiff',
  'gitGraph',
  'gitCommit',
  'gitCommitFileDiff',
  'gitBranches',
  'gitReview',
  'gitStage',
  'gitUnstage',
  'gitCreateCommit',
  'revealInFinder',
] as const

/** 受支持的项目操作名称联合类型。 */
export type ProjectOperation = (typeof PROJECT_OPERATIONS)[number]

/** 面向桌面端展示的已授权项目元数据。 */
export interface DesktopProject {
  id: string
  name: string
  cwd: string
  displayPath: string
  sessionCount: number
  lastActivity: number
}

/** 后台内部持有的项目记录，附带经 `realpath.native` 归一的规范根目录。 */
export interface ProjectRecord extends DesktopProject {
  realCwd: string
}

/** 解析后的项目内安全路径，包含规范绝对路径与正斜杠相对路径。 */
export interface ResolvedProjectPath {
  readonly absolutePath: string
  readonly relativePath: string
}

interface SessionSummaryInput {
  cwd?: unknown
  updatedAt?: unknown
}

/** 按操作系统语义生成用于比较和哈希的路径键（Windows 大小写不敏感）。 */
export function normalizePathComparisonKey(targetPath: string): string {
  return process.platform === 'win32' ? targetPath.toLowerCase() : targetPath
}

function formatCompactHomePath(targetPath: string): string {
  const home = homedir()
  const pathKey = normalizePathComparisonKey(targetPath)
  const homeKey = normalizePathComparisonKey(home)
  if (pathKey === homeKey) return '~'
  if (pathKey.startsWith(`${homeKey}${sep}`)) return `~${targetPath.slice(home.length)}`
  return targetPath
}

function deriveProjectId(canonicalCwd: string): string {
  return createHash('sha256')
    .update(normalizePathComparisonKey(canonicalCwd))
    .digest('hex')
    .slice(0, 24)
}

/** 判断目标绝对路径是否严格位于授权根目录之内（含根目录本身）。 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(normalizePathComparisonKey(root), normalizePathComparisonKey(candidate))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** 计算字节序列的 `sha256:<hex>` 乐观并发版本号。 */
export function computeContentRevision(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

/** 校验 `sha256:<64 hex>` 格式的版本标识。 */
export function validateSha256Revision(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_REVISION_PATTERN.test(value)) {
    throw new Error(`${label}无效`)
  }
  return value
}

/** 校验项目操作名称是否存在于受限白名单中。 */
export function validateProjectOperation(value: unknown): ProjectOperation {
  if (typeof value !== 'string' || !PROJECT_OPERATIONS.includes(value as ProjectOperation)) {
    throw new Error('不支持的项目操作')
  }
  return value as ProjectOperation
}

/** 校验并归一化项目内相对路径，拒绝绝对路径、Windows 盘符路径、NUL 字符与 `..` 穿越。 */
export function validateProjectRelativePath(value: unknown, allowEmpty = false): string {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.length > MAX_RELATIVE_PATH_LENGTH
  ) {
    throw new Error('项目相对路径无效')
  }
  const normalized = value.replaceAll('\\', '/')
  if (normalized === '' && allowEmpty) return ''
  // 驱动器盘符（如 C:foo）、POSIX 根路径及 UNC 路径均不属于项目相对路径，在解析入口统一拒绝。
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.split('/').includes('..')
  ) {
    throw new Error('项目相对路径必须位于项目目录内')
  }
  return normalized.replace(/^\.\//u, '')
}

/** 解析项目内路径并核验符号链接解析后的真实位置未逃逸项目根目录。 */
export async function resolveBoundedProjectPath(
  project: ProjectRecord,
  relativePathInput: unknown,
  allowRoot = false,
): Promise<ResolvedProjectPath> {
  const relativePath = validateProjectRelativePath(relativePathInput, allowRoot)
  const candidate = resolve(project.realCwd, relativePath)
  if (!isPathWithinRoot(project.realCwd, candidate)) {
    throw new Error('项目路径越过了项目边界')
  }
  const canonical = await realpathNative(candidate).catch(() => candidate)
  if (!isPathWithinRoot(project.realCwd, canonical)) {
    throw new Error('项目路径的符号链接越过了项目边界')
  }
  return { absolutePath: canonical, relativePath }
}

/** 校验 Git 批量路径列表（1 至 200 个去重后的项目内相对路径）。 */
export function validateGitRelativePaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_GIT_PATHS) {
    throw new Error(`Git 文件列表必须包含 1 到 ${String(MAX_GIT_PATHS)} 个项目内路径`)
  }
  return [...new Set(value.map(entry => validateProjectRelativePath(entry)))]
}

/** 解析暂存/取消暂存请求中的全选标记或显式路径列表。 */
export function validateGitPathSelection(payload: UnknownRecord): {
  readonly all: boolean
  readonly paths: string[]
} {
  if (payload.all === true) return { all: true, paths: [] }
  if (payload.all !== undefined && payload.all !== false) throw new Error('Git 全部文件标记无效')
  return { all: false, paths: validateGitRelativePaths(payload.relativePaths) }
}

/** 校验 Git 提交消息为非空且不超过 16 KiB 的无 NUL 字符串。 */
export function validateGitCommitMessage(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('Git 提交消息无效')
  if (value.trim() === '') throw new Error('请输入 Git 提交消息')
  if (Buffer.byteLength(value, 'utf8') > MAX_COMMIT_MESSAGE_BYTES) {
    throw new Error('Git 提交消息超过 16 KiB 上限')
  }
  return value
}

/** 校验完整的 Git 提交 SHA-1 / SHA-256 哈希。 */
export function validateGitCommitHash(value: unknown): string {
  if (typeof value !== 'string' || !COMMIT_HASH_PATTERN.test(value)) {
    throw new Error('Git 提交标识无效')
  }
  return value
}

async function resolveCanonicalProjectRoot(rawPath: string): Promise<string | undefined> {
  if (!isAbsolute(rawPath) || rawPath.includes('\0')) return undefined
  try {
    const canonical = await realpathNative(rawPath)
    const info = await stat(canonical)
    // 禁止将文件系统根目录（如 `/` 或 `C:\`）纳入项目访问范围。
    if (!info.isDirectory() || canonical === dirname(canonical)) return undefined
    return canonical
  } catch {
    return undefined
  }
}

function extractSessionItems(value: unknown): SessionSummaryInput[] {
  if (!isRecord(value) || !Array.isArray(value.items)) return []
  return value.items.filter(isRecord)
}

async function verifySingleDroppedFile(
  project: ProjectRecord,
  rawAbsolutePath: unknown,
): Promise<DesktopFileReferenceCandidate> {
  if (
    typeof rawAbsolutePath !== 'string' ||
    rawAbsolutePath === '' ||
    rawAbsolutePath.length > MAX_DROPPED_PATH_LENGTH ||
    rawAbsolutePath.includes('\0') ||
    !isAbsolute(rawAbsolutePath)
  ) {
    throw new Error('拖入的文件缺少可验证的本机路径')
  }
  const meta = await lstat(rawAbsolutePath).catch(() => null)
  if (meta === null || !meta.isFile() || meta.isSymbolicLink()) {
    throw new Error('只能引用当前项目内的普通文件，暂不支持目录或符号链接')
  }
  const canonical = await realpathNative(rawAbsolutePath).catch(() => {
    throw new Error('拖入的文件已不可读取，请重新选择')
  })
  if (!isPathWithinRoot(project.realCwd, canonical)) {
    throw new Error('DSH 文件引用只支持当前项目内的文件；请先把文件放入项目目录')
  }
  const relativePath = relative(project.realCwd, canonical).split(sep).join('/')
  const candidate: DesktopFileReferenceCandidate = { path: relativePath, kind: 'file' }
  if (relativePath === '' || formatDesktopFileMention(candidate) === null) {
    throw new Error('拖入文件的名称无法用 DSH @file 语法表示')
  }
  return candidate
}

/**
 * 维护运行时已授权项目的权威目录映射。
 * renderer 只能通过这里登记的项目标识访问对应目录，不得自行提交任意本机路径。
 */
export class ProjectAccessRegistry {
  private readonly records = new Map<string, ProjectRecord>()

  /** 清空全部已登记的项目授权记录。 */
  clear(): void {
    this.records.clear()
  }

  /**
   * 结合主进程授权根目录与会话目录列表重建规范项目集合，按真实路径去重并统计活跃度。
   */
  async replaceFromSessionList(
    value: unknown,
    roots: readonly string[] = [],
  ): Promise<readonly DesktopProject[]> {
    const sessions = extractSessionItems(value)
    const uniqueRawPaths = [
      ...new Set([
        ...roots,
        ...sessions.flatMap(session => (typeof session.cwd === 'string' ? [session.cwd] : [])),
      ]),
    ]
    const resolvedEntries = await Promise.all(
      uniqueRawPaths.map(
        async rawPath => [rawPath, await resolveCanonicalProjectRoot(rawPath)] as const,
      ),
    )
    const canonicalByRaw = new Map(resolvedEntries)

    const statsByCwd = new Map<string, { sessionCount: number; lastActivity: number }>()
    for (const rootPath of roots) {
      const cwd = canonicalByRaw.get(rootPath)
      if (cwd !== undefined) statsByCwd.set(cwd, { sessionCount: 0, lastActivity: 0 })
    }
    for (const session of sessions) {
      const cwd = typeof session.cwd === 'string' ? canonicalByRaw.get(session.cwd) : undefined
      if (cwd === undefined) continue
      const current = statsByCwd.get(cwd) ?? { sessionCount: 0, lastActivity: 0 }
      current.sessionCount += 1
      const updatedAt = Number(session.updatedAt)
      if (Number.isFinite(updatedAt)) {
        current.lastActivity = Math.max(current.lastActivity, updatedAt)
      }
      statsByCwd.set(cwd, current)
    }

    this.records.clear()
    for (const [cwd, summary] of [...statsByCwd].slice(0, MAX_PROJECTS)) {
      const id = deriveProjectId(cwd)
      this.records.set(id, {
        id,
        name: basename(cwd),
        cwd,
        realCwd: cwd,
        displayPath: formatCompactHomePath(cwd),
        sessionCount: summary.sessionCount,
        lastActivity: summary.lastActivity,
      })
    }
    return this.list()
  }

  /** 用完整扫描成功的候选注册表原子替换当前集合，避免暴露中间态。 */
  replace(candidate: ProjectAccessRegistry): void {
    this.records.clear()
    for (const [id, record] of candidate.records) this.records.set(id, record)
  }

  /** 按最近活跃时间倒序与名称升序返回全部已授权项目。 */
  list(): readonly DesktopProject[] {
    return [...this.records.values()]
      .toSorted(
        (left, right) =>
          right.lastActivity - left.lastActivity || left.name.localeCompare(right.name),
      )
      .map(({ realCwd: _realCwd, ...project }) => project)
  }

  /**
   * 校验并返回指定 `projectId` 对应的内部项目记录。
   * @throws 标识非法或不在当前工作区授权范围内时抛出错误。
   */
  require(projectIdInput: unknown): ProjectRecord {
    if (typeof projectIdInput !== 'string' || projectIdInput === '') {
      throw new Error('项目标识无效')
    }
    const record = this.records.get(projectIdInput)
    if (record === undefined) throw new Error('项目不在当前 MyDSH 工作区范围内')
    return record
  }

  /** 返回指定已授权项目的规范根目录路径。 */
  resolveProjectDirectory(projectIdInput: unknown): string {
    return this.require(projectIdInput).realCwd
  }

  /**
   * 校验从系统拖入的本机文件绝对路径是否均为当前项目内的普通文件，并转换为 `@file` 引用候选。
   * @throws 数量超限、含目录/符号链接或越过项目目录边界时抛出错误。
   */
  async resolveDroppedFiles(
    projectIdInput: unknown,
    absolutePathsInput: unknown,
  ): Promise<readonly DesktopFileReferenceCandidate[]> {
    const project = this.require(projectIdInput)
    if (
      !Array.isArray(absolutePathsInput) ||
      absolutePathsInput.length === 0 ||
      absolutePathsInput.length > DESKTOP_FILE_REFERENCE_MAX_CANDIDATES
    ) {
      throw new Error(
        `一次最多只能引用 ${String(DESKTOP_FILE_REFERENCE_MAX_CANDIDATES)} 个项目文件`,
      )
    }
    return Promise.all(absolutePathsInput.map(rawPath => verifySingleDroppedFile(project, rawPath)))
  }
}
