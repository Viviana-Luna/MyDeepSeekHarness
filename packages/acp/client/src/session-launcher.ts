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
import type { AcpFileAttachmentStore } from './file-attachments.ts'
import { getOptionalRuntimeService, prepareAcpMcpInjection } from './mcp-injection.ts'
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

/** 后台 `mydshProjects` 受管多路径项目服务的最小只读视图（经 `ctx.get()` 可选获取）。 */
interface AcpManagedProjectsView {
  list(): Promise<readonly { readonly id: string; readonly paths: readonly string[] }[]>
}

/** 单个已登记底层工作区的轻量定位项。 */
export interface ResolvedAcpWorkspaceEntry {
  readonly id: string
  readonly path: string
}

/** 经宿主工作区与受管多路径项目注册表校验后的可信 ACP 工作目录与归属范围。 */
export interface ResolvedTrustedAcpTarget {
  readonly cwd: string
  readonly additionalDirectories: readonly string[]
  readonly workspaceId: string | null
  readonly managedProjectId: string | null
  readonly hasMountedPaths: boolean
  readonly allowedCwds: readonly string[]
  readonly workspacesByCwd: ReadonlyMap<string, ResolvedAcpWorkspaceEntry>
}

async function resolveCanonicalComparablePath(rawPath: string): Promise<string | null> {
  try {
    return normalizeComparableAcpPath(await realpath(rawPath))
  } catch {
    return null
  }
}

async function findWorkspaceForPath(
  workspaces: readonly { readonly id: unknown; readonly path: string }[],
  targetPath: string,
): Promise<ResolvedAcpWorkspaceEntry | undefined> {
  const normalizedTarget = normalizeComparableAcpPath(targetPath)
  const exact = workspaces.find(item => normalizeComparableAcpPath(item.path) === normalizedTarget)
  if (exact) return { id: String(exact.id), path: exact.path }
  const canonicalTarget = (await resolveCanonicalComparablePath(targetPath)) ?? normalizedTarget
  for (const item of workspaces) {
    if (normalizeComparableAcpPath(item.path) === canonicalTarget) {
      return { id: String(item.id), path: item.path }
    }
    // 兼容 targetPath 已规范化而 workspaceRegistry 记录为符号链接路径（如 macOS /var 与 /private/var）的情形。
    // oxlint-disable-next-line no-await-in-loop -- 仅在直接比较未命中时顺序比对规范路径。
    const canonicalItem = await resolveCanonicalComparablePath(item.path)
    if (canonicalItem !== null && canonicalItem === canonicalTarget) {
      return { id: String(item.id), path: item.path }
    }
  }
  return undefined
}

async function resolveManagedProjectTarget(input: {
  readonly ctx: Context
  readonly managed: { readonly id: string; readonly paths: readonly string[] }
  readonly workspaceId: string | null
  readonly workspaces: readonly { readonly id: unknown; readonly path: string }[]
}): Promise<ResolvedTrustedAcpTarget | null> {
  if (input.managed.paths.length === 0) {
    const managedWorkPath = await resolveManagedWorkCwd(input.ctx)
    const registered = await findWorkspaceForPath(input.workspaces, managedWorkPath)
    const resolved = registered?.path ?? managedWorkPath
    await assertExistingDir(resolved)
    return {
      cwd: resolved,
      additionalDirectories: [],
      workspaceId: registered?.id ?? null,
      managedProjectId: input.managed.id,
      hasMountedPaths: false,
      allowedCwds: [],
      workspacesByCwd: new Map(),
    }
  }
  const entries: ResolvedAcpWorkspaceEntry[] = []
  const seenKeys = new Set<string>()
  for (const rawPath of input.managed.paths) {
    // oxlint-disable-next-line no-await-in-loop -- 需严格按项目配置路径顺序保持主路径优先。
    const matched = await findWorkspaceForPath(input.workspaces, rawPath)
    const entryPath = matched?.path ?? rawPath
    const entryKey = normalizeComparableAcpPath(entryPath)
    if (seenKeys.has(entryKey)) continue
    seenKeys.add(entryKey)
    const entry: ResolvedAcpWorkspaceEntry = matched ?? { id: '', path: entryPath }
    entries.push(entry)
  }
  if (entries.length === 0) return null
  const requested = input.workspaceId
    ? entries.find(entry => entry.id !== '' && entry.id === input.workspaceId)
    : undefined
  const ordered = requested
    ? [requested, ...entries.filter(entry => entry.path !== requested.path)]
    : entries
  const existingEntries: ResolvedAcpWorkspaceEntry[] = []
  const workspacesByCwd = new Map<string, ResolvedAcpWorkspaceEntry>()
  let firstError: unknown
  for (const candidate of ordered) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- 按优先顺序校验并保留磁盘上实际存在的受管挂载目录。
      await assertExistingDir(candidate.path)
      existingEntries.push(candidate)
      if (candidate.id !== '') {
        workspacesByCwd.set(normalizeComparableAcpPath(candidate.path), candidate)
      }
    } catch (error) {
      if (firstError === undefined) firstError = error
    }
  }
  const chosen = existingEntries[0]
  if (!chosen) throw firstError
  return {
    cwd: chosen.path,
    additionalDirectories: existingEntries.slice(1).map(entry => entry.path),
    workspaceId: chosen.id || null,
    managedProjectId: input.managed.id,
    hasMountedPaths: true,
    allowedCwds: existingEntries.map(entry => entry.path),
    workspacesByCwd,
  }
}

