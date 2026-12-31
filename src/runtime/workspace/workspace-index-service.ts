/**
 * 工作区文件索引与全文检索服务：运行在后台 Runtime 进程。
 * 为每个已授权项目维护基于固定 `ripgrep` 的文件路径缓存、最近访问权重、脏标记增量重建，
 * 以及单并发的项目内容检索；拥有运行中的 `ripgrep` 子进程句柄，在 `retain()`、`clear()` 或
 * `cancelContentSearch()` 时统一终止释放。
 */
import type { ChildProcess } from 'node:child_process'
import { basename, dirname } from 'node:path'
import {
  runContentSearchProcess,
  runFileIndexProcess,
  scoreWorkspacePath,
  validateWorkspaceQuery,
  type WorkspaceContentMatch,
  type WorkspaceContentSearchResult,
} from './workspace-index-ripgrep.ts'

export type { WorkspaceContentMatch, WorkspaceContentSearchResult }

const DEFAULT_MAX_FILES = 100_000
const DEFAULT_RESULT_LIMIT = 100
const DEFAULT_CONTENT_RESULT_LIMIT = 200
const MAX_RECENT_ACCESS_ENTRIES = 200
const RECENT_ACCESS_EVICT_COUNT = 50

/** 单个项目文件索引当前所处的生命周期阶段。 */
export type WorkspaceIndexPhase = 'idle' | 'building' | 'ready' | 'partial' | 'error'

/** 对外暴露的项目文件索引状态摘要。 */
export interface WorkspaceIndexStatus {
  phase: WorkspaceIndexPhase
  fileCount: number
  message?: string
}

/** 快速打开文件查询返回的单条文件命中结果。 */
export interface WorkspaceFileMatch {
  relativePath: string
  name: string
  directory: string
}

/** 快速打开文件查询结果列表与截断标记。 */
export interface WorkspaceFileQueryResult {
  items: WorkspaceFileMatch[]
  hasMore: boolean
}

interface WorkspaceIndexOptions {
  maxFiles?: number
  resultLimit?: number
  contentResultLimit?: number
}

interface ProjectIndexBucket {
  status: WorkspaceIndexStatus
  paths: string[]
  recentRanks: Map<string, number>
  recentCounter: number
  generation: number
  stale: boolean
  activeChild?: ChildProcess
  pendingBuild?: Promise<WorkspaceIndexStatus>
}

interface ActiveContentSearchHandle {
  readonly projectId: string
  readonly generation: number
  readonly child: ChildProcess
}

function createEmptyBucket(): ProjectIndexBucket {
  return {
    status: { phase: 'idle', fileCount: 0 },
    paths: [],
    recentRanks: new Map(),
    recentCounter: 0,
    generation: 0,
    stale: false,
  }
}

function formatIndexBuildFailure(error: unknown): string {
  console.warn('项目文件索引失败：', error)
  return '无法建立项目文件索引，请检查项目目录权限后重试。'
}

/**
 * 管理已授权项目的文件路径索引、最近打开排序权重与项目内固定字符串全文搜索。
 * 退出或工作区清空时必须调用 `clear()` 终止全部在途 `ripgrep` 子进程。
 */
export class WorkspaceIndexService {
  private readonly buckets = new Map<string, ProjectIndexBucket>()
  private readonly maxFiles: number
  private readonly resultLimit: number
  private readonly contentResultLimit: number
  private contentSearchGeneration = 0
  private activeContentSearch?: ActiveContentSearchHandle

  constructor(
    readonly ripgrepExecutable: string,
    options: WorkspaceIndexOptions = {},
  ) {
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES
    this.resultLimit = options.resultLimit ?? DEFAULT_RESULT_LIMIT
    this.contentResultLimit = options.contentResultLimit ?? DEFAULT_CONTENT_RESULT_LIMIT
  }

  /** 仅保留仍在当前工作区基线中的项目索引，清理并终止其余已移除项目的子进程。 */
  retain(projectIds: readonly string[]): void {
    const allowed = new Set(projectIds)
    for (const [projectId, bucket] of this.buckets) {
      if (allowed.has(projectId)) continue
      bucket.generation += 1
      bucket.activeChild?.kill('SIGTERM')
      this.buckets.delete(projectId)
    }
    if (
      this.activeContentSearch !== undefined &&
      !allowed.has(this.activeContentSearch.projectId)
    ) {
      this.cancelContentSearch()
    }
  }

  /** 终止所有在途索引和内容检索进程，并清空内存缓存。 */
  clear(): void {
    this.cancelContentSearch()
    for (const bucket of this.buckets.values()) {
      bucket.generation += 1
      bucket.activeChild?.kill('SIGTERM')
    }
    this.buckets.clear()
  }

  /** 记录用户在指定项目中打开过的文件，提升其在快速打开列表中的排序权重。 */
  recordAccess(projectId: string, relativePath: string): void {
    const bucket = this.ensureBucket(projectId)
    bucket.recentCounter += 1
    bucket.recentRanks.set(relativePath, bucket.recentCounter)
    if (bucket.recentRanks.size <= MAX_RECENT_ACCESS_ENTRIES) return
    const evicted = [...bucket.recentRanks.entries()]
      .toSorted((left, right) => left[1] - right[1])
      .slice(0, RECENT_ACCESS_EVICT_COUNT)
    for (const [path] of evicted) bucket.recentRanks.delete(path)
  }

