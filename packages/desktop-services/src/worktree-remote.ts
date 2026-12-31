/**
 * Git Worktree 后台远程服务：运行在内置 Runtime 进程，仅经可信主进程控制器调用。
 * 将 Git Worktree 生命周期与 `MydshProjectsRemote` 多路径受管项目同步打通，
 * 使 Worktree 归属在父项目下共享沙箱与会话上下文，而不拆分为独立顶层项目。
 */
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { GitWorktreeService } from '../../../src/runtime/workspace/git-worktree-service.ts'
import {
  parseWorktreeAttachRequest,
  parseWorktreeCreateRequest,
  parseWorktreeRemoveRequest,
  parseWorktreeSuggestPathRequest,
  type GitWorktreeAttachRequest,
  type GitWorktreeCreateRequest,
  type GitWorktreeCreateResult,
  type GitWorktreeListResult,
  type GitWorktreePruneResult,
  type GitWorktreeRemoveRequest,
  type GitWorktreeRemoveResult,
  type GitWorktreeSuggestPathRequest,
} from '../../../src/shared/git-worktree.ts'
import { MAX_PROJECT_PATHS, type DesktopManagedProject } from '../../../src/shared/projects.ts'

function comparePathKey(rawPath: string): string {
  const normalized = resolve(rawPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 面向主进程暴露的 Git Worktree 远程服务。 */
export class MydshWorktreeRemote extends TypertRemoteService {
  static inject = ['typert', 'mydshWorkspace', 'mydshProjects']
  private readonly service = new GitWorktreeService()

  constructor(ctx: Context) {
    super(ctx, 'mydshWorktree')
    ctx.effect(() => () => {
      this.service.dispose()
    })
  }

  private async findOwnerProject(
    repoCwd: string,
    managedProjectId?: string,
  ): Promise<DesktopManagedProject | undefined> {
    const projects = await this.ctx.mydshProjects.list()
    if (managedProjectId !== undefined) {
      const direct = projects.find(project => project.id === managedProjectId)
      if (direct !== undefined) return direct
    }
    const cwdKey = comparePathKey(repoCwd)
    return projects.find(project => project.paths.some(path => comparePathKey(path) === cwdKey))
  }

  private async attachPathToOwner(
    owner: DesktopManagedProject | undefined,
    worktreePath: string,
  ): Promise<boolean> {
    if (owner === undefined) return false
    const key = comparePathKey(worktreePath)
    if (owner.paths.some(path => comparePathKey(path) === key)) return false
    if (owner.paths.length >= MAX_PROJECT_PATHS) return false
    await this.ctx.mydshProjects.update(owner.id, null, [...owner.paths, worktreePath])
    return true
  }

  private async detachPathFromOwner(
    owner: DesktopManagedProject | undefined,
    worktreePath: string,
  ): Promise<boolean> {
    if (owner === undefined || owner.paths.length <= 1) return false
    const key = comparePathKey(worktreePath)
    if (!owner.paths.some(path => comparePathKey(path) === key)) return false
    const remaining = owner.paths.filter(path => comparePathKey(path) !== key)
    if (remaining.length === 0) return false
    await this.ctx.mydshProjects.update(owner.id, null, remaining)
    return true
  }

  /** 列出指定已授权项目仓库的全部 Git Worktree 实时状态。 */
  @Remote
  async list(projectId: string, managedProjectId?: string): Promise<GitWorktreeListResult> {
    const repoCwd = this.ctx.mydshWorkspace.registry.resolveProjectDirectory(projectId)
    const owner = await this.findOwnerProject(repoCwd, managedProjectId)
    const attachedPathKeys = new Set((owner?.paths ?? []).map(comparePathKey))
    return this.service.list(repoCwd, { projectName: owner?.name, attachedPathKeys })
  }

  /** 计算新 Worktree 的默认路径预览。 */
  @Remote
  async suggestPath(request: GitWorktreeSuggestPathRequest): Promise<{ path: string }> {
    const parsed = parseWorktreeSuggestPathRequest(request)
    const repoCwd = this.ctx.mydshWorkspace.registry.resolveProjectDirectory(parsed.projectId)
    const owner = await this.findOwnerProject(repoCwd, parsed.managedProjectId)
    const path = await this.service.suggestPath(repoCwd, parsed.branch, owner?.name)
    return { path }
  }

  /** 创建新 Worktree 并自动挂入父受管项目的路径列表。 */
  @Remote
  async create(request: GitWorktreeCreateRequest): Promise<GitWorktreeCreateResult> {
    const parsed = parseWorktreeCreateRequest(request)
    const repoCwd = this.ctx.mydshWorkspace.registry.resolveProjectDirectory(parsed.projectId)
    const owner = await this.findOwnerProject(repoCwd, parsed.managedProjectId)
    const entry = await this.service.create(repoCwd, parsed, owner?.name)
    const managedProjectUpdated = await this.attachPathToOwner(owner, entry.path).catch(() => false)
    return {
      entry: { ...entry, attachedToProject: entry.attachedToProject || managedProjectUpdated },
      managedProjectUpdated,
    }
  }

  /** 将已在磁盘上存在的同仓库 Worktree 挂入当前受管项目以启用文件树、Git 与会话切换。 */
  @Remote
  async attach(request: GitWorktreeAttachRequest): Promise<{
    path: string
    managedProjectUpdated: boolean
  }> {
    const parsed = parseWorktreeAttachRequest(request)
    const repoCwd = this.ctx.mydshWorkspace.registry.resolveProjectDirectory(parsed.projectId)
    const verified = await this.service.resolveVerifiedWorktreePath(repoCwd, parsed.worktreePath)
    const owner = await this.findOwnerProject(repoCwd, parsed.managedProjectId)
    const managedProjectUpdated = await this.attachPathToOwner(owner, verified.path)
    return { path: verified.path, managedProjectUpdated }
  }

  /** 安全移除非主 Worktree，并在成功后同步从父项目路径列表卸载并迁移历史会话归属。 */
  @Remote
  async remove(request: GitWorktreeRemoveRequest): Promise<GitWorktreeRemoveResult> {
    const parsed = parseWorktreeRemoveRequest(request)
    const repoCwd = this.ctx.mydshWorkspace.registry.resolveProjectDirectory(parsed.projectId)
    const owner = await this.findOwnerProject(repoCwd, parsed.managedProjectId)
    const outcome = await this.service.remove(repoCwd, parsed.worktreePath, parsed.force === true)
    if (!outcome.removed) {
      return {
        removed: false,
        requiresForce: outcome.requiresForce,
        dirtyCount: outcome.dirtyCount,
        message: outcome.message,
        managedProjectUpdated: false,
      }
    }
    const managedProjectUpdated = await this.detachPathFromOwner(owner, outcome.resolvedPath).catch(
      () => false,
    )
    return { removed: true, managedProjectUpdated }
  }

  /** 清理已失效的 Worktree Git 引用。 */
  @Remote
  async prune(projectId: string): Promise<GitWorktreePruneResult> {
    const repoCwd = this.ctx.mydshWorkspace.registry.resolveProjectDirectory(projectId)
    return this.service.prune(repoCwd)
  }

  /** 核验 Worktree 目录合法性，供主进程在系统文件管理器中定位显示。 */
  @Remote
  async verifyPath(projectId: string, worktreePath: string): Promise<{ path: string }> {
    const repoCwd = this.ctx.mydshWorkspace.registry.resolveProjectDirectory(projectId)
    const verified = await this.service.resolveVerifiedWorktreePath(repoCwd, worktreePath)
    return { path: verified.path }
  }
}
