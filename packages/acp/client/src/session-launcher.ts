/**
 * ACP 会话启动与资源装配辅助：并行获取常驻引擎连接与受控 MCP Bridge 租约，
 * 读取本地时间轴快照并按新建（阻塞）或历史恢复（短快路径窗口 + 非阻塞降级）两种模式启动会话。
 * 供 `AcpService` 内部编排使用，保持服务主入口文件简洁。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { AcpEngineProfile, AcpSessionSummary, AcpToolDomain } from '../types.d.ts'
import { LiveAcpSessionClient, type AcpSessionResources } from './client.ts'
import type { AcpEnginePool } from './engine-pool.ts'
import { prepareAcpMcpInjection } from './mcp-injection.ts'
import { isAcpAuthenticationError } from './probe.ts'
import { raceFastSessionOpen } from './session-events.ts'
import { isCachedSnapshotFresh, type AcpSnapshotStore } from './session-snapshots.ts'
import { normalizeComparableAcpPath } from './update-normalizer.ts'

const MAX_ACTIVE_SESSIONS = 8
const FAST_OPEN_WINDOW_MS = 120
const WORK_PROJECT_ID = 'project:work'
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/** 校验活动 ACP 会话的 UUID 格式，非法标识直接抛出中文错误。 */
export function assertAcpSessionId(id: string): void {
  if (!SESSION_ID_PATTERN.test(id)) throw new Error('ACP 会话标识无效')
}

function decodeProjectCwd(projectId: string): string | null {
  if (!projectId.startsWith('project:')) return null
  try {
    const decoded = decodeURIComponent(projectId.slice('project:'.length))
    return decoded || null
  } catch {
    return null
  }
}

async function assertExistingDir(dirPath: string): Promise<void> {
  try {
    const info = await stat(dirPath)
    if (!info.isDirectory()) throw new Error(`项目路径不是目录：${dirPath}`)
  } catch {
    throw new Error(`项目工作目录不存在或无法访问：${dirPath}`)
  }
}

async function resolveManagedWorkCwd(ctx: Context): Promise<string> {
  const runtimeCtx = ctx as Context & { dshHomePath?: (...parts: string[]) => string }
  const workDir =
    typeof runtimeCtx.dshHomePath === 'function'
      ? join(dirname(runtimeCtx.dshHomePath()), 'work')
      : join(homedir(), '.mydsh/work')
  await mkdir(workDir, { recursive: true })
  try {
    return await realpath(workDir)
  } catch {
    return workDir
  }
}

/** 仅允许在宿主已登记工作区（或受控通用 Work 目录）范围内解析 ACP 会话工作目录，并校验目录真实存在。 */
export async function resolveTrustedAcpCwd(
  ctx: Context,
  projectId: string,
  workspaceId: string | null,
): Promise<string> {
  if (workspaceId) {
    const workspace = ctx.workspaceRegistry.get(WorkspaceId(workspaceId))
    if (workspace) {
      await assertExistingDir(workspace.path)
      return workspace.path
    }
  }
  const workspaces = ctx.workspaceRegistry.list()
  const byId = workspaces.find(item => String(item.id) === projectId)
  if (byId) {
    await assertExistingDir(byId.path)
    return byId.path
  }
  if (projectId === WORK_PROJECT_ID) {
    const managedPath = await resolveManagedWorkCwd(ctx)
    const normalizedManaged = normalizeComparableAcpPath(managedPath)
    const registered = workspaces.find(
      item => normalizeComparableAcpPath(item.path) === normalizedManaged,
    )
    const resolved = registered?.path ?? managedPath
    await assertExistingDir(resolved)
    return resolved
  }
  const candidatePath = decodeProjectCwd(projectId)
  if (candidatePath) {
    const normalizedCandidate = normalizeComparableAcpPath(candidatePath)
    const matched = workspaces.find(
      item => normalizeComparableAcpPath(item.path) === normalizedCandidate,
    )
    if (matched) {
      await assertExistingDir(matched.path)
      return matched.path
    }
  }
  throw new Error('请先在左上角选择一个已打开的项目工作区，再启动 ACP 会话')
}

/** 装配单个 ACP 会话所需的宿主上下文与服务回调集合。 */
export interface LaunchAcpSessionDeps {
  readonly ctx: Context
  readonly enginePool: AcpEnginePool
  readonly snapshotStore: AcpSnapshotStore
  readonly sessions: Map<string, LiveAcpSessionClient>
  readonly lifetimeSignal: AbortSignal
  readonly getCachedBridgePath: () => string | null
  readonly setCachedBridgePath: (path: string) => void
  readonly onSummaryChanged: (summary: AcpSessionSummary, hasUserActivity: boolean) => void
  readonly onSnapshotDirty: (client: LiveAcpSessionClient) => void
  readonly onAuthFailure?: (profileId: string) => void
}

/** 启动单个新建或历史恢复 ACP 会话的请求参数。 */
export interface LaunchAcpSessionInput {
  readonly profile: AcpEngineProfile
  readonly projectId: string
  readonly workspaceId: string | null
  readonly cwd: string
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly resumeRemoteSessionId?: string | null
  readonly initialTitle?: string | null
  readonly initialUpdatedAt?: number | null
  readonly nonBlocking?: boolean
  readonly signal?: AbortSignal
}

