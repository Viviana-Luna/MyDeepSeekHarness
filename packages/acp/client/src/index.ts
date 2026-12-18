/**
 * `@mydsh/acp` 后台服务入口：提供 `mydshAcp/*` Remote 接口，管理通用 ACP 引擎配置、
 * 动态探测、活动 ACP 会话、受控外围工具 MCP Bridge 注入与退出全量进程树清理。
 * 运行在后台 Runtime；由 `ctx.effect()` 持有所有子进程、租约与桥接 Agent 的最终释放责任。
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  AcpCreateSessionRequest,
  AcpDeleteSessionRequest,
  AcpEngineProfile,
  AcpHistorySessionItem,
  AcpImageAttachment,
  AcpListSessionsRequest,
  AcpOpenSessionRequest,
  AcpProbeResult,
  AcpRespondInteractionRequest,
  AcpRespondPermissionRequest,
  AcpSessionEvent,
  AcpSessionSummary,
  AcpStatusSnapshot,
  AcpUpdateQueueRequest,
  SaveAcpProfileRequest,
} from '../types.d.ts'
import type { LiveAcpSessionClient } from './client.ts'
import { AcpEnginePool } from './engine-pool.ts'
import { assertAcpPromptPayload } from './image-attachments.ts'
import { assertAcpQueueUpdateRequest } from './prompt-queue.ts'
import { getOptionalRuntimeService } from './mcp-injection.ts'
import { deleteRemoteAcpSession, probeAcpProfile } from './probe.ts'
import {
  AcpStorage,
  assertProfileId,
  BUILTIN_ANTIGRAVITY_ID,
  catalogFromProbeResult,
  catalogFromSessionSummary,
  hasLaunchConfigChanged,
  normalizeAcpDomains,
} from './profiles.ts'
import { clearExecutableProbeCache } from './process-runner.ts'
import {
  AcpHistoryDebouncer,
  buildAcpCatalogSignature,
  resolveOwnedAcpHistoryEntry,
  streamAcpSessionEvents,
} from './session-events.ts'
import {
  assertAcpSessionId,
  launchAcpSession,
  resolveTrustedAcpCwd,
  type LaunchAcpSessionInput,
} from './session-launcher.ts'
import { AcpSnapshotDebouncer, AcpSnapshotStore } from './session-snapshots.ts'
import { normalizeComparableAcpPath } from './update-normalizer.ts'

interface ConnectionSystemToken {
  readonly token: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshAcp: AcpService
    dshHomePath?: (...parts: string[]) => string
    mydshConfigPath?: (...parts: string[]) => string
  }
}

function resolveProfilesFile(ctx: Context): string {
  if (typeof ctx.mydshConfigPath === 'function') return ctx.mydshConfigPath('acp-profiles.json')
  if (typeof ctx.dshHomePath === 'function') {
    return join(dirname(ctx.dshHomePath()), 'config', 'acp-profiles.json')
  }
  return join(homedir(), '.mydsh/config/acp-profiles.json')
}

/** 面向桌面端的通用 ACP 会话编排与引擎配置服务。 */
export class AcpService extends TypertRemoteService {
  static inject = ['agents', 'workspaceRegistry']

  private readonly storage: AcpStorage
  private readonly historyDebouncer: AcpHistoryDebouncer
  private readonly snapshotStore: AcpSnapshotStore
  private readonly snapshotDebouncer: AcpSnapshotDebouncer
  private readonly enginePool = new AcpEnginePool()
  private readonly sessions = new Map<string, LiveAcpSessionClient>()
  private readonly openingSessions = new Map<string, Promise<AcpSessionSummary>>()
  private readonly probeCache = new Map<string, AcpProbeResult>()
  private readonly lastCatalogSignature = new Map<string, string>()
  private readonly lifetime = new AbortController()
  private mutations: Promise<void> = Promise.resolve()
  private materializedBridgePath: string | null = null

