/**
 * ACP 会话历史防抖写入器与有界事件流泵：将高频流式摘要落盘与 O(1) 头指针队列
 * 从主服务编排文件拆出，保持各模块职责清晰且便于单独维护。
 */
import { stat } from 'node:fs/promises'
import type * as T from '../types.d.ts'
import type { LiveAcpSessionClient } from './client.ts'
import { deleteRemoteAcpSession } from './probe.ts'
import { normalizeAcpDomains, type AcpStorage } from './profiles.ts'
import type { LaunchAcpSessionInput, ResolvedTrustedAcpTarget } from './session-launcher.ts'
import type { AcpSnapshotDebouncer, AcpSnapshotStore } from './session-snapshots.ts'
import { normalizeComparableAcpPath } from './update-normalizer.ts'

const noop = (): void => undefined
const WORK_PROJECT_ID = 'project:work'

function isExplicitManagedProjectId(projectId: string): boolean {
  return projectId !== '' && projectId !== 'unassigned' && !projectId.startsWith('project:')
}

function resolveAllowedCwdsSet(
  managedProjectId: string | null | undefined,
  hasMountedPaths: boolean | undefined,
  allowedCwds: readonly string[] | undefined,
  cwd: string,
): Set<string> {
  if (managedProjectId && hasMountedPaths === false) return new Set()
  const list = allowedCwds && allowedCwds.length > 0 ? allowedCwds : [cwd]
  return new Set(list.map(normalizeComparableAcpPath))
}

function matchesHistoryOwnership(
  item: Pick<T.AcpHistorySessionItem, 'projectId' | 'cwd'>,
  targetProjectId: string,
  managedProjectId: string | null,
  allowedCwds: ReadonlySet<string>,
): boolean {
  if (targetProjectId !== '' && item.projectId === targetProjectId) return true
  if (managedProjectId !== null && item.projectId === managedProjectId) return true
  // 已明确绑定到某个工作区或 Work 的会话绝不靠共享路径被其他空间误认领。
  if (isExplicitManagedProjectId(item.projectId) || item.projectId === WORK_PROJECT_ID) {
    return false
  }
  return allowedCwds.has(normalizeComparableAcpPath(item.cwd))
}

/** 按引擎与远端会话标识合并高频历史索引写入，在列举、关闭或退出前立即落盘。 */
export class AcpHistoryDebouncer {
  private readonly pending = new Map<
    string,
    { readonly timer: ReturnType<typeof setTimeout>; readonly entry: T.AcpHistorySessionItem }
  >()

  constructor(
    private readonly storage: AcpStorage,
    private readonly delayMs = 500,
  ) {}

  /** 登记或刷新一条防抖历史写入任务。 */
  schedule(summary: T.AcpSessionSummary): void {
    if (!summary.remoteSessionId) return
    const key = `${summary.profileId}:${summary.remoteSessionId}`
    const prev = this.pending.get(key)
    if (prev) clearTimeout(prev.timer)
    const hasModel =
      typeof summary.currentModelId === 'string' && summary.currentModelId.trim().length > 0
    const hasThoughtLevel =
      typeof summary.currentThoughtLevelId === 'string' &&
      summary.currentThoughtLevelId.trim().length > 0
    const clearedThoughtLevel =
      !hasThoughtLevel && summary.status !== 'starting' && summary.availableModels.length > 0
    let thoughtLevelPatch: { readonly thoughtLevelId: string | null } | undefined
    if (hasThoughtLevel) {
      thoughtLevelPatch = { thoughtLevelId: summary.currentThoughtLevelId! }
    } else if (clearedThoughtLevel) {
      thoughtLevelPatch = { thoughtLevelId: null }
    }
    const entry: T.AcpHistorySessionItem = {
      remoteSessionId: summary.remoteSessionId,
      profileId: summary.profileId,
      projectId: summary.projectId,
      workspaceId: summary.workspaceId,
      cwd: summary.cwd,
      ...(hasModel ? { modelId: summary.currentModelId } : {}),
      ...thoughtLevelPatch,
      title: summary.title,
      source: 'local',
      updatedAt: summary.updatedAt,
    }
    const timer = setTimeout(() => {
      this.pending.delete(key)
      void this.storage.recordHistory(entry).catch(() => undefined)
    }, this.delayMs)
    timer.unref?.()
    this.pending.set(key, { timer, entry })
  }

