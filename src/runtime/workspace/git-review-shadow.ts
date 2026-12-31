/**
 * Git 审阅影子对象库与差异解析辅助模块：运行在后台 Runtime 进程，供 `GitReviewService` 复用。
 * 负责以隔离环境执行只读或影子库 Git 命令、有界并发采集轮次快照路径、增量同步私有影子索引
 * 以及原子读写会话轮次元数据；所有临时 pathspec 与写入中转文件均在 `finally` 中清理。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { GitReviewDiff, GitReviewFile } from '../../shared/git-review.ts'
import { isRecord } from '../../shared/validation.ts'
import { renameWithRetry } from '../filesystem/file-operations.ts'

const execFileAsync = promisify(execFile)
const LSTAT_BATCH_SIZE = 32
const MAX_SNAPSHOT_FILE_BYTES = 32 * 1024 * 1024
const MAX_SNAPSHOT_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_REVIEW_DIFF_LINES = 6_000
const GIT_REVIEW_TIMEOUT_MS = 20_000
const MAX_REVIEW_STDOUT_BYTES = 8 * 1024 * 1024
const STRIPPED_GIT_ENV_KEYS = [
  'GIT_INDEX_FILE',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
] as const

/** 持久化在 MyDSH 私有缓存中的会话单轮前后树快照。 */
export interface TurnSnapshotRecord {
  turn: number
  before: string
  after: string
  message?: string
}

/** 审阅专用的隔离 Git 命令参数。 */
export interface ReviewGitCommandOptions {
  readonly cwd: string
  readonly args: readonly string[]
  readonly signal: AbortSignal
  readonly gitDir?: string | undefined
}

/** 影子索引同步参数。 */
export interface ShadowIndexSyncOptions {
  readonly cwd: string
  readonly objectsDir: string
  readonly cacheDir: string
  readonly paths: readonly string[]
  readonly signal: AbortSignal
}

/**
 * 在剥离外部 Git 环境变量覆盖的隔离上下文中执行单条 Git 命令。
 * @throws 命令退出非零、超时或信号被中止时抛出子进程错误。
 */
export async function runReviewGit(options: ReviewGitCommandOptions): Promise<string> {
  const { cwd, args, signal, gitDir } = options
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  }
  for (const key of STRIPPED_GIT_ENV_KEYS) delete env[key]
  const prefixArgs = gitDir === undefined ? [] : [`--git-dir=${gitDir}`, `--work-tree=${cwd}`]
  const executable = process.env.MYDSH_GIT_EXECUTABLE ?? 'git'
  const result = await execFileAsync(executable, [...prefixArgs, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: GIT_REVIEW_TIMEOUT_MS,
    maxBuffer: MAX_REVIEW_STDOUT_BYTES,
    signal,
    env,
  })
  return result.stdout.trimEnd()
}

/**
 * 对 `git ls-files` 返回的相对路径执行越界校验、子模块拦截与容量限制检查。
 * @throws 发现越界路径、子模块目录或单文件/总量超限时抛出中文业务错误。
 */
export async function collectSnapshotFilePaths(
  cwd: string,
  rawFiles: readonly string[],
): Promise<string[]> {
  const uniquePaths = [...new Set(rawFiles)]
  for (const filePath of uniquePaths) {
    if (isAbsolute(filePath) || filePath.split(/[\\/]/u).includes('..')) {
      throw new Error('Git 返回了项目之外的路径')
    }
  }

  const validPaths: string[] = []
  let totalBytes = 0
  for (let offset = 0; offset < uniquePaths.length; offset += LSTAT_BATCH_SIZE) {
    const batch = uniquePaths.slice(offset, offset + LSTAT_BATCH_SIZE)
    // 分批并发 stat，避免超大规模仓库串行阻塞或同时耗尽句柄。
    // oxlint-disable-next-line no-await-in-loop
    const stats = await Promise.all(
      batch.map(filePath =>
        lstat(join(cwd, filePath)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null
          throw error
        }),
      ),
    )
    for (let index = 0; index < batch.length; index += 1) {
      const info = stats[index]
      if (info === null || info === undefined) continue
      if (info.isDirectory()) {
        throw new Error('项目含 Git 子模块，暂不生成可能遗漏子模块变更的轮次快照')
      }
      totalBytes += info.size
      if (info.size > MAX_SNAPSHOT_FILE_BYTES || totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
        throw new Error('项目文件超过快照容量上限，未生成本轮快照')
      }
      validPaths.push(batch[index]!)
    }
  }
  return validPaths
}

