/**
 * 受管多路径项目注册远程服务：运行在后台 Runtime，仅经主进程白名单调用，
 * 同步维护多路径项目沙箱边界、工作区挂载上下文与 ACP 项目路径变更联动。
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-api-session-controller'
import '@deepseek-ai/dsh-sandbox-policy'
import '@deepseek-ai/dsh-session-persistence'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { ManagedProjectRegistry } from '../../../src/runtime/workspace/project-registry.ts'
import type {
  DesktopManagedProject,
  DesktopProjectDeleteResult,
  DesktopProjectDeleteSessionAction,
} from '../../../src/shared/projects.ts'

/** 受管项目服务初始化配置。 */
export interface ProjectsRemoteConfig {
  readonly dataDirectory: string
  readonly workDirectory: string
}

/** 受管多路径项目注册远程服务：仅经主进程白名单调用，同步维护多路径项目沙箱边界。 */
export class MydshProjectsRemote extends TypertRemoteService {
  static inject = [
    'typert',
    'workspaceRegistry',
    'sessionController',
    'sessionPersistence',
    'sandboxPolicy',
  ]
  private readonly registry: ManagedProjectRegistry
  private readonly workDirectory: string

  constructor(ctx: Context, config: ProjectsRemoteConfig) {
    super(ctx, 'mydshProjects')
    this.workDirectory = config.workDirectory
    this.registry = new ManagedProjectRegistry({
      dataDirectory: config.dataDirectory,
      workspaceHost: {
        get archivedSessionIds() {
          return ctx.workspaceRegistry.archivedSessionIds
        },
        list: () => ctx.workspaceRegistry.list(),
        create: (path, title) => ctx.workspaceRegistry.create(path, title),
        delete: id => ctx.workspaceRegistry.delete(WorkspaceId(id)),
      },
      sessionHost: {
        listStoredHeaders: async () =>
          (await ctx.sessionPersistence.list()).map(snapshot => snapshot.header),
        deleteSession: sessionId => ctx.sessionController.deleteSession(SessionId(sessionId)),
        relocateSessionToWorkspace: (sessionId, targetWorkspaceId, targetCwd) =>
          ctx.sessionController.relocateSessionToWorkspace(
            SessionId(sessionId),
            WorkspaceId(targetWorkspaceId),
            targetCwd,
          ),
      },
      onProjectPathsUpdated: async updated => {
        const acp = ctx.get('mydshAcp' as never) as
          | {
              notifyProjectPathsChanged?: (
                target: string | { readonly id: string; readonly paths: readonly string[] },
              ) => Promise<void>
            }
          | undefined
        await acp?.notifyProjectPathsChanged?.({ id: updated.id, paths: updated.paths })
      },
      onProjectDeleted: async (projectId, sessionAction, unsharedPaths) => {
        const acp = ctx.get('mydshAcp' as never) as
          | {
              handleProjectDeleted?: (
                projectId: string,
                action: DesktopProjectDeleteSessionAction,
                unsharedPaths?: readonly string[],
              ) => Promise<void>
            }
          | undefined
        await acp?.handleProjectDeleted?.(projectId, sessionAction, unsharedPaths)
      },
    })
    const unregisterSandboxRoots = ctx.sandboxPolicy.registerWorkspaceRootsProvider(
      (cwd, sessionId) => this.registry.resolveSiblingPaths(cwd, sessionId),
    )
    const unregisterSandboxContext = ctx.sandboxPolicy.registerWorkspaceContextProvider(
      (cwd, sessionId) => this.registry.resolveWorkspaceMountContext(cwd, sessionId),
    )
    const unregisterSessionHook = ctx.sessionController.registerWorkspaceSessionHook(
      async event => {
        if (event.kind === 'delete') {
          await this.registry.detachSession(event.sessionId)
          return
        }
        await this.registry.attachSessionForWorkspacePath({
          workspacePath: event.workspacePath,
          sessionId: event.sessionId,
          sourceSessionId: event.sourceSessionId,
          workDirectory: this.workDirectory,
        })
      },
    )
    ctx.effect(() => () => {
      unregisterSessionHook()
      unregisterSandboxContext()
      unregisterSandboxRoots()
    })
  }

  protected async [Service.init](): Promise<void> {
    // 在 Cordis 服务启动阶段完成项目注册表预热，避免构造函数悬空异步并与 workspaceRegistry 就绪时序对齐。
    await this.registry.list(this.workDirectory).catch(() => undefined)
  }

  /** 返回当前全部受管多路径项目列表。 */
  @Remote
  list(): Promise<readonly DesktopManagedProject[]> {
    return this.registry.list(this.workDirectory)
  }

  /** 新建受管多路径项目。 */
  @Remote
  create(name: string, paths: readonly string[]): Promise<DesktopManagedProject> {
    return this.registry.create({
      name: name || undefined,
      paths,
      workDirectory: this.workDirectory,
    })
  }

  /** 更新受管多路径项目名称或挂载目录列表。 */
  @Remote
  update(
    projectId: string,
    name: string | null,
    paths: readonly string[] | null,
  ): Promise<DesktopManagedProject> {
    return this.registry.update({
      projectId,
      name: name ?? undefined,
      paths: paths ?? undefined,
      workDirectory: this.workDirectory,
    })
  }

  /** 调整单个受管项目排序位置。 */
  @Remote
  reorder(
    projectId: string,
    beforeProjectId: string | null,
  ): Promise<readonly DesktopManagedProject[]> {
    return this.registry.reorder(projectId, beforeProjectId, this.workDirectory)
  }

  /** 按给定 ID 顺序批量持久化项目排序。 */
  @Remote
  setOrder(projectIds: readonly string[]): Promise<readonly DesktopManagedProject[]> {
    return this.registry.setOrder(projectIds, this.workDirectory)
  }

  /** 调整单个受管项目内的会话排序。 */
  @Remote
  reorderSession(
    projectId: string,
    sessionId: string,
    beforeSessionId: string | null,
  ): Promise<DesktopManagedProject> {
    return this.registry.reorderSession({
      projectId,
      sessionId,
      beforeSessionId,
      workDirectory: this.workDirectory,
    })
  }

  /** 将会话挂载至指定受管项目。 */
  @Remote
  attachSession(projectId: string, sessionId: string): Promise<DesktopManagedProject> {
    return this.registry.attachSession({
      projectId,
      sessionId,
      workDirectory: this.workDirectory,
    })
  }

  /** 删除受管项目并按用户选择迁移或清理下属会话。 */
  @Remote
  delete(
    projectId: string,
    sessionAction: DesktopProjectDeleteSessionAction,
  ): Promise<DesktopProjectDeleteResult> {
    return this.registry.delete({
      projectId,
      sessionAction,
      workDirectory: this.workDirectory,
    })
  }
}