  /** 删除指定会话前取消其尚未落盘的防抖写入，避免删后复写；返回此前是否存在待落盘条目。 */
  cancel(profileId: string, remoteSessionId: string): boolean {
    const key = `${profileId}:${remoteSessionId}`
    const item = this.pending.get(key)
    if (!item) return false
    clearTimeout(item.timer)
    this.pending.delete(key)
    return true
  }

  /** 立即冲刷全部或指定键的待写历史记录。 */
  async flush(filterKey?: string): Promise<void> {
    const targets: T.AcpHistorySessionItem[] = []
    for (const [key, item] of this.pending) {
      if (filterKey !== undefined && key !== filterKey) continue
      clearTimeout(item.timer)
      this.pending.delete(key)
      targets.push(item.entry)
    }
    await Promise.allSettled(targets.map(entry => this.storage.recordHistory(entry)))
  }
}

/** 生成引擎模型、模式与斜杠命令目录的去重签名，避免重复写盘。 */
export function buildAcpCatalogSignature(catalog: T.AcpProfileCatalog): string {
  return JSON.stringify({
    m: catalog.availableModels,
    dm: catalog.defaultModelId,
    t: catalog.availableThoughtLevels,
    dt: catalog.defaultThoughtLevelId,
    mo: catalog.availableModes,
    dmo: catalog.defaultModeId,
    c: catalog.availableCommands,
  })
}

/** 校验并查找归属于 MyDSH 本地索引的 ACP 历史会话，阻断加载同工作区下外部工具或无关项目的会话。 */
export async function resolveOwnedAcpHistoryEntry(input: {
  readonly storage: AcpStorage
  readonly profileId: string
  readonly remoteSessionId: string
  readonly targetProjectId?: string | undefined
  readonly cwd: string
  readonly allowedCwds?: readonly string[] | undefined
  readonly hasMountedPaths?: boolean | undefined
  readonly managedProjectId?: string | null | undefined
  readonly requestedUpdatedAt?: number | null | undefined
}): Promise<{ readonly record: T.AcpHistorySessionItem; readonly updatedAt: number | null }> {
  const [stored, deletedKeys] = await Promise.all([
    input.storage.loadHistory(),
    input.storage.loadDeletedKeys(),
  ])
  const key = `${input.profileId}:${input.remoteSessionId}`
  const matched = deletedKeys.has(key)
    ? undefined
    : stored.find(
        item =>
          item.profileId === input.profileId && item.remoteSessionId === input.remoteSessionId,
      )
  if (!matched) throw new Error('仅支持恢复由 MyDSH 创建的 ACP 历史会话')
  const allowedSet = resolveAllowedCwdsSet(
    input.managedProjectId,
    input.hasMountedPaths,
    input.allowedCwds,
    input.cwd,
  )
  const owned = matchesHistoryOwnership(
    matched,
    input.targetProjectId ?? input.managedProjectId ?? '',
    input.managedProjectId ?? null,
    allowedSet,
  )
  if (!owned) throw new Error('该 ACP 历史会话不属于当前项目工作区')
  let updatedAt: number | null = matched.updatedAt > 0 ? matched.updatedAt : null
  const requested = input.requestedUpdatedAt
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    updatedAt = requested
  }
  return { record: matched, updatedAt }
}

function coalesceEventInQueue(
  queue: T.AcpSessionEvent[],
  head: number,
  event: T.AcpSessionEvent,
): boolean {
  if (queue.length <= head) return false
  const tailIndex = queue.length - 1
  const tail = queue[tailIndex]!
  if (
    tail.type === 'item-delta' &&
    event.type === 'item-delta' &&
    tail.id === event.id &&
    tail.kind === event.kind
  ) {
    queue[tailIndex] = { ...tail, delta: `${tail.delta}${event.delta}` }
    return true
  }
  if (
    tail.type === 'item-upsert' &&
    event.type === 'item-upsert' &&
    tail.item.id === event.item.id
  ) {
    queue[tailIndex] = event
    return true
  }
  if (tail.type === 'session' && event.type === 'session') {
    queue[tailIndex] = event
    return true
  }
  if (tail.type === 'queue-updated' && event.type === 'queue-updated') {
    queue[tailIndex] = event
    return true
  }
  return false
}

