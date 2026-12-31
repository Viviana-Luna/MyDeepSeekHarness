/**
 * ACP 会话只读目录与时间轴读取辅助模块：供跨引擎会话引用与交接服务复用。
 * 运行在后台 Runtime；仅读取内存活动会话、本地历史索引与时间轴快照缓存，不启动任何外部进程。
 */
import type {
  AcpAuthResult,
  AcpEngineProfile,
  AcpFileAttachment,
  AcpFolderAttachment,
  AcpImageAttachment,
  AcpLogoutResult,
  AcpProbeResult,
  AcpReadableSessionData,
  AcpReadableSessionSummary,
  AcpReadableSessionTarget,
  AcpStatusSnapshot,
  SaveAcpProfileRequest,
} from '../types.d.ts'
export type { AcpReadableSessionData, AcpReadableSessionSummary, AcpReadableSessionTarget }
import type { AcpAuthCoordinator } from './auth-ops.ts'
import type { LiveAcpSessionClient } from './client.ts'
import type { AcpEnginePool } from './engine-pool.ts'
import { assertAcpPromptPayload } from './image-attachments.ts'
import { probeAcpProfile } from './probe.ts'
import {
  assertProfileId,
  BUILTIN_ANTIGRAVITY_ID,
  catalogFromProbeResult,
  catalogFromSessionSummary,
  hasLaunchConfigChanged,
  type AcpStorage,
} from './profiles.ts'
import type { AcpAccountQuotaCache } from './quota.ts'
import { buildAcpCatalogSignature, type AcpHistoryDebouncer } from './session-events.ts'
import type { AcpSnapshotStore } from './session-snapshots.ts'
import type { AcpSessionSummary } from '../types.d.ts'

/** 校验活动 ACP 会话的提示词与附件载荷并异步派发普通或插队轮次。 */
export function dispatchOwnedAcpPrompt(input: {
  readonly client: LiveAcpSessionClient
  readonly text: string
  readonly images?: AcpImageAttachment[] | undefined
  readonly files?: AcpFileAttachment[] | undefined
  readonly folders?: AcpFolderAttachment[] | undefined
  readonly steer: boolean
}): boolean {
  const { images, files, folders } = assertAcpPromptPayload(
    input.text,
    input.images,
    input.files,
    input.folders,
  )
  input.client.assertCanAcceptPrompt()
  // 异步驱动或入队 prompt 轮次，流式输出与结算经 `mydshAcp/events` 推送，不阻塞单次 RPC 窗口。
  void input.client
    .prompt(input.text, images, input.steer, { files, folders })
    .catch(() => undefined)
  return true
}

/** 探测指定 ACP 引擎配置并刷新探测与能力目录缓存。 */
export async function probeAndCacheAcpProfile(options: {
  readonly profile: AcpEngineProfile
  readonly cwd: string
  readonly signal: AbortSignal
  readonly enginePool: AcpEnginePool
  readonly probeCache: Map<string, AcpProbeResult>
  readonly storage: AcpStorage
}): Promise<AcpProbeResult> {
  const result = await probeAcpProfile(
    options.profile,
    options.cwd,
    options.signal,
    options.enginePool,
  )
  options.probeCache.set(options.profile.id, result)
  const catalog = catalogFromProbeResult(result)
  if (catalog) await options.storage.saveCatalog(catalog).catch(() => undefined)
  return result
}

/** 同步会话摘要变更对应的能力目录缓存与本地历史索引写入计划。 */
export function syncAcpSessionSummaryPersistence(options: {
  readonly summary: AcpSessionSummary
  readonly hasUserActivity: boolean
  readonly lastCatalogSignature: Map<string, string>
  readonly storage: AcpStorage
  readonly historyDebouncer: AcpHistoryDebouncer
}): void {
  const catalog = catalogFromSessionSummary(options.summary)
  if (catalog) {
    const signature = buildAcpCatalogSignature(catalog)
    if (options.lastCatalogSignature.get(catalog.profileId) !== signature) {
      options.lastCatalogSignature.set(catalog.profileId, signature)
      void options.storage.saveCatalog(catalog).catch(() => undefined)
    }
  }
  if (options.summary.remoteSessionId && options.hasUserActivity) {
    options.historyDebouncer.schedule(options.summary)
  }
}

