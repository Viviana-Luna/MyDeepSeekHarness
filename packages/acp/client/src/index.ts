/**
 * `@mydsh/acp` 后台服务入口：提供 `mydshAcp/*` Remote 接口，管理通用 ACP 引擎配置、
 * 动态探测、活动 ACP 会话、受控外围工具 MCP Bridge 注入与退出全量进程树清理。
 * 运行在后台 Runtime；由 `ctx.effect()` 持有所有子进程、租约与桥接 Agent 的最终释放责任。
 */
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  AcpAccountQuotaSnapshot,
  AcpAuthResult,
  AcpCreateSessionRequest,
  AcpDeleteSessionRequest,
  AcpEngineProfile,
  AcpHistorySessionItem,
  AcpImageAttachment,
  AcpInstallBuiltinResult,
  AcpListSessionsRequest,
  AcpLogoutResult,
  AcpOpenSessionRequest,
  AcpProbeResult,
  AcpQueuedPromptPayload,
  AcpReadQueueItemRequest,
  AcpRespondInteractionRequest,
  AcpRespondPermissionRequest,
  AcpSessionEvent,
  AcpSessionSummary,
  AcpStatusSnapshot,
  AcpUpdateQueueRequest,
  SaveAcpProfileRequest,
} from '../types.d.ts'
import { AcpAuthCoordinator } from './auth-ops.ts'
import type { LiveAcpSessionClient } from './client.ts'
import { AcpEnginePool } from './engine-pool.ts'
import { assertAcpPromptPayload } from './image-attachments.ts'
import { AcpBuiltinInstallCoordinator } from './installer.ts'
import { assertAcpQueueReadRequest, assertAcpQueueUpdateRequest } from './prompt-queue.ts'
import { getOptionalRuntimeService } from './mcp-injection.ts'
import { probeAcpProfile } from './probe.ts'
import {
  AcpStorage,
  assertProfileId,
  catalogFromProbeResult,
  catalogFromSessionSummary,
  normalizeAcpDomains,
  resolveAcpStoragePaths,
} from './profiles.ts'
import { clearExecutableProbeCache } from './process-runner.ts'
import { AcpAccountQuotaCache } from './quota.ts'
import {
  AcpHistoryDebouncer,
  buildAcpCatalogSignature,
  closeAcpSessionsForProfile,
  closeOwnedAcpSession,
  deleteOwnedAcpSession,
  listOwnedAcpSessions,
  openOwnedAcpSession,
  streamAcpSessionEvents,
} from './session-events.ts'
import {
  assertAcpSessionId,
  launchAcpSession,
  resolveTrustedAcpCwd,
  type LaunchAcpSessionInput,
} from './session-launcher.ts'
import {
  authenticateOwnedAcpProfile,
  disposeOwnedAcpResources,
  listReadableAcpSessions,
  loadAcpStatusSnapshot,
  logoutOwnedAcpProfile,
  readReadableAcpSession,
  removeOwnedAcpProfile,
  saveOwnedAcpProfile,
  type AcpReadableSessionData,
  type AcpReadableSessionSummary,
} from './session-readable.ts'
import {
  listEnabledAcpProfiles,
  runOwnedAcpSubagentTask,
  type RunAcpSubagentTaskRequest,
  type RunHeadlessAcpSubagentResult,
} from './subagent-runner.ts'
import { AcpSnapshotDebouncer, AcpSnapshotStore } from './session-snapshots.ts'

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
  private readonly installer = new AcpBuiltinInstallCoordinator()
  private readonly auth = new AcpAuthCoordinator()
  private readonly probeCache = new Map<string, AcpProbeResult>()
  private readonly quotaCache = new AcpAccountQuotaCache()
  private readonly lastCatalogSignature = new Map<string, string>()
  private readonly lifetime = new AbortController()
  private mutations: Promise<void> = Promise.resolve()
  private materializedBridgePath: string | null = null

  /** 初始化私有数据目录并登记停用清理钩子。 */
  constructor(ctx: Context) {
    super(ctx, 'mydshAcp')
    const { dataRoot, profilesFile, legacyProfilesFile } = resolveAcpStoragePaths(ctx)
    this.storage = new AcpStorage(dataRoot, { profilesFile, legacyProfilesFile })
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
    if (summary.remoteSessionId && hasUserActivity) this.historyDebouncer.schedule(summary)
  }

  private scheduleSnapshotSave(client: LiveAcpSessionClient): void {
    const summary = client.getSummary()
    if (summary.remoteSessionId) {
      this.snapshotDebouncer.schedule(summary.profileId, summary.remoteSessionId, () =>
        client.captureCachedSnapshot(),
      )
    }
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
        onSummaryChanged: (s, active) => this.handleSessionSummaryChanged(s, active),
        onSnapshotDirty: target => this.scheduleSnapshotSave(target),
        onAuthFailure: profileId => {
          this.probeCache.delete(profileId)
        },
      },
      input,
    )
  }

  private closeOwned(): Promise<void> {
    return disposeOwnedAcpResources({
      cancelPendingTasks: () => {
        this.installer.cancelAll()
        this.auth.cancelAll()
      },
      openingSessions: this.openingSessions,
      sessions: this.sessions,
      scheduleSnapshotSave: client => this.scheduleSnapshotSave(client),
      flushHistory: () => this.historyDebouncer.flush(),
      flushSnapshots: () => this.snapshotDebouncer.flush(),
      disposeEnginePool: () => this.enginePool.disposeAll(),
    })
  }

  private async assertEnabled(): Promise<void> {
    if (!(await this.storage.loadEnabled())) {
      throw new Error('ACP 外部代理已停用，请在插件面板中重新启用')
    }
  }

  /** 返回当前是否存在正在执行轮次的活动 ACP 会话（供运行时忙闲门禁统一查询）。 */
  hasRunningSessions(): boolean {
    return [...this.sessions.values()].some(c => {
      const s = c.getSummary().status
      return s === 'running' || s === 'starting'
    })
  }

  /** 读取当前所有 ACP 引擎配置、启用状态、探测缓存、目录缓存、本地历史索引与活动会话列表。 */
  @Remote
  async status(windowToken: string): Promise<AcpStatusSnapshot> {
    this.authorize(windowToken)
    return loadAcpStatusSnapshot({
      storage: this.storage,
      probeCache: this.probeCache,
      quotaCache: this.quotaCache,
      sessions: this.sessions,
    })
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

  private async probeAndCache(
    profile: AcpEngineProfile,
    signal: AbortSignal,
  ): Promise<AcpProbeResult> {
    const cwd = this.ctx.workspaceRegistry.list()[0]?.path ?? homedir()
    const result = await probeAcpProfile(profile, cwd, signal, this.enginePool)
    this.probeCache.set(profile.id, result)
    const catalog = catalogFromProbeResult(result)
    if (catalog) await this.storage.saveCatalog(catalog).catch(() => undefined)
    return result
  }

  /** 查询或强制刷新指定 ACP 引擎的账号级剩余额度与重置时间。 */
  @Remote
  async accountQuota(
    windowToken: string,
    profileId: string,
    force: boolean,
    signal: AbortSignal,
  ): Promise<AcpAccountQuotaSnapshot> {
    this.authorize(windowToken)
    await this.assertEnabled()
    const profile = await this.findProfile(profileId)
    return this.quotaCache.fetch(
      profile,
      Boolean(force),
      AbortSignal.any([signal, this.lifetime.signal]),
    )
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
    const profile = (await this.storage.loadProfiles()).find(item => item.id === profileId)
    if (!profile) throw new Error('指定的 ACP 引擎配置不存在')
    return this.probeAndCache(profile, AbortSignal.any([signal, this.lifetime.signal]))
  }

  /** 为内置 Antigravity 引擎自动安装官方 `agy` CLI（同配置单飞去重），完成后立即探测并刷新缓存。 */
  @Remote
  async installBuiltinCli(
    windowToken: string,
    profileId: string,
    signal: AbortSignal,
  ): Promise<AcpInstallBuiltinResult> {
    this.authorize(windowToken)
    await this.assertEnabled()
    assertProfileId(profileId)
    const profile = (await this.storage.loadProfiles()).find(item => item.id === profileId)
    if (!profile) throw new Error('指定的 ACP 引擎配置不存在')
    return this.installer.run({
      profile,
      lifetimeSignal: this.lifetime.signal,
      callerSignal: signal,
      probeAfterInstall: probeSignal => this.probeAndCache(profile, probeSignal),
    })
  }

  /** 触发指定 ACP 引擎的协议登录（`authenticate`），成功后刷新探测缓存并通知活动会话恢复。 */
  @Remote
  async authenticate(
    windowToken: string,
    profileId: string,
    methodId: string | null,
    signal: AbortSignal,
  ): Promise<AcpAuthResult> {
    this.authorize(windowToken)
    await this.assertEnabled()
    const profile = await this.findProfile(profileId)
    return authenticateOwnedAcpProfile({
      auth: this.auth,
      profile,
      methodId,
      cwd: this.ctx.workspaceRegistry.list()[0]?.path ?? homedir(),
      enginePool: this.enginePool,
      lifetimeSignal: this.lifetime.signal,
      callerSignal: signal,
      quotaCache: this.quotaCache,
      sessions: this.sessions,
      probeAndCache: (target, probeSignal) => this.probeAndCache(target, probeSignal),
    })
  }

  /** 触发指定 ACP 引擎的协议退出登录（`logout`），关闭该引擎会话、销毁常驻连接并刷新探测缓存。 */
  @Remote
  async logout(
    windowToken: string,
    profileId: string,
    signal: AbortSignal,
  ): Promise<AcpLogoutResult> {
    this.authorize(windowToken)
    await this.assertEnabled()
    const profile = await this.findProfile(profileId)
    return logoutOwnedAcpProfile({
      auth: this.auth,
      profile,
      cwd: this.ctx.workspaceRegistry.list()[0]?.path ?? homedir(),
      enginePool: this.enginePool,
      lifetimeSignal: this.lifetime.signal,
      callerSignal: signal,
      probeCache: this.probeCache,
      quotaCache: this.quotaCache,
      closeProfileSessions: () => closeAcpSessionsForProfile(this.sessions, profile.id),
      probeAndCache: (target, probeSignal) => this.probeAndCache(target, probeSignal),
    })
  }

  private profileMutationDeps() {
    return {
      storage: this.storage,
      probeCache: this.probeCache,
      quotaCache: this.quotaCache,
      enginePool: this.enginePool,
      closeProfileSessions: (profileId: string) =>
        closeAcpSessionsForProfile(this.sessions, profileId),
    }
  }

  /** 新增或更新一条 ACP 引擎配置（内置 Antigravity 不可改名，允许调整路径与默认工具域）。 */
  @Remote
  async saveProfile(
    windowToken: string,
    request: SaveAcpProfileRequest,
  ): Promise<AcpEngineProfile> {
    this.authorize(windowToken)
    return this.mutate(() => saveOwnedAcpProfile({ request, ...this.profileMutationDeps() }))
  }

  /** 删除指定自定义 ACP 引擎配置，并先关闭该引擎下的活动会话。 */
  @Remote
  async removeProfile(windowToken: string, id: string, revision: number): Promise<boolean> {
    this.authorize(windowToken)
    return this.mutate(() => removeOwnedAcpProfile({ id, revision, ...this.profileMutationDeps() }))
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
    return listOwnedAcpSessions({ storage: this.storage, profileId: profile.id, request, cwd })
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
    return openOwnedAcpSession({
      request,
      sessions: this.sessions,
      openingSessions: this.openingSessions,
      historyDebouncer: this.historyDebouncer,
      storage: this.storage,
      findProfile: id => this.findProfile(id),
      resolveCwd: (projectId, workspaceId) =>
        resolveTrustedAcpCwd(this.ctx, projectId, workspaceId),
      startSession: launch => this.startSessionInternal(launch),
      signal: AbortSignal.any([signal, this.lifetime.signal]),
    })
  }

  /** 校验权限并异步向活动 ACP 会话派发普通或插队提示词。 */
  private dispatchPrompt(
    windowToken: string,
    sessionId: string,
    payload: {
      readonly text: string
      readonly images?: AcpImageAttachment[] | undefined
      readonly steer: boolean
    },
  ): boolean {
    this.authorize(windowToken)
    const normalizedImages = assertAcpPromptPayload(payload.text, payload.images)
    const client = this.requireSession(sessionId)
    client.assertCanAcceptPrompt()
    // 异步驱动或入队 prompt 轮次，流式输出与结算经 `mydshAcp/events` 推送，不阻塞单次 RPC 窗口。
    void client.prompt(payload.text, normalizedImages, payload.steer).catch(() => undefined)
    return true
  }

  /** 向指定活动 ACP 会话发送或排队用户文本提示与可选图片附件。 */
  @Remote
  prompt(windowToken: string, sessionId: string, text: string, images?: AcpImageAttachment[]) {
    return this.dispatchPrompt(windowToken, sessionId, { text, images, steer: false })
  }

  /** 插队发送用户提示词：中止当前正在运行的轮次并立即执行本条消息。 */
  @Remote
  steerPrompt(windowToken: string, sessionId: string, text: string, images?: AcpImageAttachment[]) {
    return this.dispatchPrompt(windowToken, sessionId, { text, images, steer: true })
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

  /** 按需读取指定活动 ACP 会话单条排队消息的完整文本与图片附件（不修改队列）。 */
  @Remote
  readQueueItem(
    windowToken: string,
    request: AcpReadQueueItemRequest,
  ): AcpQueuedPromptPayload | null {
    this.authorize(windowToken)
    const parsed = assertAcpQueueReadRequest(request)
    return this.requireSession(parsed.sessionId).readQueueItem(parsed.itemId)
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
    await closeOwnedAcpSession({
      sessionId,
      sessions: this.sessions,
      scheduleSnapshotSave: client => this.scheduleSnapshotSave(client),
      historyDebouncer: this.historyDebouncer,
      snapshotDebouncer: this.snapshotDebouncer,
    })
    return true
  }

  /** 彻底删除一条活动或历史 ACP 会话：关闭活动实例、移除本地记录并清理远端引擎历史。 */
  @Remote
  async deleteSession(windowToken: string, request: AcpDeleteSessionRequest): Promise<boolean> {
    this.authorize(windowToken)
    assertProfileId(request.profileId)
    if (request.sessionId !== null) assertAcpSessionId(request.sessionId)
    await deleteOwnedAcpSession({
      request,
      sessions: this.sessions,
      historyDebouncer: this.historyDebouncer,
      snapshotDebouncer: this.snapshotDebouncer,
      snapshotStore: this.snapshotStore,
      storage: this.storage,
    })
    return true
  }

  /** 停止当前窗口名下的全部 ACP 会话与子进程树。 */
  @Remote
  async closeAll(windowToken: string): Promise<boolean> {
    this.authorize(windowToken)
    await this.closeOwned()
    return true
  }

  /** 列出全部可供跨引擎引用的活动与历史 ACP 会话摘要（只读本地索引，不启动外部进程）。 */
  listReadableSessions(): Promise<AcpReadableSessionSummary[]> {
    return listReadableAcpSessions({ sessions: this.sessions, storage: this.storage })
  }

  /** 按活动 ID 或稳定 `(profileId, remoteSessionId)` 读取本地 ACP 时间轴快照。 */
  readSessionTimelineByRef(
    target:
      | { readonly kind: 'acp-live'; readonly liveSessionId: string }
      | { readonly kind: 'acp'; readonly profileId: string; readonly remoteSessionId: string },
  ): Promise<AcpReadableSessionData | null> {
    return readReadableAcpSession(
      { sessions: this.sessions, storage: this.storage, snapshotStore: this.snapshotStore },
      target,
    )
  }

  /** 返回当前已启用且未被禁用的 ACP 引擎 Profile 列表（供跨引擎子代理编排发现）。 */
  listEnabledProfiles() {
    return listEnabledAcpProfiles(this.storage)
  }

  /** 以隔离无头会话在指定 ACP Profile 上执行单次子代理委派任务并自动回收资源。 */
  runSubagentTask(input: RunAcpSubagentTaskRequest): Promise<RunHeadlessAcpSubagentResult> {
    return runOwnedAcpSubagentTask(
      {
        ctx: this.ctx,
        enginePool: this.enginePool,
        storage: this.storage,
        getCachedBridgePath: () => this.materializedBridgePath,
        setCachedBridgePath: path => {
          this.materializedBridgePath = path
        },
      },
      input,
    )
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