/** 在短暂快路径窗口内等待历史会话恢复完成；超时后提前返回并转入后台恢复，避免点击侧栏卡死。 */
export async function raceFastSessionOpen<TValue>(
  task: Promise<TValue>,
  windowMs: number,
  signal?: AbortSignal,
): Promise<{ readonly settled: true; readonly value: TValue } | { readonly settled: false }> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('恢复 ACP 会话已取消')
  }
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (cb: () => void): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = (): void => {
      finish(() =>
        reject(signal?.reason instanceof Error ? signal.reason : new Error('恢复 ACP 会话已取消')),
      )
    }
    const timer = setTimeout(() => {
      finish(() => resolve({ settled: false }))
    }, windowMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    void task.then(
      value => finish(() => resolve({ settled: true, value })),
      error => finish(() => reject(error)),
    )
  })
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

/** 列举指定项目与引擎下归属 MyDSH 的本地历史会话（兼容多路径与路径变更后的受管项目，按更新时间倒序）。 */
export async function listOwnedAcpSessions(input: {
  readonly storage: AcpStorage
  readonly profileId: string
  readonly request: T.AcpListSessionsRequest
  readonly target: ResolvedTrustedAcpTarget
}): Promise<T.AcpHistorySessionItem[]> {
  const { storage, profileId, request, target } = input
  const [localAll, deletedKeys] = await Promise.all([
    storage.loadHistory(),
    storage.loadDeletedKeys(),
  ])
  const allowedCwds = resolveAllowedCwdsSet(
    target.managedProjectId,
    target.hasMountedPaths,
    target.allowedCwds,
    target.cwd,
  )
  const resolvedProjectId = target.managedProjectId ?? request.projectId
  return localAll
    .filter(
      item =>
        item.profileId === profileId &&
        !deletedKeys.has(`${profileId}:${item.remoteSessionId}`) &&
        matchesHistoryOwnership(item, resolvedProjectId, target.managedProjectId, allowedCwds),
    )
    .map(item => {
      const matchedWorkspace = target.workspacesByCwd.get(normalizeComparableAcpPath(item.cwd))
      return {
        remoteSessionId: item.remoteSessionId,
        profileId: item.profileId,
        projectId: resolvedProjectId,
        workspaceId: matchedWorkspace ? matchedWorkspace.id : target.workspaceId,
        cwd: matchedWorkspace ? matchedWorkspace.path : target.cwd,
        ...(item.modelId !== undefined ? { modelId: item.modelId } : {}),
        ...(item.thoughtLevelId !== undefined ? { thoughtLevelId: item.thoughtLevelId } : {}),
        title: item.title,
        source: 'local' as const,
        updatedAt: item.updatedAt,
      }
    })
    .toSorted((left, right) => right.updatedAt - left.updatedAt)
}

/** 校验工作区目标并创建新的活动 ACP 会话（支持 0 路径空工作区与多路径附加挂载目录）。 */
export async function createOwnedAcpSession(input: {
  readonly request: {
    readonly profileId: string
    readonly projectId: string
    readonly workspaceId: string | null
    readonly enabledDomains: readonly T.AcpToolDomain[]
  }
  readonly findProfile: (profileId: string) => Promise<T.AcpEngineProfile>
  readonly resolveTarget: (
    projectId: string,
    workspaceId: string | null,
  ) => Promise<ResolvedTrustedAcpTarget>
  readonly startSession: (launch: LaunchAcpSessionInput) => Promise<T.AcpSessionSummary>
  readonly signal: AbortSignal
}): Promise<T.AcpSessionSummary> {
  const target = await input.resolveTarget(input.request.projectId, input.request.workspaceId)
  return input.startSession({
    profile: await input.findProfile(input.request.profileId),
    projectId: target.managedProjectId ?? input.request.projectId,
    workspaceId: target.workspaceId,
    cwd: target.cwd,
    additionalDirectories: target.additionalDirectories,
    enabledDomains: normalizeAcpDomains(input.request.enabledDomains),
    signal: input.signal,
  })
}