/** 保存 ACP 引擎配置并在启动参数变动或停用时回收缓存与关联会话。 */
export async function saveOwnedAcpProfile(options: {
  readonly request: SaveAcpProfileRequest
  readonly storage: AcpStorage
  readonly probeCache: Map<string, AcpProbeResult>
  readonly quotaCache: AcpAccountQuotaCache
  readonly enginePool: AcpEnginePool
  readonly closeProfileSessions: (profileId: string) => Promise<void>
}): Promise<AcpEngineProfile> {
  const { request, storage, probeCache, quotaCache, enginePool, closeProfileSessions } = options
  const before = request.id
    ? (await storage.loadProfiles()).find(item => item.id === request.id)
    : undefined
  const saved = await storage.saveProfile(request)
  const launchChanged = hasLaunchConfigChanged(before, saved)
  if (launchChanged || saved.disabled) {
    if (launchChanged) {
      probeCache.delete(saved.id)
      quotaCache.invalidate(saved.id)
    }
    await closeProfileSessions(saved.id)
    await enginePool.disposeProfile(saved.id)
  }
  return saved
}

/** 删除自定义 ACP 引擎配置并回收关联会话与探测/额度缓存。 */
export async function removeOwnedAcpProfile(options: {
  readonly id: string
  readonly revision: number
  readonly storage: AcpStorage
  readonly probeCache: Map<string, AcpProbeResult>
  readonly quotaCache: AcpAccountQuotaCache
  readonly enginePool: AcpEnginePool
  readonly closeProfileSessions: (profileId: string) => Promise<void>
}): Promise<boolean> {
  const { id, revision, storage, probeCache, quotaCache, enginePool, closeProfileSessions } =
    options
  assertProfileId(id)
  if (id === BUILTIN_ANTIGRAVITY_ID) {
    throw new Error('内置 Antigravity 预设不可删除')
  }
  await closeProfileSessions(id)
  await enginePool.disposeProfile(id)
  await storage.removeProfile(id, revision)
  probeCache.delete(id)
  quotaCache.invalidate(id)
  return true
}

/** 执行 ACP 引擎协议登录并在成功后刷新探测缓存、通知该引擎下全部活动会话恢复。 */
export function authenticateOwnedAcpProfile(options: {
  readonly auth: AcpAuthCoordinator
  readonly profile: AcpEngineProfile
  readonly methodId: string | null
  readonly cwd: string
  readonly enginePool: AcpEnginePool
  readonly lifetimeSignal: AbortSignal
  readonly callerSignal: AbortSignal
  readonly quotaCache: AcpAccountQuotaCache
  readonly sessions: ReadonlyMap<string, LiveAcpSessionClient>
  readonly probeAndCache: (
    profile: AcpEngineProfile,
    signal: AbortSignal,
  ) => Promise<AcpProbeResult>
}): Promise<AcpAuthResult> {
  const { auth, profile, methodId, cwd, enginePool, lifetimeSignal, callerSignal } = options
  return auth.authenticate({
    profile,
    methodId,
    cwd,
    enginePool,
    lifetimeSignal,
    callerSignal,
    probeAfterAuth: probeSignal => {
      options.quotaCache.invalidate(profile.id)
      return options.probeAndCache(profile, probeSignal)
    },
    onAuthenticated: () => {
      for (const client of options.sessions.values()) {
        if (client.getSummary().profileId === profile.id) client.notifyReauthenticated()
      }
    },
  })
}