async function pruneDeletedShadowPaths(options: {
  cwd: string
  objectsDir: string
  removedListFile: string
  activePathSet: ReadonlySet<string>
  signal: AbortSignal
}): Promise<void> {
  const { cwd, objectsDir, removedListFile, activePathSet, signal } = options
  try {
    const existing = (
      await runReviewGit({ cwd, args: ['ls-files', '-z'], gitDir: objectsDir, signal })
    )
      .split('\0')
      .filter(Boolean)
    const deleted = existing.filter(entry => !activePathSet.has(entry))
    if (deleted.length === 0) return
    await writeFile(removedListFile, `${deleted.join('\0')}\0`)
    await runReviewGit({
      cwd,
      gitDir: objectsDir,
      signal,
      args: [
        '--literal-pathspecs',
        'rm',
        '--cached',
        '--ignore-unmatch',
        '--quiet',
        `--pathspec-from-file=${removedListFile}`,
        '--pathspec-file-nul',
      ],
    })
  } catch {
    await runReviewGit({ cwd, args: ['read-tree', '--empty'], gitDir: objectsDir, signal })
  }
}

/**
 * 将当前工作区文件集合增量同步到私有影子索引中，复用既有 stat 缓存以减少重复哈希开销。
 */
export async function syncShadowRepositoryIndex(options: ShadowIndexSyncOptions): Promise<void> {
  const { cwd, objectsDir, cacheDir, paths, signal } = options
  if (paths.length === 0) {
    await runReviewGit({ cwd, args: ['read-tree', '--empty'], gitDir: objectsDir, signal })
    return
  }

  const pathListFile = join(cacheDir, `paths-${randomUUID()}`)
  const removedListFile = join(cacheDir, `removed-${randomUUID()}`)
  try {
    if (existsSync(join(objectsDir, 'index'))) {
      await pruneDeletedShadowPaths({
        cwd,
        objectsDir,
        removedListFile,
        activePathSet: new Set(paths),
        signal,
      })
    }
    await writeFile(pathListFile, `${paths.join('\0')}\0`)
    await runReviewGit({
      cwd,
      gitDir: objectsDir,
      signal,
      args: [
        '--literal-pathspecs',
        '-c',
        'core.autocrlf=false',
        'add',
        '-f',
        `--pathspec-from-file=${pathListFile}`,
        '--pathspec-file-nul',
      ],
    })
  } finally {
    await rm(pathListFile, { force: true })
    await rm(removedListFile, { force: true })
  }
}

/** 原子持久化单轮快照描述文件，异常时自动清理中转临时文件。 */
export async function writeTurnSnapshotAtomic(
  destination: string,
  record: TurnSnapshotRecord,
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true })
  const tempFile = `${destination}.${randomUUID()}.tmp`
  try {
    await writeFile(tempFile, `${JSON.stringify(record)}\n`)
    await renameWithRetry(tempFile, destination)
  } finally {
    await rm(tempFile, { force: true })
  }
}

/** 读取并校验持久化的会话轮次快照元数据；文件不存在或损坏时返回 `null`。 */
export async function readTurnSnapshotFile(filePath: string): Promise<TurnSnapshotRecord | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'))
    if (!isRecord(parsed)) return null
    if (
      !Number.isSafeInteger(parsed.turn) ||
      typeof parsed.before !== 'string' ||
      typeof parsed.after !== 'string'
    ) {
      return null
    }
    const message = typeof parsed.message === 'string' ? parsed.message : undefined
    return {
      turn: parsed.turn as number,
      before: parsed.before,
      after: parsed.after,
      ...(message === undefined ? {} : { message }),
    }
  } catch {
    return null
  }
}

/** 解析 `git diff --numstat -z` 与 `--name-status -z` 输出并合并为审阅文件清单。 */
export function parseReviewFiles(countsOutput: string, namesOutput: string): GitReviewFile[] {
  const statusByPath = new Map<string, string>()
  const nameTokens = namesOutput.split('\0')
  for (let index = 0; index + 1 < nameTokens.length; index += 2) {
    const status = nameTokens[index]
    const filePath = nameTokens[index + 1]
    if (status !== undefined && filePath !== undefined) statusByPath.set(filePath, status)
  }

  return countsOutput
    .split('\0')
    .filter(Boolean)
    .map(record => {
      const [added = '0', removed = '0', ...rest] = record.split('\t')
      const relativePath = rest.join('\t')
      return {
        relativePath,
        status: statusByPath.get(relativePath) ?? 'M',
        additions: Number(added) || 0,
        deletions: Number(removed) || 0,
        binary: added === '-' || removed === '-',
      }
    })
}

/** 将原始 `git diff` 文本裁剪为有界审阅差异响应。 */
export function buildReviewDiffResponse(options: {
  relativePath: string
  reviewTitle: string
  sources: string[]
  rawPatch: string
}): GitReviewDiff {
  const { relativePath, reviewTitle, sources, rawPatch } = options
  const lines = rawPatch.split('\n')
  return {
    kind: 'git-review-diff',
    mode: 'review',
    relativePath,
    reviewTitle,
    sources,
    patch: lines.slice(0, MAX_REVIEW_DIFF_LINES).join('\n'),
    truncated: lines.length > MAX_REVIEW_DIFF_LINES,
    presentation: rawPatch.includes('Binary files ') ? 'binary' : 'text',
  }
}
