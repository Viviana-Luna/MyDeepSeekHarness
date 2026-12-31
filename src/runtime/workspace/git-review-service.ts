/**
 * Git 分支与轮次审阅服务：运行在后台 Runtime 进程。
 * 将 Agent 每轮前后的工作区状态快照到 MyDSH 私有影子对象库，不触碰用户仓库的真实索引、
 * 分支或提交历史；持有按目录串行化的任务队列与 `AbortController`，退出时经 `dispose()` 中止在途命令。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type {
  GitBranches,
  GitReview,
  GitReviewDiff,
  GitReviewRequest,
} from '../../shared/git-review.ts'
import {
  buildReviewDiffResponse,
  collectSnapshotFilePaths,
  parseReviewFiles,
  readTurnSnapshotFile,
  runReviewGit,
  syncShadowRepositoryIndex,
  writeTurnSnapshotAtomic,
  type TurnSnapshotRecord,
} from './git-review-shadow.ts'

const TREE_HASH_PATTERN = /^[0-9a-f]{40,64}$/u
const MAX_CACHED_TURNS = 64
const MAX_SNAPSHOT_FILE_COUNT = 20_000
const MAX_REF_LENGTH = 512
const MAX_RELATIVE_PATH_LENGTH = 4_096
const PREFERRED_BASE_REFS = ['origin/main', 'origin/master', 'main', 'master'] as const

interface ReviewBoundary {
  readonly before: string
  readonly after: string
  readonly gitDir?: string
  readonly title: string
  readonly sources: string[]
  readonly unavailableMessage?: string
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function normalizeDirectoryKey(cwd: string): string {
  const absolute = resolve(cwd)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function isSafeReviewRelativePath(value: string): boolean {
  return (
    value !== '' &&
    value.length <= MAX_RELATIVE_PATH_LENGTH &&
    !isAbsolute(value) &&
    !value.split(/[\\/]/u).includes('..') &&
    !value.includes('\0')
  )
}

/**
 * 负责维护会话轮次前后影子快照，以及按分支共同祖先或会话轮次生成只读审阅列表与单文件 Diff。
 * 调用方应在工作区清理或 Runtime 停止时调用 `dispose()` 以中止所有在途 Git 子进程。
 */
export class GitReviewService {
  private readonly queuesByCwd = new Map<string, Promise<unknown>>()
  private readonly activeTurns = new Map<string, TurnSnapshotRecord>()
  private readonly abortController = new AbortController()
  private stopped = false

  constructor(private readonly cacheRoot: string) {}

  private cacheDirectoryFor(cwd: string): string {
    return join(this.cacheRoot, sha256Hex(normalizeDirectoryKey(cwd)))
  }

  private turnKeyFor(cwd: string, sessionId: string): string {
    return `${normalizeDirectoryKey(cwd)}:${sessionId}`
  }

  private async execGit(cwd: string, args: readonly string[], gitDir?: string): Promise<string> {
    if (this.stopped) throw new Error('Git 审阅服务已停止')
    return runReviewGit({ cwd, args, gitDir, signal: this.abortController.signal })
  }

  private enqueueByCwd<T>(cwd: string, task: () => Promise<T>): Promise<T> {
    const key = normalizeDirectoryKey(cwd)
    const prior = this.queuesByCwd.get(key) ?? Promise.resolve()
    const next = prior.catch(() => undefined).then(task)
    this.queuesByCwd.set(key, next)
    void next
      .finally(() => {
        if (this.queuesByCwd.get(key) === next) this.queuesByCwd.delete(key)
      })
      .catch(() => undefined)
    return next
  }

  private async captureTreeSnapshot(cwd: string, refName: string): Promise<string> {
    await this.execGit(cwd, ['rev-parse', '--show-toplevel'])
    const listedFiles = (
      await this.execGit(cwd, [
        'ls-files',
        '-z',
        '--cached',
        '--others',
        '--exclude-standard',
        '--',
        '.',
      ])
    )
      .split('\0')
      .filter(Boolean)
    if (listedFiles.length > MAX_SNAPSHOT_FILE_COUNT) {
      throw new Error('项目超过 20,000 个文件，未生成本轮快照')
    }
    const paths = await collectSnapshotFilePaths(cwd, listedFiles)
    const cacheDir = this.cacheDirectoryFor(cwd)
    const objectsDir = join(cacheDir, 'objects.git')
    await mkdir(cacheDir, { recursive: true })
    if (!existsSync(join(objectsDir, 'HEAD'))) {
      await this.execGit(cwd, ['init', '--bare', '--quiet', objectsDir])
    }
    await syncShadowRepositoryIndex({
      cwd,
      objectsDir,
      cacheDir,
      paths,
      signal: this.abortController.signal,
    })
    const treeHash = await this.execGit(cwd, ['write-tree'], objectsDir)
    if (!TREE_HASH_PATTERN.test(treeHash)) throw new Error('快照树标识无效')
    await this.execGit(cwd, ['update-ref', refName, treeHash], objectsDir)
    return treeHash
  }

