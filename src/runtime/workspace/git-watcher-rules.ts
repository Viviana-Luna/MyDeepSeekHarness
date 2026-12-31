/**
 * 项目监听器路径规则与底层探针模块：运行在后台 Runtime 进程，供 `GitWatcherService` 复用。
 * 提供 Git 元数据分类、工作区噪音路径过滤、相对路径归一化、跨平台路径比较、
 * Git 目录定位与安全 `fs.watch` 封装；不持有长生命周期状态，探针进程随 `AbortSignal` 中止。
 */
import { execFile } from 'node:child_process'
import { realpath as fsRealpath, watch, type FSWatcher } from 'node:fs'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type {
  DesktopProjectGitChangeReason,
  DesktopProjectGitChangeScope,
} from '../../shared/project-events.ts'

const execFileAsync = promisify(execFile)
const realpathNative = promisify(fsRealpath.native)

const MAX_WATCHED_PATH_LENGTH = 4_096
const GIT_PROBE_TIMEOUT_MS = 5_000

const IGNORED_TREE_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.pnpm-store',
  '.next',
  '.nuxt',
  '.umi',
  '.umi-production',
  '.turbo',
  '.vite',
  '.parcel-cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.gradle',
  '.idea',
  'DerivedData',
  '.swiftpm',
  '__MACOSX',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.tmp',
  '.cache',
])

const REFS_METADATA_ENTRIES = new Set([
  'HEAD',
  'packed-refs',
  'FETCH_HEAD',
  'ORIG_HEAD',
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'refs',
])

/** 单个仓库解析后的 Git 私有目录与共享目录（兼容普通仓库与 worktree）。 */
export interface ResolvedGitDirectories {
  readonly gitDir: string
  readonly commonDir: string
}

/** 打开安全目录监听器的参数。 */
export interface SafeWatcherOptions {
  readonly target: string
  readonly recursive?: boolean
  readonly onEvent: (filename: string | null) => void
  readonly onError?: () => void
}

/** 跨平台路径等价比较（Windows 大小写不敏感，POSIX 区分大小写）。 */
export function samePlatformPath(first: string, second: string): boolean {
  return process.platform === 'win32'
    ? first.toLowerCase() === second.toLowerCase()
    : first === second
}

/** 使用系统原生 realpath 解析规范路径（兼容 Windows 盘符与目录真实大小写）。 */
export function resolveNativeRealpath(targetPath: string): Promise<string> {
  return realpathNative(targetPath)
}

/** 合并两次 Git 变更范围：一旦包含 `refs` 级别即升级为 `refs`，避免遗漏提交图刷新。 */
export function mergeGitChangeScope(
  current: DesktopProjectGitChangeScope | null,
  incoming: DesktopProjectGitChangeScope,
): DesktopProjectGitChangeScope {
  return current === 'refs' || incoming === 'refs' ? 'refs' : 'working'
}

/** 按优先级（`agent-turn` > `watcher` > `editor-save`）合并文件变更来源。 */
export function mergeFilesChangeReason(
  current: DesktopProjectGitChangeReason | null,
  incoming: DesktopProjectGitChangeReason,
): DesktopProjectGitChangeReason {
  if (current === null) return incoming
  if (current === 'agent-turn' || incoming === 'agent-turn') return 'agent-turn'
  if (current === 'watcher' || incoming === 'watcher') return 'watcher'
  return 'editor-save'
}

/** 规范化 `FSWatcher` 上报的相对路径；无法安全约束在项目目录内时返回 `null`。 */
export function normalizeWatchedRelativePath(filename: string | null): string | null {
  if (filename === null || filename === '') return null
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
  if (
    normalized === '' ||
    normalized.length > MAX_WATCHED_PATH_LENGTH ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.split('/').includes('..')
  ) {
    return null
  }
  return normalized
}

/** 分类 `.git` 根目录下单层元数据路径；忽略 `*.lock`、`objects` 与 `logs`。 */
export function classifyGitMetadataPath(
  filename: string | null,
): DesktopProjectGitChangeScope | null {
  if (filename === null || filename === '') return 'refs'
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//u, '')
  const topSegment = normalized.split('/')[0] ?? ''
  if (
    topSegment === '' ||
    normalized.endsWith('.lock') ||
    topSegment === 'objects' ||
    topSegment === 'logs'
  ) {
    return null
  }
  if (topSegment === 'index') return 'working'
  return REFS_METADATA_ENTRIES.has(topSegment) ? 'refs' : null
}

/** 判断工作区相对路径是否属于依赖目录、构建产物或临时交换文件，避免触发刷新风暴。 */
export function shouldIgnoreWorkingTreePath(filename: string | null): boolean {
  if (filename === null || filename === '') return false
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//u, '')
  if (normalized === '') return false
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some(segment => IGNORED_TREE_SEGMENTS.has(segment))) return true
  const baseName = segments.at(-1) ?? ''
  if (baseName === '.DS_Store' || baseName === 'Thumbs.db') return true
  if (baseName.endsWith('.swp') || baseName.endsWith('.swo') || baseName.endsWith('~')) return true
  // 忽略 MyDSH 原子保存产生的临时文件，但保留 package-lock.json / pnpm-lock.yaml 等真实锁文件。
  return /\.mydsh-[0-9a-f-]+\.tmp$/iu.test(baseName)
}

/** 判断工作区变更是否命中 `.git` 根目录标记（用于普通目录初始化为 Git 仓库后的热升级）。 */
export function isGitDirectoryMarkerPath(filename: string | null): boolean {
  if (filename === null || filename === '') return false
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//u, '')
  return normalized === '.git' || normalized.startsWith('.git/')
}

/** 检查目标路径当前是否存在于磁盘。 */
export function doesPathExist(targetPath: string): Promise<boolean> {
  return stat(targetPath).then(
    () => true,
    () => false,
  )
}

/** 探测目录所属 Git 仓库的 `gitDir` 与 `commonDir`；非 Git 目录或中止时返回 `null`。 */
export async function probeGitDirectories(
  cwd: string,
  signal: AbortSignal,
): Promise<ResolvedGitDirectories | null> {
  try {
    const executable = process.env.MYDSH_GIT_EXECUTABLE ?? 'git'
    const result = await execFileAsync(executable, ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      timeout: GIT_PROBE_TIMEOUT_MS,
      signal,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    })
    const lines = result.stdout
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
    const rawGitDir = lines[0]
    if (rawGitDir === undefined) return null
    const rawCommonDir = lines[1] ?? rawGitDir
    const resolvedGit = resolve(cwd, rawGitDir)
    const resolvedCommon = resolve(cwd, rawCommonDir)
    const gitDir = await realpathNative(resolvedGit).catch(() => resolvedGit)
    const commonDir = await realpathNative(resolvedCommon).catch(() => resolvedCommon)
    return { gitDir, commonDir }
  } catch {
    return null
  }
}

/** 安全创建 `FSWatcher`，捕获同步创建失败并在异步 `error` 事件时自动关闭句柄。 */
export function openSafeWatcher(options: SafeWatcherOptions): FSWatcher | null {
  try {
    const watchOptions = options.recursive === undefined ? {} : { recursive: options.recursive }
    const watcher = watch(options.target, watchOptions, (_eventType, rawName) => {
      options.onEvent(rawName === null || rawName === undefined ? null : String(rawName))
    })
    watcher.on('error', () => {
      watcher.close()
      options.onError?.()
    })
    return watcher
  } catch {
    return null
  }
}