async function resolveReopenAcpDirectories(
  target: ResolvedTrustedAcpTarget,
  record: Pick<T.AcpHistorySessionItem, 'cwd' | 'sourceCwd'>,
): Promise<{
  readonly effectiveCwd: string
  readonly effectiveWorkspaceId: string | null
  readonly additionalDirectories: readonly string[]
  readonly fallbackCwd: string | null
}> {
  // 多路径项目中若该历史会话的原目录仍属于本项目且存在，则优先保留原目录与原工作区；否则平滑迁至项目当前有效目录。
  const recordedWorkspace = target.workspacesByCwd.get(normalizeComparableAcpPath(record.cwd))
  const canKeepRecorded =
    recordedWorkspace !== undefined && (await isExistingDirectory(recordedWorkspace.path))
  const effectiveCwd = canKeepRecorded ? recordedWorkspace.path : target.cwd
  const effectiveWorkspaceId = canKeepRecorded ? recordedWorkspace.id : target.workspaceId
  const effectiveKey = normalizeComparableAcpPath(effectiveCwd)
  const additionalDirectories = target.hasMountedPaths
    ? target.allowedCwds.filter(dir => normalizeComparableAcpPath(dir) !== effectiveKey)
    : []
  // 0 路径空挂载受管工作区严禁通过 fallbackCwd 把已卸载仓库重新暴露给外部引擎；
  // 已挂载项目或迁入 Work 的会话可按 sourceCwd/cwd 回退兼容按目录分桶索引历史的 CLI。
  const allowFallback = target.hasMountedPaths || target.managedProjectId === null
  const candidateFallback = record.sourceCwd ?? record.cwd
  const fallbackCwd =
    allowFallback &&
    normalizeComparableAcpPath(candidateFallback) !== effectiveKey &&
    (await isExistingDirectory(candidateFallback))
      ? candidateFallback
      : null
  return { effectiveCwd, effectiveWorkspaceId, additionalDirectories, fallbackCwd }
}

function inspectExistingOpenSession(
  sessions: Map<string, LiveAcpSessionClient>,
  profileId: string,
  remoteSessionId: string,
): {
  readonly reusable: T.AcpSessionSummary | null
  readonly staleErrorSessions: [string, LiveAcpSessionClient][]
} {
  const staleErrorSessions: [string, LiveAcpSessionClient][] = []
  for (const [sessionId, client] of sessions) {
    const summary = client.getSummary()
    if (summary.profileId !== profileId || summary.remoteSessionId !== remoteSessionId) continue
    if (summary.status === 'error') {
      staleErrorSessions.push([sessionId, client])
      continue
    }
    if (summary.status !== 'closed') return { reusable: summary, staleErrorSessions }
  }
  return { reusable: null, staleErrorSessions }
}

function scheduleHealedHistoryIfMoved(
  historyDebouncer: AcpHistoryDebouncer,
  record: T.AcpHistorySessionItem,
  opened: T.AcpSessionSummary,
): void {
  // 若旧历史记录绑定了已迁移/删除的 workspaceId 或目录，立即登记防抖落盘，
  // 防止非阻塞恢复尚未完成前关闭标签而丢掉自动修复结果。
  if (
    record.workspaceId !== opened.workspaceId ||
    normalizeComparableAcpPath(record.cwd) !== normalizeComparableAcpPath(opened.cwd) ||
    record.projectId !== opened.projectId
  ) {
    historyDebouncer.schedule(opened)
  }
}

