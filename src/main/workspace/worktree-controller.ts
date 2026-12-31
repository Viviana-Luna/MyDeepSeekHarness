/**
 * 主进程 Git Worktree IPC 控制器：校验渲染进程来源与已授权项目边界，
 * 转发 Worktree 读写请求至内置 Runtime，并在路径增删后同步刷新主进程项目访问授权缓存。
 */
import { ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  DESKTOP_WORKTREE_CHANNELS,
  parseWorktreeAttachRequest,
  parseWorktreeCreateRequest,
  parseWorktreeRemoveRequest,
  parseWorktreeSuggestPathRequest,
} from '../../shared/git-worktree.ts'
import { asRecord } from '../../shared/validation.ts'

/** 安装主进程 Worktree 控制器的输入依赖。 */
export interface WorktreeControllerOptions {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly resolveProjectDirectory: (id: unknown) => string
  readonly runtimeCall: (endpoint: string, args: Record<string, unknown>) => Promise<unknown>
  readonly onManagedProjectsMutated: () => Promise<void>
}

/** 已安装的 Worktree IPC 控制器句柄。 */
export interface WorktreeController {
  dispose(): void
}

function readProjectIdArg(raw: unknown): {
  readonly projectId: string
  readonly managedProjectId?: string | undefined
} {
  const record = asRecord(raw)
  if (!record || typeof record.projectId !== 'string' || record.projectId.trim() === '') {
    throw new Error('缺少有效的项目标识')
  }
  const managedProjectId =
    typeof record.managedProjectId === 'string' && record.managedProjectId.trim() !== ''
      ? record.managedProjectId.trim()
      : undefined
  return { projectId: record.projectId.trim(), managedProjectId }
}

async function runMutatingWorktreeCall(
  runtimeCall: WorktreeControllerOptions['runtimeCall'],
  endpoint: string,
  args: Record<string, unknown>,
  onMutated: () => Promise<void>,
): Promise<unknown> {
  const result = (await runtimeCall(endpoint, args)) as {
    readonly managedProjectUpdated?: boolean
  }
  if (result?.managedProjectUpdated) {
    await onMutated().catch(() => undefined)
  }
  return result
}

async function revealWorktreeDirectory(
  options: Pick<WorktreeControllerOptions, 'resolveProjectDirectory' | 'runtimeCall'>,
  raw: unknown,
): Promise<{ readonly revealed: true }> {
  const record = asRecord(raw)
  const parsed = readProjectIdArg(record)
  options.resolveProjectDirectory(parsed.projectId)
  if (!record || typeof record.worktreePath !== 'string' || record.worktreePath.trim() === '') {
    throw new Error('缺少有效的 Worktree 路径')
  }
  const verified = (await options.runtimeCall('mydshWorktree/verifyPath', {
    projectId: parsed.projectId,
    worktreePath: record.worktreePath.trim(),
  })) as { readonly path?: unknown }
  if (typeof verified?.path !== 'string' || verified.path === '') {
    throw new Error('无法定位目标 Worktree 目录')
  }
  shell.showItemInFolder(verified.path)
  return { revealed: true }
}

/** 注册 Git Worktree 私有 IPC 通道，并在窗口销毁或主动释放时清理处理器。 */
export function installWorktreeController(options: WorktreeControllerOptions): WorktreeController {
  const { window, assertSender, resolveProjectDirectory, runtimeCall, onManagedProjectsMutated } =
    options
  const channels = Object.values(DESKTOP_WORKTREE_CHANNELS)

  ipcMain.handle(DESKTOP_WORKTREE_CHANNELS.list, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = readProjectIdArg(raw)
    resolveProjectDirectory(parsed.projectId)
    return runtimeCall('mydshWorktree/list', {
      projectId: parsed.projectId,
      managedProjectId: parsed.managedProjectId,
    })
  })
  ipcMain.handle(DESKTOP_WORKTREE_CHANNELS.suggestPath, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = parseWorktreeSuggestPathRequest(raw)
    resolveProjectDirectory(parsed.projectId)
    return runtimeCall('mydshWorktree/suggestPath', { request: parsed })
  })
  ipcMain.handle(DESKTOP_WORKTREE_CHANNELS.create, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = parseWorktreeCreateRequest(raw)
    resolveProjectDirectory(parsed.projectId)
    return runMutatingWorktreeCall(
      runtimeCall,
      'mydshWorktree/create',
      { request: parsed },
      onManagedProjectsMutated,
    )
  })
  ipcMain.handle(DESKTOP_WORKTREE_CHANNELS.attach, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = parseWorktreeAttachRequest(raw)
    resolveProjectDirectory(parsed.projectId)
    return runMutatingWorktreeCall(
      runtimeCall,
      'mydshWorktree/attach',
      { request: parsed },
      onManagedProjectsMutated,
    )
  })
  ipcMain.handle(DESKTOP_WORKTREE_CHANNELS.remove, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = parseWorktreeRemoveRequest(raw)
    resolveProjectDirectory(parsed.projectId)
    return runMutatingWorktreeCall(
      runtimeCall,
      'mydshWorktree/remove',
      { request: parsed },
      onManagedProjectsMutated,
    )
  })
  ipcMain.handle(DESKTOP_WORKTREE_CHANNELS.prune, async (event, raw: unknown) => {
    assertSender(event)
    const parsed = readProjectIdArg(raw)
    resolveProjectDirectory(parsed.projectId)
    return runtimeCall('mydshWorktree/prune', { projectId: parsed.projectId })
  })
  ipcMain.handle(DESKTOP_WORKTREE_CHANNELS.reveal, async (event, raw: unknown) => {
    assertSender(event)
    return revealWorktreeDirectory(options, raw)
  })

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const channel of channels) ipcMain.removeHandler(channel)
  }
  window.once('closed', dispose)
  return { dispose }
}