/** 执行 ACP 引擎协议退出登录并清理该引擎的会话与探测/额度缓存。 */
export function logoutOwnedAcpProfile(options: {
  readonly auth: AcpAuthCoordinator
  readonly profile: AcpEngineProfile
  readonly cwd: string
  readonly enginePool: AcpEnginePool
  readonly lifetimeSignal: AbortSignal
  readonly callerSignal: AbortSignal
  readonly probeCache: Map<string, AcpProbeResult>
  readonly quotaCache: AcpAccountQuotaCache
  readonly closeProfileSessions: () => Promise<void>
  readonly probeAndCache: (
    profile: AcpEngineProfile,
    signal: AbortSignal,
  ) => Promise<AcpProbeResult>
}): Promise<AcpLogoutResult> {
  const { auth, profile, cwd, enginePool, lifetimeSignal, callerSignal } = options
  return auth.logout({
    profile,
    cwd,
    enginePool,
    lifetimeSignal,
    callerSignal,
    closeProfileSessions: options.closeProfileSessions,
    probeAfterLogout: probeSignal => {
      options.probeCache.delete(profile.id)
      options.quotaCache.invalidate(profile.id)
      return options.probeAndCache(profile, probeSignal)
    },
  })
}

/** 聚合 ACP 引擎配置、探测缓存、额度缓存、去重本地历史与活动会话快照。 */
export async function loadAcpStatusSnapshot(options: {
  readonly storage: AcpStorage
  readonly probeCache: ReadonlyMap<string, AcpProbeResult>
  readonly quotaCache: AcpAccountQuotaCache
  readonly sessions: ReadonlyMap<string, LiveAcpSessionClient>
}): Promise<AcpStatusSnapshot> {
  const { storage, probeCache, quotaCache, sessions } = options
  const [{ enabled, profiles }, catalogs, localHistory, deletedKeys] = await Promise.all([
    storage.loadProfilesSnapshot(),
    storage.loadCatalogs(),
    storage.loadHistory(),
    storage.loadDeletedKeys(),
  ])
  const history = localHistory
    .filter(item => !deletedKeys.has(`${item.profileId}:${item.remoteSessionId}`))
    .toSorted((left, right) => right.updatedAt - left.updatedAt)
  return {
    enabled,
    profiles,
    probes: profiles
      .map(profile => probeCache.get(profile.id))
      .filter((item): item is AcpProbeResult => item !== undefined),
    catalogs,
    quotas: quotaCache.listCached(profiles.map(profile => profile.id)),
    history,
    sessions: [...sessions.values()].map(client => client.getSummary()),
  }
}

/** 统一关闭并清理 ACP 服务名下全部活动会话、安装/登录任务、防抖落盘器与引擎连接池。 */
export async function disposeOwnedAcpResources(options: {
  readonly cancelPendingTasks: () => void
  readonly openingSessions: Map<string, unknown>
  readonly sessions: Map<string, LiveAcpSessionClient>
  readonly scheduleSnapshotSave: (client: LiveAcpSessionClient) => void
  readonly flushHistory: () => Promise<void>
  readonly flushSnapshots: () => Promise<void>
  readonly disposeEnginePool: () => Promise<void>
}): Promise<void> {
  options.cancelPendingTasks()
  options.openingSessions.clear()
  const active = [...options.sessions.values()]
  for (const client of active) options.scheduleSnapshotSave(client)
  options.sessions.clear()
  await Promise.allSettled(active.map(client => client.close()))
  await Promise.allSettled([options.flushHistory(), options.flushSnapshots()])
  await options.disposeEnginePool()
}