/** 复用现有健康活动会话，或清理失效错误副本并按本地所有权索引恢复历史 ACP 会话。 */
export function openOwnedAcpSession(input: {
  readonly request: T.AcpOpenSessionRequest
  readonly sessions: Map<string, LiveAcpSessionClient>
  readonly openingSessions: Map<string, Promise<T.AcpSessionSummary>>
  readonly historyDebouncer: AcpHistoryDebouncer
  readonly storage: AcpStorage
  readonly findProfile: (profileId: string) => Promise<T.AcpEngineProfile>
  readonly resolveTarget: (
    projectId: string,
    workspaceId: string | null,
  ) => Promise<ResolvedTrustedAcpTarget>
  readonly startSession: (launch: LaunchAcpSessionInput) => Promise<T.AcpSessionSummary>
  readonly signal: AbortSignal
}): Promise<T.AcpSessionSummary> {
  const { request, sessions, openingSessions, historyDebouncer, storage } = input
  const openKey = `${request.profileId}:${request.remoteSessionId}`
  const inflight = openingSessions.get(openKey)
  if (inflight) return inflight
  const { reusable, staleErrorSessions } = inspectExistingOpenSession(
    sessions,
    request.profileId,
    request.remoteSessionId,
  )
  if (reusable) return Promise.resolve(reusable)
  const task = (async (): Promise<T.AcpSessionSummary> => {
    await Promise.allSettled(
      staleErrorSessions.map(([sessionId, client]) => {
        sessions.delete(sessionId)
        return client.close()
      }),
    )
    const profile = await input.findProfile(request.profileId)
    const target = await input.resolveTarget(request.projectId, request.workspaceId)
    const enabledDomains: readonly T.AcpToolDomain[] = normalizeAcpDomains(request.enabledDomains)
    await historyDebouncer.flush(openKey)
    const { record, updatedAt: initialUpdatedAt } = await resolveOwnedAcpHistoryEntry({
      storage,
      profileId: request.profileId,
      remoteSessionId: request.remoteSessionId,
      targetProjectId: target.managedProjectId ?? request.projectId,
      cwd: target.cwd,
      allowedCwds: target.allowedCwds,
      hasMountedPaths: target.hasMountedPaths,
      managedProjectId: target.managedProjectId,
      requestedUpdatedAt: request.updatedAt,
    })
    const dirs = await resolveReopenAcpDirectories(target, record)
    const opened = await input.startSession({
      profile,
      projectId: target.managedProjectId ?? request.projectId,
      workspaceId: dirs.effectiveWorkspaceId,
      cwd: dirs.effectiveCwd,
      additionalDirectories: dirs.additionalDirectories,
      fallbackCwd: dirs.fallbackCwd,
      enabledDomains,
      resumeRemoteSessionId: request.remoteSessionId,
      initialTitle: request.title ?? record.title,
      initialUpdatedAt,
      ...(record.modelId !== undefined ? { initialModelId: record.modelId } : {}),
      ...(record.thoughtLevelId !== undefined
        ? { initialThoughtLevelId: record.thoughtLevelId }
        : {}),
      nonBlocking: true,
      signal: input.signal,
    })
    scheduleHealedHistoryIfMoved(historyDebouncer, record, opened)
    return opened
  })().finally(() => {
    if (openingSessions.get(openKey) === task) openingSessions.delete(openKey)
  })
  openingSessions.set(openKey, task)
  return task
}

/** 关闭单个活动 ACP 会话并等待其历史摘要与本地快照刷盘，保留历史记录。 */
export async function closeOwnedAcpSession(input: {
  readonly sessionId: string
  readonly sessions: Map<string, LiveAcpSessionClient>
  readonly scheduleSnapshotSave: (client: LiveAcpSessionClient) => void
  readonly historyDebouncer: AcpHistoryDebouncer
  readonly snapshotDebouncer: AcpSnapshotDebouncer
}): Promise<void> {
  const { sessionId, sessions, scheduleSnapshotSave, historyDebouncer, snapshotDebouncer } = input
  const client = sessions.get(sessionId)
  if (!client) return
  const summary = client.getSummary()
  scheduleSnapshotSave(client)
  sessions.delete(sessionId)
  await client.close()
  const key = summary.remoteSessionId
    ? `${summary.profileId}:${summary.remoteSessionId}`
    : undefined
  await Promise.allSettled([historyDebouncer.flush(key), snapshotDebouncer.flush(key)])
}

