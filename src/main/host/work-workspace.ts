/**
 * 主进程通用 Work 工作空间目录解析与 Durable Workspace 懒注册助手。
 *
 * 为无代码仓库场景提供固定的 `~/.mydsh/work`（隔离验收模式为 `<verifyHome>/work`）托管目录；
 * 读取路径时仅确保目录存在而不写入工作区注册表，仅在首次创建 Work 会话时才注册为持久工作区。
 */

import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import {
  parseDesktopWorkspaceChangeResult,
  parseDesktopWorkspaceCreateResult,
} from '../../shared/workspace-capabilities.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'
import type { ProjectIpcController } from '../workspace/project-ipc-controller.ts'
import { callDshHost } from './host-client.ts'

/** Work 托管目录与对应持久化工作区信息。 */
export interface ManagedWorkWorkspaceResult {
  readonly path: string
  readonly workspace: ReturnType<typeof parseDesktopWorkspaceCreateResult>['workspace']
}

/** 确保 `<runtimeHome>/work` 托管目录存在并返回其规范真实路径。 */
export function resolveManagedWorkDirectory(runtimeHome: string): string {
  const workDir = join(runtimeHome, 'work')
  mkdirSync(workDir, { recursive: true })
  try {
    return realpathSync(workDir)
  } catch {
    return workDir
  }
}

/**
 * 幂等确保 `<runtimeHome>/work` 已注册为标题为 `工作` 的持久化工作区，并同步主进程项目访问授权。
 */
export async function ensureManagedWorkWorkspace(options: {
  readonly runtimeHome: string
  readonly targetUrl: URL
  readonly supervisor: MydshRuntimeSupervisor
  readonly projectController: ProjectIpcController
  readonly sessionCookie: string | undefined
  readonly signal: AbortSignal | undefined
}): Promise<ManagedWorkWorkspaceResult> {
  const { runtimeHome, targetUrl, supervisor, projectController, sessionCookie, signal } = options
  const path = resolveManagedWorkDirectory(runtimeHome)
  const created = parseDesktopWorkspaceCreateResult(
    await callDshHost(
      targetUrl,
      'createWorkspace',
      { path },
      supervisor.fetch,
      sessionCookie,
      signal,
    ),
  )
  let workspace = created.workspace
  if (workspace.title.trim() !== 'Work') {
    const renamed = parseDesktopWorkspaceChangeResult(
      await callDshHost(
        targetUrl,
        'renameWorkspace',
        { workspaceId: workspace.workspaceId, title: 'Work' },
        supervisor.fetch,
        sessionCookie,
        signal,
      ),
    )
    workspace = renamed.workspace
  }
  await projectController.syncFromWorkspaceBaseline(undefined)
  return { path, workspace }
}