/** 汇总所有内存活动 ACP 会话与本地落盘历史条目，按最近活跃时间倒序去重返回。 */
export async function listReadableAcpSessions(options: {
  readonly sessions: ReadonlyMap<string, LiveAcpSessionClient>
  readonly storage: AcpStorage
}): Promise<AcpReadableSessionSummary[]> {
  const { sessions, storage } = options
  const profiles = await storage.loadProfiles().catch(() => [])
  const profileNameById = new Map(profiles.map(item => [item.id, item.name]))
  const results: AcpReadableSessionSummary[] = []
  const seenRemoteKeys = new Set<string>()

  for (const client of sessions.values()) {
    const summary = client.getSummary()
    const remoteId = summary.remoteSessionId
    const refId = remoteId ? `acp:${summary.profileId}:${remoteId}` : `acp-live:${summary.id}`
    if (remoteId) seenRemoteKeys.add(`${summary.profileId}:${remoteId}`)
    results.push({
      refId,
      liveId: summary.id,
      profileId: summary.profileId,
      profileName: summary.profileName,
      remoteSessionId: remoteId,
      title: summary.title,
      cwd: summary.cwd,
      updatedAt: summary.updatedAt,
    })
  }

  const history = await storage.loadHistory().catch(() => [])
  for (const item of history) {
    const key = `${item.profileId}:${item.remoteSessionId}`
    if (seenRemoteKeys.has(key)) continue
    seenRemoteKeys.add(key)
    results.push({
      refId: `acp:${item.profileId}:${item.remoteSessionId}`,
      profileId: item.profileId,
      profileName: profileNameById.get(item.profileId) ?? item.profileId,
      remoteSessionId: item.remoteSessionId,
      title: item.title,
      cwd: item.cwd,
      updatedAt: item.updatedAt,
    })
  }

  return results.toSorted((left, right) => right.updatedAt - left.updatedAt)
}

/** 根据活动 ID 或 `(profileId, remoteSessionId)` 读取本地 ACP 时间轴快照。 */
export async function readReadableAcpSession(
  options: {
    readonly sessions: ReadonlyMap<string, LiveAcpSessionClient>
    readonly storage: AcpStorage
    readonly snapshotStore: AcpSnapshotStore
  },
  target:
    | { readonly kind: 'acp-live'; readonly liveSessionId: string }
    | { readonly kind: 'acp'; readonly profileId: string; readonly remoteSessionId: string },
): Promise<AcpReadableSessionData | null> {
  const { sessions, storage, snapshotStore } = options
  if (target.kind === 'acp-live') {
    const live = sessions.get(target.liveSessionId)
    if (!live) return null
    const summary = live.getSummary()
    const snapshot = live.getSnapshot()
    const refId = summary.remoteSessionId
      ? `acp:${summary.profileId}:${summary.remoteSessionId}`
      : `acp-live:${summary.id}`
    return {
      refId,
      title: summary.title,
      cwd: summary.cwd,
      profileName: summary.profileName,
      updatedAt: summary.updatedAt,
      timeline: snapshot.timeline,
    }
  }

  for (const client of sessions.values()) {
    const summary = client.getSummary()
    if (
      summary.profileId === target.profileId &&
      summary.remoteSessionId === target.remoteSessionId
    ) {
      const snapshot = client.getSnapshot()
      return {
        refId: `acp:${target.profileId}:${target.remoteSessionId}`,
        title: summary.title,
        cwd: summary.cwd,
        profileName: summary.profileName,
        updatedAt: summary.updatedAt,
        timeline: snapshot.timeline,
      }
    }
  }

  const [cached, history, profiles] = await Promise.all([
    snapshotStore.load(target.profileId, target.remoteSessionId),
    storage.loadHistory().catch(() => []),
    storage.loadProfiles().catch(() => []),
  ])
  const historyMeta = history.find(
    item => item.profileId === target.profileId && item.remoteSessionId === target.remoteSessionId,
  )
  if (!cached && !historyMeta) return null
  const profileName = profiles.find(item => item.id === target.profileId)?.name ?? target.profileId
  return {
    refId: `acp:${target.profileId}:${target.remoteSessionId}`,
    title: cached?.title ?? historyMeta?.title ?? target.remoteSessionId,
    cwd: historyMeta?.cwd ?? '',
    profileName,
    updatedAt: cached?.updatedAt ?? historyMeta?.updatedAt ?? 0,
    timeline: cached?.timeline ?? [],
  }
}