  /** 标记指定项目索引已过期，下次快速打开查询时自动触发重建。 */
  markStale(projectId: string): void {
    const bucket = this.buckets.get(projectId)
    if (bucket !== undefined) bucket.stale = true
  }

  /** 为指定项目建立或刷新文件名索引；非强制且未过期时复用已有缓存或进行中的构建。 */
  async build(projectId: string, cwd: string, force = false): Promise<WorkspaceIndexStatus> {
    const bucket = this.ensureBucket(projectId)
    if (!force && !bucket.stale && bucket.pendingBuild !== undefined) return bucket.pendingBuild
    if (
      !force &&
      !bucket.stale &&
      (bucket.status.phase === 'ready' || bucket.status.phase === 'partial')
    ) {
      return { ...bucket.status }
    }

    bucket.stale = false
    bucket.generation += 1
    const generation = bucket.generation
    bucket.activeChild?.kill('SIGTERM')
    bucket.status = { phase: 'building', fileCount: bucket.paths.length }

    const pendingBuild = runFileIndexProcess({
      ripgrepExecutable: this.ripgrepExecutable,
      cwd,
      maxFiles: this.maxFiles,
      onSpawn: child => {
        bucket.activeChild = child
      },
    })
      .then(result => {
        if (bucket.generation !== generation) return { ...bucket.status }
        bucket.paths = result.paths
        bucket.status = {
          phase: result.partial ? 'partial' : 'ready',
          fileCount: result.paths.length,
          ...(result.message === undefined ? {} : { message: result.message }),
        }
        return { ...bucket.status }
      })
      .catch((error: unknown) => {
        if (bucket.generation !== generation) return { ...bucket.status }
        bucket.paths = []
        bucket.status = {
          phase: 'error',
          fileCount: 0,
          message: formatIndexBuildFailure(error),
        }
        return { ...bucket.status }
      })
      .finally(() => {
        if (bucket.generation === generation) {
          delete bucket.activeChild
          delete bucket.pendingBuild
        }
      })
    bucket.pendingBuild = pendingBuild
    return pendingBuild
  }

  /** 按模糊匹配得分与最近访问顺序检索指定项目的文件路径。 */
  async query(projectId: string, cwd: string, value: unknown): Promise<WorkspaceFileQueryResult> {
    const normalizedQuery = validateWorkspaceQuery(value)
    let bucket = this.ensureBucket(projectId)
    if (bucket.status.phase === 'idle' || bucket.status.phase === 'error' || bucket.stale) {
      await this.build(projectId, cwd, bucket.stale)
      bucket = this.ensureBucket(projectId)
    } else if (bucket.pendingBuild !== undefined && bucket.paths.length === 0) {
      await bucket.pendingBuild
      bucket = this.ensureBucket(projectId)
    }

    const ranked = bucket.paths
      .flatMap(path => {
        const score = scoreWorkspacePath(path, normalizedQuery)
        if (score === null) return []
        return [{ path, score, recent: bucket.recentRanks.get(path) ?? 0 }]
      })
      .toSorted(
        (left, right) =>
          right.score - left.score ||
          right.recent - left.recent ||
          left.path.localeCompare(right.path),
      )

    return {
      items: ranked.slice(0, this.resultLimit).map(item => {
        const dir = dirname(item.path)
        return {
          relativePath: item.path,
          name: basename(item.path),
          directory: dir === '.' ? '' : dir,
        }
      }),
      hasMore: ranked.length > this.resultLimit,
    }
  }

  /**
   * 在指定项目内执行固定字符串全文检索；发起新搜索时会自动取消前一次尚未结束的检索。
   * @throws 查询词为空、超长、大小写选项非法或检索被取消/超时时抛出错误。
   */
  searchContent(
    projectId: string,
    cwd: string,
    value: unknown,
    caseSensitiveInput: unknown,
  ): Promise<WorkspaceContentSearchResult> {
    const normalizedQuery = validateWorkspaceQuery(value)
    if (normalizedQuery === '') throw new Error('请输入项目内容搜索词')
    if (typeof caseSensitiveInput !== 'boolean') throw new Error('项目内容搜索大小写选项无效')

    this.cancelContentSearch()
    const generation = ++this.contentSearchGeneration
    return runContentSearchProcess({
      ripgrepExecutable: this.ripgrepExecutable,
      cwd,
      query: normalizedQuery,
      caseSensitive: caseSensitiveInput,
      resultLimit: this.contentResultLimit,
      isCancelled: () => this.contentSearchGeneration !== generation,
      onSpawn: child => {
        this.activeContentSearch = { projectId, generation, child }
      },
    }).finally(() => {
      if (this.activeContentSearch?.generation === generation) {
        delete this.activeContentSearch
      }
    })
  }

  /** 取消当前进行中的项目内容搜索；若提供 `projectId` 则仅取消归属该项目的检索。 */
  cancelContentSearch(projectId?: string): void {
    const active = this.activeContentSearch
    if (active === undefined) return
    if (projectId !== undefined && active.projectId !== projectId) return
    this.contentSearchGeneration += 1
    if (active.child.exitCode === null && active.child.signalCode === null) {
      active.child.kill('SIGTERM')
    }
    delete this.activeContentSearch
  }

  private ensureBucket(projectId: string): ProjectIndexBucket {
    let bucket = this.buckets.get(projectId)
    if (bucket !== undefined) return bucket
    bucket = createEmptyBucket()
    this.buckets.set(projectId, bucket)
    return bucket
  }
}