  /**
   * 在 Agent 轮次开始前记录当前工作区影子快照；同一轮次重复调用会自动幂等跳过。
   * 快照失败仅记录到当前轮次状态中，不会抛错阻断会话执行。
   */
  async begin(cwd: string, sessionId: string, turn: number): Promise<void> {
    const key = this.turnKeyFor(cwd, sessionId)
    if (this.activeTurns.get(key)?.turn === turn) return
    if (this.activeTurns.size >= MAX_CACHED_TURNS && !this.activeTurns.has(key)) {
      const oldestKey = this.activeTurns.keys().next().value
      if (oldestKey !== undefined) this.activeTurns.delete(oldestKey)
    }
    const record: TurnSnapshotRecord = { turn, before: '', after: '' }
    this.activeTurns.set(key, record)
    await this.enqueueByCwd(cwd, async () => {
      try {
        record.before = await this.captureTreeSnapshot(
          cwd,
          `refs/mydsh/${sha256Hex(sessionId)}/before`,
        )
      } catch (error) {
        record.message =
          error instanceof Error ? `无法记录本轮文件快照：${error.message}` : '无法记录本轮文件快照'
      }
    })
  }

  /**
   * 在 Agent 轮次结束后补齐轮次终态快照并原子落盘，重启应用后仍可查看上轮改动。
   * 写入异常被吞掉，保证不会阻断轮次收尾或下一轮启动。
   */
  async end(cwd: string, sessionId: string, turn: number): Promise<void> {
    const record = this.activeTurns.get(this.turnKeyFor(cwd, sessionId))
    if (record === undefined || record.turn !== turn) return
    await this.enqueueByCwd(cwd, async () => {
      try {
        if (record.before !== '') {
          record.after = await this.captureTreeSnapshot(
            cwd,
            `refs/mydsh/${sha256Hex(sessionId)}/after`,
          )
        }
      } catch (error) {
        record.message =
          error instanceof Error ? `无法完成本轮文件快照：${error.message}` : '无法完成本轮文件快照'
      }
      if (this.stopped) return
      const destination = join(this.cacheDirectoryFor(cwd), `${sha256Hex(sessionId)}.json`)
      await writeTurnSnapshotAtomic(destination, record)
    }).catch(() => undefined)
  }

  /** 读取仓库本地与远端分支列表、当前分支以及推荐的默认基准分支。 */
  async branches(cwd: string): Promise<GitBranches> {
    const rawRefs = await this.execGit(cwd, [
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads',
      'refs/remotes',
    ])
    const branches = rawRefs.split(/\r?\n/u).filter(ref => ref !== '' && !ref.endsWith('/HEAD'))
    const current = await this.execGit(cwd, ['branch', '--show-current'])
    const preferred = PREFERRED_BASE_REFS.find(ref => branches.includes(ref) && ref !== current)
    const fallback = branches.find(ref => ref !== current) ?? current
    return {
      kind: 'git-branches',
      branches,
      current,
      defaultBase: preferred ?? fallback,
    }
  }