async function acquireSessionResources(input: {
  readonly deps: LaunchAcpSessionDeps
  readonly profile: AcpEngineProfile
  readonly sessionId: string
  readonly cwd: string
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly getClient: () => LiveAcpSessionClient | undefined
  readonly signal?: AbortSignal
}): Promise<AcpSessionResources> {
  let injection: Awaited<ReturnType<typeof prepareAcpMcpInjection>> | undefined
  try {
    const [connResult, injResult] = await Promise.allSettled([
      input.deps.enginePool.acquire(input.profile, input.cwd, input.signal),
      prepareAcpMcpInjection({
        ctx: input.deps.ctx,
        sessionId: input.sessionId,
        cwd: input.cwd,
        enabledDomains: input.enabledDomains,
        cachedScriptPath: input.deps.getCachedBridgePath(),
        getClient: input.getClient,
      }),
    ])
    if (injResult.status === 'fulfilled') {
      injection = injResult.value
      if (injection.scriptPath) input.deps.setCachedBridgePath(injection.scriptPath)
    }
    if (connResult.status === 'rejected') throw connResult.reason
    if (injResult.status === 'rejected') throw injResult.reason
    const resolvedInjection = injResult.value
    return {
      connection: connResult.value,
      mcpServers: resolvedInjection.mcpServers,
      ...(resolvedInjection.bridgeAgent ? { bridgeAgent: resolvedInjection.bridgeAgent } : {}),
      ...(resolvedInjection.scopedLease ? { scopedLease: resolvedInjection.scopedLease } : {}),
    }
  } catch (error) {
    injection?.scopedLease?.revoke()
    await injection?.bridgeAgent?.dispose().catch(() => undefined)
    throw error
  }
}

async function waitForStartedSession(input: {
  readonly deps: LaunchAcpSessionDeps
  readonly sessionId: string
  readonly client: LiveAcpSessionClient
  readonly nonBlocking: boolean
  readonly signal?: AbortSignal
}): Promise<AcpSessionSummary> {
  const { deps, sessionId, client, nonBlocking, signal } = input
  if (!nonBlocking) {
    try {
      const summary = await client.start(signal)
      if (deps.lifetimeSignal.aborted) {
        await client.close()
        throw new Error('ACP 服务已关闭')
      }
      return summary
    } catch (error) {
      if (isAcpAuthenticationError(error)) deps.onAuthFailure?.(client.getSummary().profileId)
      if (deps.sessions.get(sessionId) === client) deps.sessions.delete(sessionId)
      throw error
    }
  }
  const startTask = client.start(deps.lifetimeSignal)
  try {
    const outcome = await raceFastSessionOpen(startTask, FAST_OPEN_WINDOW_MS, signal)
    if (outcome.settled) {
      if (deps.lifetimeSignal.aborted) {
        await client.close()
        throw new Error('ACP 服务已关闭')
      }
      return outcome.value
    }
    // 超过短快路径窗口后立即返回已水合或 starting 摘要，让标签页先打开再由事件流补发快照。
    client.markDetached()
    void startTask.catch(() => undefined)
    return client.getSummary()
  } catch (error) {
    if (isAcpAuthenticationError(error)) deps.onAuthFailure?.(client.getSummary().profileId)
    if (deps.sessions.get(sessionId) === client) deps.sessions.delete(sessionId)
    await client.close().catch(() => undefined)
    throw error
  }
}

/** 创建并登记活动 ACP 会话：命中新鲜本地缓存时预水合并走 `session/resume` 快路径，慢恢复时非阻塞返回。 */
export async function launchAcpSession(
  deps: LaunchAcpSessionDeps,
  input: LaunchAcpSessionInput,
): Promise<AcpSessionSummary> {
  if (deps.sessions.size >= MAX_ACTIVE_SESSIONS) {
    throw new Error(`活动 ACP 会话已达 ${MAX_ACTIVE_SESSIONS} 个上限，请先关闭闲置标签`)
  }
  const sessionId = randomUUID()
  const rawSnapshot = input.resumeRemoteSessionId
    ? await deps.snapshotStore.load(input.profile.id, input.resumeRemoteSessionId)
    : null
  const cachedSnapshot = isCachedSnapshotFresh(rawSnapshot, input.initialUpdatedAt)
    ? rawSnapshot
    : null
  const clientRef: { current: LiveAcpSessionClient | undefined } = { current: undefined }
  const client = new LiveAcpSessionClient({
    id: sessionId,
    profile: input.profile,
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    enabledDomains: input.enabledDomains,
    resumeRemoteSessionId: input.resumeRemoteSessionId ?? null,
    initialTitle: input.initialTitle ?? null,
    initialUpdatedAt: input.initialUpdatedAt ?? null,
    cachedSnapshot,
    resolveResources: resSignal =>
      acquireSessionResources({
        deps,
        profile: input.profile,
        sessionId,
        cwd: input.cwd,
        enabledDomains: input.enabledDomains,
        getClient: () => clientRef.current,
        signal: resSignal,
      }),
    onSummaryChanged: summary => {
      if (summary.status === 'error' && summary.error && isAcpAuthenticationError(summary.error)) {
        deps.onAuthFailure?.(summary.profileId)
      }
      deps.onSummaryChanged(summary, Boolean(clientRef.current?.hasUserActivity()))
    },
    onSnapshotDirty: target => deps.onSnapshotDirty(target),
    onAuthFailure: () => {
      deps.onAuthFailure?.(input.profile.id)
    },
    onClosed: closedId => {
      if (deps.sessions.get(closedId) === client) deps.sessions.delete(closedId)
    },
  })
  clientRef.current = client
  deps.sessions.set(sessionId, client)
  return waitForStartedSession({
    deps,
    sessionId,
    client,
    nonBlocking: Boolean(input.nonBlocking),
    ...(input.signal ? { signal: input.signal } : {}),
  })
}