function singleWorkspaceTarget(
  workspace: ResolvedAcpWorkspaceEntry,
  managedProjectId: string | null = null,
): ResolvedTrustedAcpTarget {
  return {
    cwd: workspace.path,
    additionalDirectories: [],
    workspaceId: workspace.id,
    managedProjectId,
    hasMountedPaths: true,
    allowedCwds: [workspace.path],
    workspacesByCwd: new Map([[normalizeComparableAcpPath(workspace.path), workspace]]),
  }
}

/** 校验工作目录存在性并返回完整可信 ACP 目标（支持 0 路径空工作区、受管多路径项目、旧工作区回退与 Work 空间）。 */
export async function resolveTrustedAcpTarget(
  ctx: Context,
  projectId: string,
  workspaceId: string | null,
  managedOverride?: { readonly id: string; readonly paths: readonly string[] },
): Promise<ResolvedTrustedAcpTarget> {
  const workspaces = ctx.workspaceRegistry.list()
  if (projectId === WORK_PROJECT_ID) {
    const managedPath = await resolveManagedWorkCwd(ctx)
    const registered = await findWorkspaceForPath(workspaces, managedPath)
    const resolved = registered?.path ?? managedPath
    await assertExistingDir(resolved)
    return {
      cwd: resolved,
      additionalDirectories: [],
      workspaceId: registered?.id ?? null,
      managedProjectId: null,
      hasMountedPaths: false,
      allowedCwds: [resolved],
      workspacesByCwd: registered
        ? new Map([[normalizeComparableAcpPath(registered.path), registered]])
        : new Map(),
    }
  }
  let managed = managedOverride?.id === projectId ? managedOverride : undefined
  if (!managed) {
    const projectsService = getOptionalRuntimeService<AcpManagedProjectsView>(ctx, 'mydshProjects')
    const managedProjects = projectsService ? await projectsService.list().catch(() => []) : []
    managed = managedProjects.find(item => item.id === projectId)
  }
  if (managed) {
    const resolvedManaged = await resolveManagedProjectTarget({
      ctx,
      managed,
      workspaceId,
      workspaces,
    })
    if (resolvedManaged) return resolvedManaged
  }
  if (workspaceId) {
    const workspace = ctx.workspaceRegistry.get(WorkspaceId(workspaceId))
    if (workspace) {
      await assertExistingDir(workspace.path)
      return singleWorkspaceTarget({ id: String(workspace.id), path: workspace.path })
    }
  }
  const byId = workspaces.find(item => String(item.id) === projectId)
  if (byId) {
    await assertExistingDir(byId.path)
    return singleWorkspaceTarget({ id: String(byId.id), path: byId.path })
  }
  const candidatePath = decodeProjectCwd(projectId)
  if (candidatePath) {
    const matched = await findWorkspaceForPath(workspaces, candidatePath)
    if (matched) {
      await assertExistingDir(matched.path)
      return singleWorkspaceTarget(matched)
    }
  }
  throw new Error('请先在左上角选择一个已打开的项目工作区，再启动 ACP 会话')
}

/** 仅允许在宿主已登记工作区（或受控通用 Work 目录）范围内解析 ACP 会话工作目录，并校验目录真实存在。 */
export async function resolveTrustedAcpCwd(
  ctx: Context,
  projectId: string,
  workspaceId: string | null,
): Promise<string> {
  return (await resolveTrustedAcpTarget(ctx, projectId, workspaceId)).cwd
}

/** 装配单个 ACP 会话所需的宿主上下文与服务回调集合。 */
export interface LaunchAcpSessionDeps {
  readonly ctx: Context
  readonly enginePool: AcpEnginePool
  readonly snapshotStore: AcpSnapshotStore
  readonly fileStore?: AcpFileAttachmentStore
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
  readonly additionalDirectories?: readonly string[]
  readonly fallbackCwd?: string | null
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly resumeRemoteSessionId?: string | null
  readonly initialTitle?: string | null
  readonly initialUpdatedAt?: number | null
  readonly initialModelId?: string | null
  readonly initialThoughtLevelId?: string | null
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
  // 即使本地时间轴快照因时间漂移不能直接走 session/resume，也复用其中记录的旧模型与强度，兼容升级前历史会话。
  const initialModelId =
    input.initialModelId !== undefined
      ? input.initialModelId
      : (rawSnapshot?.currentModelId ?? null)
  const initialThoughtLevelId =
    input.initialThoughtLevelId !== undefined
      ? input.initialThoughtLevelId
      : (rawSnapshot?.currentThoughtLevelId ?? null)
  const clientRef: { current: LiveAcpSessionClient | undefined } = { current: undefined }
  const client = new LiveAcpSessionClient({
    id: sessionId,
    profile: input.profile,
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    ...(input.additionalDirectories ? { additionalDirectories: input.additionalDirectories } : {}),
    ...(input.fallbackCwd !== undefined ? { fallbackCwd: input.fallbackCwd } : {}),
    enabledDomains: input.enabledDomains,
    resumeRemoteSessionId: input.resumeRemoteSessionId ?? null,
    initialTitle: input.initialTitle ?? null,
    initialUpdatedAt: input.initialUpdatedAt ?? null,
    initialModelId,
    initialThoughtLevelId,
    cachedSnapshot,
    ...(deps.fileStore ? { fileStore: deps.fileStore } : {}),
    resolveResources: resSignal =>
      acquireSessionResources({
        deps,
        profile: input.profile,
        sessionId,
        cwd: clientRef.current?.getSummary().cwd ?? input.cwd,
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