  /** 初始化私有数据目录并登记停用清理钩子。 */
  constructor(ctx: Context) {
    super(ctx, 'mydshAcp')
    const dataRoot =
      typeof ctx.dshHomePath === 'function'
        ? ctx.dshHomePath('acp')
        : join(homedir(), '.mydsh/data/acp')
    this.storage = new AcpStorage(dataRoot, {
      profilesFile: resolveProfilesFile(ctx),
      legacyProfilesFile: join(dataRoot, 'profiles.json'),
    })
    this.historyDebouncer = new AcpHistoryDebouncer(this.storage)
    this.snapshotStore = new AcpSnapshotStore(dataRoot)
    this.snapshotDebouncer = new AcpSnapshotDebouncer(this.snapshotStore)
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('ACP 服务已关闭'))
      await this.closeOwned()
    })
  }

  private authorize(windowToken: string): void {
    this.lifetime.signal.throwIfAborted()
    const expected = getOptionalRuntimeService<ConnectionSystemToken>(
      this.ctx,
      'mydshConnectionSystem',
    )?.token
    if (!expected || windowToken !== expected) {
      throw new Error('ACP 服务仅接受来自 MyDSH 主进程验证后的桌面调用')
    }
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    const task = this.mutations.then(work, work)
    this.mutations = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private async findProfile(profileId: string): Promise<AcpEngineProfile> {
    assertProfileId(profileId)
    const profiles = await this.storage.loadProfiles()
    const found = profiles.find(item => item.id === profileId)
    if (!found) throw new Error('指定的 ACP 引擎配置不存在')
    if (found.disabled) throw new Error(`ACP 引擎「${found.name}」已停用`)
    return found
  }

  private requireSession(sessionId: string): LiveAcpSessionClient {
    assertAcpSessionId(sessionId)
    const client = this.sessions.get(sessionId)
    if (!client) throw new Error('该 ACP 会话已关闭或不存在')
    return client
  }

  private handleSessionSummaryChanged(summary: AcpSessionSummary, hasUserActivity: boolean): void {
    const catalog = catalogFromSessionSummary(summary)
    if (catalog) {
      const signature = buildAcpCatalogSignature(catalog)
      if (this.lastCatalogSignature.get(catalog.profileId) !== signature) {
        this.lastCatalogSignature.set(catalog.profileId, signature)
        void this.storage.saveCatalog(catalog).catch(() => undefined)
      }
    }
    if (!summary.remoteSessionId || !hasUserActivity) return
    this.historyDebouncer.schedule(summary)
  }

  private scheduleSnapshotSave(client: LiveAcpSessionClient): void {
    const summary = client.getSummary()
    if (!summary.remoteSessionId) return
    this.snapshotDebouncer.schedule(summary.profileId, summary.remoteSessionId, () =>
      client.captureCachedSnapshot(),
    )
  }

  private startSessionInternal(input: LaunchAcpSessionInput): Promise<AcpSessionSummary> {
    return launchAcpSession(
      {
        ctx: this.ctx,
        enginePool: this.enginePool,
        snapshotStore: this.snapshotStore,
        sessions: this.sessions,
        lifetimeSignal: this.lifetime.signal,
        getCachedBridgePath: () => this.materializedBridgePath,
        setCachedBridgePath: path => {
          this.materializedBridgePath = path
        },
        onSummaryChanged: (summary, hasUserActivity) => {
          this.handleSessionSummaryChanged(summary, hasUserActivity)
        },
        onSnapshotDirty: target => this.scheduleSnapshotSave(target),
        onAuthFailure: profileId => {
          this.probeCache.delete(profileId)
        },
      },
      input,
    )
  }

  private async closeSessionsForProfile(profileId: string): Promise<void> {
    const related = [...this.sessions.entries()].filter(
      ([, client]) => client.getSummary().profileId === profileId,
    )
    await Promise.allSettled(
      related.map(async ([sessionId, client]) => {
        this.sessions.delete(sessionId)
        await client.close()
      }),
    )
  }

  private async closeOwned(): Promise<void> {
    this.openingSessions.clear()
    const active = [...this.sessions.values()]
    for (const client of active) this.scheduleSnapshotSave(client)
    this.sessions.clear()
    await Promise.allSettled(active.map(client => client.close()))
    await Promise.allSettled([this.historyDebouncer.flush(), this.snapshotDebouncer.flush()])
    await this.enginePool.disposeAll()
  }

  private async assertEnabled(): Promise<void> {
    if (!(await this.storage.loadEnabled())) {
      throw new Error('ACP 外部代理已停用，请在插件面板中重新启用')
    }
  }

  /** 返回当前是否存在正在执行轮次的活动 ACP 会话（供运行时忙闲门禁统一查询）。 */
  hasRunningSessions(): boolean {
    for (const client of this.sessions.values()) {
      const status = client.getSummary().status
      if (status === 'running' || status === 'starting') return true
    }
    return false
  }

  /** 读取当前所有 ACP 引擎配置、启用状态、探测缓存、目录缓存、本地历史索引与活动会话列表。 */
  @Remote
  async status(windowToken: string): Promise<AcpStatusSnapshot> {
    this.authorize(windowToken)
    const [{ enabled, profiles }, catalogs, localHistory, deletedKeys] = await Promise.all([
      this.storage.loadProfilesSnapshot(),
      this.storage.loadCatalogs(),
      this.storage.loadHistory(),
      this.storage.loadDeletedKeys(),
    ])
    const history = localHistory
      .filter(item => !deletedKeys.has(`${item.profileId}:${item.remoteSessionId}`))
      .toSorted((left, right) => right.updatedAt - left.updatedAt)
    return {
      enabled,
      profiles,
      probes: profiles
        .map(profile => this.probeCache.get(profile.id))
        .filter((item): item is AcpProbeResult => item !== undefined),
      catalogs,
      history,
      sessions: [...this.sessions.values()].map(client => client.getSummary()),
    }
  }

  /** 启用或停用内置 ACP 功能；停用时立即关闭全部活动会话、子进程树与外围能力租约。 */
  @Remote
  async setEnabled(windowToken: string, enabled: boolean): Promise<boolean> {
    this.authorize(windowToken)
    if (typeof enabled !== 'boolean') throw new Error('ACP 启用开关参数无效')
    return this.mutate(async () => {
      await this.storage.saveEnabled(enabled)
      if (!enabled) await this.closeOwned()
      return enabled
    })
  }

  /** 对指定引擎执行本机动态探测与 `initialize` 握手，并刷新探测缓存。 */
  @Remote
  async probeProfile(
    windowToken: string,
    profileId: string,
    signal: AbortSignal,
  ): Promise<AcpProbeResult> {
    this.authorize(windowToken)
    await this.assertEnabled()
    assertProfileId(profileId)
    clearExecutableProbeCache()
    const profiles = await this.storage.loadProfiles()
    const profile = profiles.find(item => item.id === profileId)
    if (!profile) throw new Error('指定的 ACP 引擎配置不存在')
    const cwd = this.ctx.workspaceRegistry.list()[0]?.path ?? homedir()
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    const result = await probeAcpProfile(profile, cwd, combined, this.enginePool)
    this.probeCache.set(profile.id, result)
    const catalog = catalogFromProbeResult(result)
    if (catalog) await this.storage.saveCatalog(catalog).catch(() => undefined)
    return result
  }

  /** 新增或更新一条 ACP 引擎配置（内置 Antigravity 不可改名，允许调整路径与默认工具域）。 */
  @Remote
  async saveProfile(
    windowToken: string,
    request: SaveAcpProfileRequest,
  ): Promise<AcpEngineProfile> {
    this.authorize(windowToken)
    return this.mutate(async () => {
      const before = request.id
        ? (await this.storage.loadProfiles()).find(item => item.id === request.id)
        : undefined
      const saved = await this.storage.saveProfile(request)
      const launchChanged = hasLaunchConfigChanged(before, saved)
      if (launchChanged || saved.disabled) {
        if (launchChanged) this.probeCache.delete(saved.id)
        await this.closeSessionsForProfile(saved.id)
        await this.enginePool.disposeProfile(saved.id)
      }
      return saved
    })
  }

  /** 删除指定自定义 ACP 引擎配置，并先关闭该引擎下的活动会话。 */
  @Remote
  async removeProfile(windowToken: string, id: string, revision: number): Promise<boolean> {
    this.authorize(windowToken)
    return this.mutate(async () => {
      assertProfileId(id)
      if (id === BUILTIN_ANTIGRAVITY_ID) {
        throw new Error('内置 Antigravity 预设不可删除')
      }
      await this.closeSessionsForProfile(id)
      await this.enginePool.disposeProfile(id)
      await this.storage.removeProfile(id, revision)
      this.probeCache.delete(id)
      return true
    })
  }

  /** 读取指定项目与引擎下由 MyDSH 自己记录的本地 ACP 历史会话，不拉取外部引擎的 `session/list`。 */
  @Remote
  async listSessions(
    windowToken: string,
    request: AcpListSessionsRequest,
    signal: AbortSignal,
  ): Promise<AcpHistorySessionItem[]> {
    this.authorize(windowToken)
    signal.throwIfAborted()
    if (!(await this.storage.loadEnabled())) return []
    await this.historyDebouncer.flush()
    const profile = await this.findProfile(request.profileId)
    const cwd = await resolveTrustedAcpCwd(this.ctx, request.projectId, request.workspaceId)
    const [localAll, deletedKeys] = await Promise.all([
      this.storage.loadHistory(),
      this.storage.loadDeletedKeys(),
    ])
    const normalizedCwd = normalizeComparableAcpPath(cwd)
    return localAll
      .filter(
        item =>
          item.profileId === profile.id &&
          normalizeComparableAcpPath(item.cwd) === normalizedCwd &&
          !deletedKeys.has(`${profile.id}:${item.remoteSessionId}`),
      )
      .map(item => ({
        remoteSessionId: item.remoteSessionId,
        profileId: item.profileId,
        projectId: request.projectId,
        workspaceId: request.workspaceId,
        cwd,
        title: item.title,
        source: 'local' as const,
        updatedAt: item.updatedAt,
      }))
      .toSorted((left, right) => right.updatedAt - left.updatedAt)
  }

  /** 按选定引擎、项目工作区与外围工具域创建新的活动 ACP 会话。 */
  @Remote
  async createSession(
    windowToken: string,
    request: AcpCreateSessionRequest,
    signal: AbortSignal,
  ): Promise<AcpSessionSummary> {
    this.authorize(windowToken)
    await this.assertEnabled()
    const profile = await this.findProfile(request.profileId)
    const cwd = await resolveTrustedAcpCwd(this.ctx, request.projectId, request.workspaceId)
    const enabledDomains = normalizeAcpDomains(request.enabledDomains)
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    return this.startSessionInternal({
      profile,
      projectId: request.projectId,
      workspaceId: request.workspaceId,
      cwd,
      enabledDomains,
      signal: combined,
    })
  }

  /** 复用已打开的活动 ACP 会话，或通过 `session/load` 恢复历史会话。 */
  @Remote
  async openSession(
    windowToken: string,
    request: AcpOpenSessionRequest,
    signal: AbortSignal,
  ): Promise<AcpSessionSummary> {
    this.authorize(windowToken)
    await this.assertEnabled()
    const openKey = `${request.profileId}:${request.remoteSessionId}`
    const inflight = this.openingSessions.get(openKey)
    if (inflight) return inflight
    const staleErrorSessions: [string, LiveAcpSessionClient][] = []
    for (const [sessionId, client] of this.sessions) {
      const summary = client.getSummary()
      if (
        summary.profileId !== request.profileId ||
        summary.remoteSessionId !== request.remoteSessionId
      ) {
        continue
      }
      if (summary.status === 'error') {
        staleErrorSessions.push([sessionId, client])
        continue
      }
      if (summary.status !== 'closed') return summary
    }
    const task = (async (): Promise<AcpSessionSummary> => {
      await Promise.allSettled(
        staleErrorSessions.map(([sessionId, client]) => {
          this.sessions.delete(sessionId)
          return client.close()
        }),
      )
      const profile = await this.findProfile(request.profileId)
      const cwd = await resolveTrustedAcpCwd(this.ctx, request.projectId, request.workspaceId)
      const enabledDomains = normalizeAcpDomains(request.enabledDomains)
      const combined = AbortSignal.any([signal, this.lifetime.signal])
      await this.historyDebouncer.flush(openKey)
      // 仅允许恢复由 MyDSH 创建并登记在本地索引中的历史会话，阻断误加载外部工具会话。
      const { record, updatedAt: initialUpdatedAt } = await resolveOwnedAcpHistoryEntry({
        storage: this.storage,
        profileId: request.profileId,
        remoteSessionId: request.remoteSessionId,
        cwd,
        requestedUpdatedAt: request.updatedAt,
      })
      return this.startSessionInternal({
        profile,
        projectId: request.projectId,
        workspaceId: request.workspaceId,
        cwd,
        enabledDomains,
        resumeRemoteSessionId: request.remoteSessionId,
        initialTitle: request.title ?? record.title,
        initialUpdatedAt,
        nonBlocking: true,
        signal: combined,
      })
    })().finally(() => {
      if (this.openingSessions.get(openKey) === task) this.openingSessions.delete(openKey)
    })
    this.openingSessions.set(openKey, task)
    return task
  }

  /** 向指定活动 ACP 会话发送或排队用户文本提示与可选图片附件。 */
  @Remote
  prompt(
    windowToken: string,
    sessionId: string,
    text: string,
    images?: AcpImageAttachment[],
  ): boolean {
    this.authorize(windowToken)
    const normalizedImages = assertAcpPromptPayload(text, images)
    const client = this.requireSession(sessionId)
    client.assertCanAcceptPrompt()
    // 异步驱动或入队 prompt 轮次，流式输出与结算经 `mydshAcp/events` 推送，不阻塞单次 RPC 窗口。
    void client.prompt(text, normalizedImages, false).catch(() => undefined)
    return true
  }

  /** 插队发送用户提示词：中止当前正在运行的轮次并立即执行本条消息。 */
  @Remote
  steerPrompt(
    windowToken: string,
    sessionId: string,
    text: string,
    images?: AcpImageAttachment[],
  ): boolean {
    this.authorize(windowToken)
    const normalizedImages = assertAcpPromptPayload(text, images)
    const client = this.requireSession(sessionId)
    client.assertCanAcceptPrompt()
    void client.prompt(text, normalizedImages, true).catch(() => undefined)
    return true
  }

  /** 对指定活动 ACP 会话的待发队列单条项目执行移除、编辑或插队发送。 */
  @Remote
  updateQueue(windowToken: string, request: AcpUpdateQueueRequest): boolean {
    this.authorize(windowToken)
    const parsed = assertAcpQueueUpdateRequest(request)
    return this.requireSession(parsed.sessionId).updateQueue(
      parsed.action,
      parsed.itemId,
      parsed.text,
    )
  }

  /** 中止指定活动 ACP 会话当前正在运行的轮次。 */
  @Remote
  cancel(windowToken: string, sessionId: string): boolean {
    this.authorize(windowToken)
    this.requireSession(sessionId).cancel()
    return true
  }

  /** 答复指定 ACP 会话的引擎权限审批请求。 */
  @Remote
  respondPermission(windowToken: string, request: AcpRespondPermissionRequest): boolean {
    this.authorize(windowToken)
    return this.requireSession(request.sessionId).respondPermission(
      request.requestId,
      request.optionId,
    )
  }

  /** 答复由数据库、SSH、浏览器或 Computer Use 转发至 ACP 浮岛的确认卡请求。 */
  @Remote
  respondInteraction(windowToken: string, request: AcpRespondInteractionRequest): boolean {
    this.authorize(windowToken)
    return this.requireSession(request.sessionId).respondInteraction(
      request.interactionId,
      request.cancelled,
      request.answers,
    )
  }

  /** 切换指定活动 ACP 会话的模型。 */
  @Remote
  async setModel(
    windowToken: string,
    sessionId: string,
    modelId: string,
  ): Promise<AcpSessionSummary> {
    this.authorize(windowToken)
    return this.requireSession(sessionId).setModel(modelId)
  }

  /** 切换指定活动 ACP 会话的模型推理强度。 */
  @Remote
  async setThoughtLevel(
    windowToken: string,
    sessionId: string,
    thoughtLevelId: string,
  ): Promise<AcpSessionSummary> {
    this.authorize(windowToken)
    return this.requireSession(sessionId).setThoughtLevel(thoughtLevelId)
  }

  /** 切换指定活动 ACP 会话的操作模式。 */
  @Remote
  async setMode(
    windowToken: string,
    sessionId: string,
    modeId: string,
  ): Promise<AcpSessionSummary> {
    this.authorize(windowToken)
    return this.requireSession(sessionId).setMode(modeId)
  }

  /** 开关指定活动 ACP 会话的客户端 Turbo 自动放行模式。 */
  @Remote
  async setTurbo(
    windowToken: string,
    sessionId: string,
    enabled: boolean,
  ): Promise<AcpSessionSummary> {
    this.authorize(windowToken)
    if (typeof enabled !== 'boolean') throw new Error('ACP Turbo 开关参数无效')
    return this.requireSession(sessionId).setTurbo(enabled)
  }

  /** 关闭单个 ACP 会话标签并释放其会话级租约与连接授权（保留历史记录与本地快照缓存）。 */
  @Remote
  async closeSession(windowToken: string, sessionId: string): Promise<boolean> {
    this.authorize(windowToken)
    assertAcpSessionId(sessionId)
    const client = this.sessions.get(sessionId)
    if (!client) return true
    const summary = client.getSummary()
    this.scheduleSnapshotSave(client)
    this.sessions.delete(sessionId)
    await client.close()
    const key = summary.remoteSessionId
      ? `${summary.profileId}:${summary.remoteSessionId}`
      : undefined
    await Promise.allSettled([this.historyDebouncer.flush(key), this.snapshotDebouncer.flush(key)])
    return true
  }

  /** 彻底删除一条活动或历史 ACP 会话：关闭活动实例、移除本地记录并清理远端引擎历史。 */
  @Remote
  async deleteSession(windowToken: string, request: AcpDeleteSessionRequest): Promise<boolean> {
    this.authorize(windowToken)
    assertProfileId(request.profileId)
    if (request.sessionId !== null) assertAcpSessionId(request.sessionId)
    let resolvedRemoteId = request.remoteSessionId
    const matchingLive: [string, LiveAcpSessionClient][] = []
    for (const [id, client] of this.sessions) {
      const summary = client.getSummary()
      const matchedById = request.sessionId !== null && id === request.sessionId
      const matchedByRemote =
        resolvedRemoteId !== null &&
        summary.profileId === request.profileId &&
        summary.remoteSessionId === resolvedRemoteId
      if (matchedById || matchedByRemote) {
        if (!resolvedRemoteId && summary.remoteSessionId) {
          resolvedRemoteId = summary.remoteSessionId
        }
        matchingLive.push([id, client])
      }
    }
    await Promise.allSettled(
      matchingLive.map(async ([id, client]) => {
        this.sessions.delete(id)
        await client.close()
      }),
    )
    if (resolvedRemoteId) {
      const hadPendingHistory = this.historyDebouncer.cancel(request.profileId, resolvedRemoteId)
      this.snapshotDebouncer.cancel(request.profileId, resolvedRemoteId)
      const ownedByMydsh =
        matchingLive.length > 0 ||
        hadPendingHistory ||
        (await this.storage.loadHistory()).some(
          item => item.profileId === request.profileId && item.remoteSessionId === resolvedRemoteId,
        )
      await Promise.all([
        this.storage.removeHistory(request.profileId, resolvedRemoteId),
        this.storage.recordDeleted(request.profileId, resolvedRemoteId),
        this.snapshotStore.remove(request.profileId, resolvedRemoteId),
      ])
      // 仅对确认归属 MyDSH 的会话执行远端清理，避免误删外部工具在同工作区产生的历史对话。
      if (ownedByMydsh) {
        const profiles = await this.storage.loadProfiles()
        const profile = profiles.find(item => item.id === request.profileId)
        if (profile) await deleteRemoteAcpSession(profile, resolvedRemoteId)
      }
    }
    return true
  }

  /** 停止当前窗口名下的全部 ACP 会话与子进程树。 */
  @Remote
  async closeAll(windowToken: string): Promise<boolean> {
    this.authorize(windowToken)
    await this.closeOwned()
    return true
  }

  /** 订阅单个活动 ACP 会话的事件流（首帧完整快照 + 后续增量，有界队列防背压 OOM）。 */
  @Remote({ mode: 'stream' })
  events(
    windowToken: string,
    sessionId: string,
    signal: AbortSignal,
  ): AsyncIterable<AcpSessionEvent> {
    this.authorize(windowToken)
    return streamAcpSessionEvents(this.requireSession(sessionId), signal)
  }
}

/** Cordis 插件标识。 */
export const name = 'mydsh-acp'

/** 宿主依赖服务（`mydshCliBridge`、`mydshConnectionSystem` 按需读取，方便隔离单测）。 */
export const inject = ['agents', 'workspaceRegistry']

/** 挂载 MyDSH 内置通用 ACP 客户端服务。 */
export function apply(ctx: Context): void {
  ctx.plugin(AcpService)
}