  private async resolveBranchBoundary(cwd: string, baseRef: unknown): Promise<ReviewBoundary> {
    if (typeof baseRef !== 'string' || baseRef.length > MAX_REF_LENGTH || baseRef.startsWith('-')) {
      throw new Error('请选择有效的比较分支')
    }
    const { branches } = await this.branches(cwd)
    if (!branches.includes(baseRef)) throw new Error('比较分支已不存在，请刷新后重试')
    const baseCommit = await this.execGit(cwd, ['rev-parse', '--verify', `${baseRef}^{commit}`])
    const headCommit = await this.execGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])
    const mergeBase = await this.execGit(cwd, ['merge-base', baseCommit, headCommit])
    return {
      before: mergeBase,
      after: headCommit,
      title: `分支对比 · ${baseRef}`,
      sources: [`${baseRef} 的共同祖先`, '当前分支 HEAD'],
    }
  }

  private async resolveTurnBoundary(cwd: string, sessionId: unknown): Promise<ReviewBoundary> {
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_REF_LENGTH) {
      throw new Error('会话审阅参数无效')
    }
    const cacheDir = this.cacheDirectoryFor(cwd)
    const snapshot = await readTurnSnapshotFile(join(cacheDir, `${sha256Hex(sessionId)}.json`))
    const title = snapshot === null ? '上轮改动' : `上轮改动 · 第 ${String(snapshot.turn)} 轮`
    if (
      snapshot === null ||
      !TREE_HASH_PATTERN.test(snapshot.before) ||
      !TREE_HASH_PATTERN.test(snapshot.after)
    ) {
      return {
        before: '',
        after: '',
        title,
        sources: [],
        unavailableMessage:
          snapshot?.message ?? '该会话尚无完整文件快照。下一轮结束后可查看期间发生的工作区改动。',
      }
    }
    return {
      before: snapshot.before,
      after: snapshot.after,
      title,
      sources: ['本轮开始前', '本轮结束后'],
      gitDir: join(cacheDir, 'objects.git'),
    }
  }

  private resolveBoundary(cwd: string, request: GitReviewRequest): Promise<ReviewBoundary> {
    if (request.comparison === 'branch') return this.resolveBranchBoundary(cwd, request.baseRef)
    if (request.comparison === 'turn') return this.resolveTurnBoundary(cwd, request.sessionId)
    throw new Error('会话审阅参数无效')
  }

  private async loadSingleFileDiff(
    cwd: string,
    boundary: ReviewBoundary,
    relativePath: string,
  ): Promise<GitReviewDiff> {
    const rawPatch = await this.execGit(
      cwd,
      [
        '--literal-pathspecs',
        'diff',
        '--relative',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--unified=8',
        boundary.before,
        boundary.after,
        '--',
        relativePath,
      ],
      boundary.gitDir,
    )
    return buildReviewDiffResponse({
      relativePath,
      reviewTitle: boundary.title,
      sources: boundary.sources,
      rawPatch,
    })
  }

  private async loadReviewFileList(
    cwd: string,
    boundary: ReviewBoundary,
    reviewId: string,
  ): Promise<GitReview> {
    const [countsOutput, namesOutput] = await Promise.all([
      this.execGit(
        cwd,
        [
          'diff',
          '--relative',
          '--no-ext-diff',
          '--no-textconv',
          '--numstat',
          '-z',
          '--no-renames',
          boundary.before,
          boundary.after,
          '--',
          '.',
        ],
        boundary.gitDir,
      ),
      this.execGit(
        cwd,
        [
          'diff',
          '--relative',
          '--name-status',
          '-z',
          '--no-renames',
          boundary.before,
          boundary.after,
          '--',
          '.',
        ],
        boundary.gitDir,
      ),
    ])
    return {
      kind: 'git-review',
      available: true,
      reviewId,
      title: boundary.title,
      sources: boundary.sources,
      files: parseReviewFiles(countsOutput, namesOutput),
    }
  }

  /**
   * 按分支对比或轮次快照返回变更文件清单；当请求携带 `relativePath` 时返回单个文件的审阅 Diff。
   * @throws 参数非法、分支不存在、`reviewId` 过期或服务已停止时抛出错误。
   */
  async review(cwd: string, request: GitReviewRequest): Promise<GitReview | GitReviewDiff> {
    const boundary = await this.resolveBoundary(cwd, request)
    if (boundary.unavailableMessage !== undefined) {
      return {
        kind: 'git-review',
        available: false,
        reviewId: '',
        title: boundary.title,
        sources: boundary.sources,
        files: [],
        message: boundary.unavailableMessage,
      }
    }

    const reviewId = `${boundary.before}:${boundary.after}`
    if (request.relativePath !== undefined) {
      if (request.reviewId !== reviewId) throw new Error('比较范围已更新，请刷新文件列表后重试')
      if (!isSafeReviewRelativePath(request.relativePath)) throw new Error('比较文件路径无效')
      return this.loadSingleFileDiff(cwd, boundary, request.relativePath)
    }
    return this.loadReviewFileList(cwd, boundary, reviewId)
  }

  /** 停止审阅服务、中止所有在途 Git 子进程并释放内存中的轮次状态。 */
  dispose(): void {
    this.stopped = true
    this.abortController.abort()
    this.activeTurns.clear()
  }
}
