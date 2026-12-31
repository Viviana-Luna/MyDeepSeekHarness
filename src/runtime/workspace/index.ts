/**
 * Runtime 工作区协调器：运行在后台 `utilityProcess` 中，统一装配项目访问注册表、
 * 文件索引服务、Git 审阅服务与文件系统监听器。
 * 拥有全部项目监听句柄、Ripgrep 子进程与审阅中止控制器；切换基线时经 `clear()` 复位，
 * Cordis 停止时经 `dispose()` 永久释放全部资源。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DesktopFileReferenceCandidate } from '../../shared/file-references.ts'
import type { DesktopProjectEvent } from '../../shared/project-events.ts'
import type {
  ProjectCallPayload,
  ProjectCallResult,
  WorkspaceSessionBaseline,
} from './contracts.ts'
import { GitReviewService } from './git-review-service.ts'
import { GitWatcherService } from './git-watcher-service.ts'
import {
  callProjectService,
  ProjectAccessRegistry,
  type DesktopProject,
  type ProjectOperation,
} from './project-service.ts'
import { WorkspaceIndexService } from './workspace-index-service.ts'

export { type DesktopProject, type ProjectOperation } from './project-service.ts'
export type { DesktopProjectEvent } from '../../shared/project-events.ts'

const MAX_WORKSPACE_CALL_BYTES = 64 * 1024

function defaultReviewCacheDirectory(): string {
  const mydshHome = process.env.MYDSH_HOME ?? join(homedir(), '.mydsh')
  return join(mydshHome, 'cache', 'git-review')
}

function isSavedFileWriteResult(result: ProjectCallResult): boolean {
  return (
    result !== null && typeof result === 'object' && 'status' in result && result.status === 'saved'
  )
}

/**
 * 后台唯一的项目工作区权威门面。
 * `sync()` 的目录列表由受信任主进程传入并串行原子生效；前端请求只能引用已登记的 `projectId`。
 */
export class MydshWorkspace {
  readonly registry: ProjectAccessRegistry = new ProjectAccessRegistry()
  readonly index: WorkspaceIndexService
  readonly watcher: GitWatcherService = new GitWatcherService()
  readonly reviews: GitReviewService = new GitReviewService(defaultReviewCacheDirectory())
  private syncQueue: Promise<unknown> = Promise.resolve()
  private syncEpoch = 0

  constructor(ripgrepPath: string) {
    this.index = new WorkspaceIndexService(ripgrepPath)
    this.watcher.onEvent(event => {
      if (event.type === 'files-changed' && event.reason !== 'editor-save') {
        this.index.markStale(event.projectId)
      }
    })
  }

  /** 订阅工作区 Git 与文件变更事件流，返回退订函数。 */
  onEvent(listener: (event: DesktopProjectEvent) => void): () => void {
    return this.watcher.onEvent(listener)
  }

  /** 在 Agent 轮次结束后通知对应项目触发 Git 提交图与工作区文件复核。 */
  notifyAgentTurn(cwd: string): void {
    this.watcher.notifyAgentTurn(cwd)
  }

  /**
   * 串行同步最新会话与已授权根目录形成的项目基线。
   * 扫描全程在候选注册表中完成，失败不破坏当前基线；若期间触发 `clear()` 则拒绝提交旧扫描结果。
   */
  sync(
    sessions: WorkspaceSessionBaseline,
    roots: readonly string[] = [],
  ): Promise<readonly DesktopProject[]> {
    const expectedEpoch = this.syncEpoch
    const runSync = async (): Promise<readonly DesktopProject[]> => {
      if (expectedEpoch !== this.syncEpoch) throw new Error('项目基线已失效，请重新读取')
      // 先在独立候选实例中完成异步目录校验，成功后再原子替换，避免暴露半成品授权集合。
      const candidate = new ProjectAccessRegistry()
      const projects = await candidate.replaceFromSessionList(sessions, roots)
      if (expectedEpoch !== this.syncEpoch) throw new Error('项目基线已失效，请重新读取')
      this.registry.replace(candidate)
      this.index.retain(projects.map(project => project.id))
      this.watcher.syncProjects(projects.map(project => ({ id: project.id, cwd: project.cwd })))
      return projects
    }
    const next = this.syncQueue.then(runSync, runSync)
    this.syncQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /**
   * 在等待在途基线同步完成后执行单次受限项目操作，并维持活跃监听优先级与保存联动。
   * @throws 参数体积超限、项目未授权或具体操作校验失败时抛出错误。
   */
  async call(
    projectId: string,
    operation: ProjectOperation,
    payload: ProjectCallPayload,
  ): Promise<ProjectCallResult> {
    await this.syncQueue
    const serialized = JSON.stringify(
      operation === 'writeFile' ? { ...payload, content: undefined } : payload,
    )
    if (serialized.length > MAX_WORKSPACE_CALL_BYTES) {
      throw new Error('项目操作参数超过大小上限')
    }
    this.watcher.prioritizeProject(projectId)
    if (operation === 'gitBranches') {
      return this.reviews.branches(this.registry.resolveProjectDirectory(projectId))
    }
    if (operation === 'gitReview') {
      return this.reviews.review(this.registry.resolveProjectDirectory(projectId), payload)
    }
    const result = await callProjectService(
      this.registry,
      operation,
      { ...payload, projectId },
      { workspaceIndex: this.index },
    )
    if (operation === 'writeFile' && isSavedFileWriteResult(result)) {
      this.watcher.notifyWorkingChange(projectId)
    }
    return result
  }

  /** 校验并转换拖入指定项目的本机文件路径列表为 `@file` 引用候选。 */
  async resolveDroppedFiles(
    projectId: string,
    paths: readonly string[],
  ): Promise<readonly DesktopFileReferenceCandidate[]> {
    await this.syncQueue
    return this.registry.resolveDroppedFiles(projectId, paths)
  }

  /** 清空当前基线关联的索引、监听、审阅进程与目录授权，保留事件订阅方以便后续重新同步。 */
  clear(): void {
    this.syncEpoch += 1
    this.index.clear()
    this.watcher.reset()
    this.reviews.dispose()
    this.registry.clear()
    this.syncQueue = Promise.resolve()
  }

  /** 永久释放工作区拥有的全部文件监听器、索引进程、审阅控制器与事件订阅。 */
  dispose(): void {
    this.clear()
    this.watcher.dispose()
  }
}