/** 关闭指定引擎配置名下的全部活动 ACP 会话。 */
export async function closeAcpSessionsForProfile(
  sessions: Map<string, LiveAcpSessionClient>,
  profileId: string,
): Promise<void> {
  const related = [...sessions.entries()].filter(
    ([, client]) => client.getSummary().profileId === profileId,
  )
  await Promise.allSettled(
    related.map(async ([sessionId, client]) => {
      sessions.delete(sessionId)
      await client.close()
    }),
  )
}

/** 彻底删除一条归属 MyDSH 的活动或历史 ACP 会话，关闭活动连接并清理本地索引、快照与远端历史。 */
export async function deleteOwnedAcpSession(input: {
  readonly request: T.AcpDeleteSessionRequest
  readonly sessions: Map<string, LiveAcpSessionClient>
  readonly historyDebouncer: AcpHistoryDebouncer
  readonly snapshotDebouncer: AcpSnapshotDebouncer
  readonly snapshotStore: AcpSnapshotStore
  readonly storage: AcpStorage
}): Promise<void> {
  const { request, sessions, historyDebouncer, snapshotDebouncer, snapshotStore, storage } = input
  let resolvedRemoteId = request.remoteSessionId
  const matchingLive: [string, LiveAcpSessionClient][] = []
  for (const [id, client] of sessions) {
    const summary = client.getSummary()
    const matchedById = request.sessionId !== null && id === request.sessionId
    const matchedByRemote =
      resolvedRemoteId !== null &&
      summary.profileId === request.profileId &&
      summary.remoteSessionId === resolvedRemoteId
    if (matchedById || matchedByRemote) {
      if (!resolvedRemoteId && summary.remoteSessionId) resolvedRemoteId = summary.remoteSessionId
      matchingLive.push([id, client])
    }
  }
  await Promise.allSettled(
    matchingLive.map(async ([id, client]) => {
      sessions.delete(id)
      await client.close()
    }),
  )
  if (!resolvedRemoteId) return
  const hadPendingHistory = historyDebouncer.cancel(request.profileId, resolvedRemoteId)
  snapshotDebouncer.cancel(request.profileId, resolvedRemoteId)
  const ownedByMydsh =
    matchingLive.length > 0 ||
    hadPendingHistory ||
    (await storage.loadHistory()).some(
      item => item.profileId === request.profileId && item.remoteSessionId === resolvedRemoteId,
    )
  await Promise.all([
    storage.removeHistory(request.profileId, resolvedRemoteId),
    storage.recordDeleted(request.profileId, resolvedRemoteId),
    snapshotStore.remove(request.profileId, resolvedRemoteId),
  ])
  // 仅对确认归属 MyDSH 的会话执行远端清理，避免误删外部工具在同工作区产生的历史对话。
  if (ownedByMydsh) {
    const profiles = await storage.loadProfiles()
    const profile = profiles.find(item => item.id === request.profileId)
    if (profile) await deleteRemoteAcpSession(profile, resolvedRemoteId)
  }
}

/** 订阅单个活动 ACP 会话事件流：先发送首帧完整快照，再经 O(1) 有界队列转发并合并相邻高频事件。 */
export async function* streamAcpSessionEvents(
  client: LiveAcpSessionClient,
  signal: AbortSignal,
): AsyncIterable<T.AcpSessionEvent> {
  let queue: T.AcpSessionEvent[] = []
  let head = 0
  let wake: () => void = noop
  const unsubscribe = client.subscribe(event => {
    if (!coalesceEventInQueue(queue, head, event)) {
      if (queue.length - head >= 2_048) head += 1
      queue.push(event)
      if (head >= 512 && head * 2 >= queue.length) {
        queue = queue.slice(head)
        head = 0
      }
    }
    wake()
  })
  const onAbort = (): void => {
    wake()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    yield { type: 'snapshot', snapshot: client.getSnapshot() }
    while (!signal.aborted) {
      if (head < queue.length) {
        const next = queue[head]!
        head += 1
        if (head >= 256 && head === queue.length) {
          queue = []
          head = 0
        }
        yield next
        continue
      }
      if (client.isClosed()) return
      // oxlint-disable-next-line no-await-in-loop -- 事件流按序阻塞等待下一条实时推送，无法并发合并。
      await new Promise<void>(resolve => {
        wake = resolve
      })
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    unsubscribe()
  }
}
