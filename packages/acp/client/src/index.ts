/**
 * `@mydsh/acp` 后台服务入口：提供 `mydshAcp/*` Remote 接口，管理通用 ACP 引擎配置、
 * 动态探测、活动 ACP 会话、受控外围工具 MCP Bridge 注入与退出全量进程树清理。
 * 运行在后台 Runtime；由 `ctx.effect()` 持有所有子进程、租约与桥接 Agent 的最终释放责任。
 */
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type * as T from '../types.d.ts'
import { AcpAuthCoordinator } from './auth-ops.ts'
import type { LiveAcpSessionClient } from './client.ts'
import { AcpEnginePool } from './engine-pool.ts'
import { AcpFileAttachmentStore } from './file-attachments.ts'
import { AcpBuiltinInstallCoordinator } from './installer.ts'
import { assertAcpQueueReadRequest, assertAcpQueueUpdateRequest } from './prompt-queue.ts'
import { getOptionalRuntimeService } from './mcp-injection.ts'
import { AcpStorage, assertProfileId, resolveAcpStoragePaths } from './profiles.ts'
import { clearExecutableProbeCache } from './process-runner.ts'
import { AcpAccountQuotaCache } from './quota.ts'
import * as projectLifecycle from './project-lifecycle.ts'
import * as sessionEvents from './session-events.ts'
import {
  assertAcpSessionId,
  launchAcpSession,
  resolveTrustedAcpTarget,
  type LaunchAcpSessionInput,
} from './session-launcher.ts'
import * as readable from './session-readable.ts'
import {
  listEnabledAcpProfiles,
  runOwnedAcpSubagentTask,
  type RunAcpSubagentTaskRequest,
  type RunHeadlessAcpSubagentResult,
} from './subagent-runner.ts'
import { AcpSnapshotDebouncer, AcpSnapshotStore } from './session-snapshots.ts'
import { assertAcpKillTerminalRequest, assertAcpTerminalOutputRequest } from './terminal-host.ts'

interface ConnectionSystemToken {
  readonly token: string
}

const ignoreMutationResult = () => undefined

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
  private readonly historyDebouncer: sessionEvents.AcpHistoryDebouncer
  private readonly snapshotStore: AcpSnapshotStore
  private readonly snapshotDebouncer: AcpSnapshotDebouncer
  private readonly fileStore: AcpFileAttachmentStore
  private readonly enginePool = new AcpEnginePool()
  private readonly sessions = new Map<string, LiveAcpSessionClient>()
  private readonly openingSessions = new Map<string, Promise<T.AcpSessionSummary>>()
  private readonly installer = new AcpBuiltinInstallCoordinator()
  private readonly auth = new AcpAuthCoordinator()
  private readonly probeCache = new Map<string, T.AcpProbeResult>()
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
    this.historyDebouncer = new sessionEvents.AcpHistoryDebouncer(this.storage)
    this.snapshotStore = new AcpSnapshotStore(dataRoot)
    this.snapshotDebouncer = new AcpSnapshotDebouncer(this.snapshotStore)
    this.fileStore = new AcpFileAttachmentStore(dataRoot)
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

  private mutate<TResult>(work: () => Promise<TResult>): Promise<TResult> {
    const task = this.mutations.then(work, work)
    this.mutations = task.then(ignoreMutationResult, ignoreMutationResult)
    return task
  }

  private async findProfile(profileId: string): Promise<T.AcpEngineProfile> {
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

  private handleSessionSummaryChanged(
    summary: T.AcpSessionSummary,
    hasUserActivity: boolean,
  ): void {
    readable.syncAcpSessionSummaryPersistence({
      summary,
      hasUserActivity,
      lastCatalogSignature: this.lastCatalogSignature,
      storage: this.storage,
      historyDebouncer: this.historyDebouncer,
    })
  }

  private scheduleSnapshotSave(client: LiveAcpSessionClient): void {
    const { remoteSessionId, profileId } = client.getSummary()
    if (!remoteSessionId) return
    this.snapshotDebouncer.schedule(profileId, remoteSessionId, () =>
      client.captureCachedSnapshot(),
    )
  }

  private bridgeCacheDeps() {
    return {
      ctx: this.ctx,
      enginePool: this.enginePool,
      getCachedBridgePath: () => this.materializedBridgePath,
      setCachedBridgePath: (path: string) => {
        this.materializedBridgePath = path
      },
    }
  }

  private startSessionInternal(input: LaunchAcpSessionInput): Promise<T.AcpSessionSummary> {
    return launchAcpSession(
      {
        ...this.bridgeCacheDeps(),
        snapshotStore: this.snapshotStore,
        fileStore: this.fileStore,
        sessions: this.sessions,
        lifetimeSignal: this.lifetime.signal,
        onSummaryChanged: (s, active) => this.handleSessionSummaryChanged(s, active),
        onSnapshotDirty: target => this.scheduleSnapshotSave(target),
        onAuthFailure: profileId => {
          this.probeCache.delete(profileId)
        },
      },
      input,
    )
  }

  private persistenceDeps() {
    return {
      sessions: this.sessions,
      scheduleSnapshotSave: (client: LiveAcpSessionClient) => this.scheduleSnapshotSave(client),
      historyDebouncer: this.historyDebouncer,
      snapshotDebouncer: this.snapshotDebouncer,
      snapshotStore: this.snapshotStore,
      storage: this.storage,
    }
  }

  private closeOwned(): Promise<void> {
    return readable.disposeOwnedAcpResources({
      cancelPendingTasks: () => {
        this.installer.cancelAll()
        this.auth.cancelAll()
      },
      openingSessions: this.openingSessions,
      ...this.persistenceDeps(),
      flushHistory: () => this.historyDebouncer.flush(),
      flushSnapshots: () => this.snapshotDebouncer.flush(),
      disposeEnginePool: () => this.enginePool.disposeAll(),
    })
  }

  private async assertEnabled(): Promise<void> {
    if (!(await this.storage.loadEnabled()))
      throw new Error('ACP 外部代理已停用，请在插件面板中重新启用')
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
  async status(windowToken: string): Promise<T.AcpStatusSnapshot> {
    this.authorize(windowToken)
    return readable.loadAcpStatusSnapshot({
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

  private probeAndCache(
    profile: T.AcpEngineProfile,
    signal: AbortSignal,
  ): Promise<T.AcpProbeResult> {
    return readable.probeAndCacheAcpProfile({
      profile,
      cwd: this.ctx.workspaceRegistry.list()[0]?.path ?? homedir(),
      signal,
      enginePool: this.enginePool,
      probeCache: this.probeCache,
      storage: this.storage,
    })
  }

  private async findAnyProfile(profileId: string): Promise<T.AcpEngineProfile> {
    assertProfileId(profileId)
    const profile = (await this.storage.loadProfiles()).find(item => item.id === profileId)
    if (!profile) throw new Error('指定的 ACP 引擎配置不存在')
    return profile
  }

  /** 查询或强制刷新指定 ACP 引擎的账号级剩余额度与重置时间。 */
  @Remote
  async accountQuota(
    windowToken: string,
    profileId: string,
    force: boolean,
    signal: AbortSignal,
  ): Promise<T.AcpAccountQuotaSnapshot> {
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
  ): Promise<T.AcpProbeResult> {
    this.authorize(windowToken)
    await this.assertEnabled()
    clearExecutableProbeCache()
    return this.probeAndCache(
      await this.findAnyProfile(profileId),
      AbortSignal.any([signal, this.lifetime.signal]),
    )
  }

  /** 为内置 Antigravity 引擎自动安装官方 `agy` CLI（同配置单飞去重），完成后立即探测并刷新缓存。 */
  @Remote
  async installBuiltinCli(
    windowToken: string,
    profileId: string,
    signal: AbortSignal,
  ): Promise<T.AcpInstallBuiltinResult> {
    this.authorize(windowToken)
    await this.assertEnabled()
    const profile = await this.findAnyProfile(profileId)
    return this.installer.run({
      profile,
      lifetimeSignal: this.lifetime.signal,
      callerSignal: signal,
      probeAfterInstall: probeSignal => this.probeAndCache(profile, probeSignal),
    })
  }

  private authDeps(profile: T.AcpEngineProfile, callerSignal: AbortSignal) {
    return {
      auth: this.auth,
      profile,
      cwd: this.ctx.workspaceRegistry.list()[0]?.path ?? homedir(),
      enginePool: this.enginePool,
      lifetimeSignal: this.lifetime.signal,
      callerSignal,
      quotaCache: this.quotaCache,
      probeAndCache: (target: T.AcpEngineProfile, probeSignal: AbortSignal) =>
        this.probeAndCache(target, probeSignal),
    }
  }

  /** 触发指定 ACP 引擎的协议登录（`authenticate`），成功后刷新探测缓存并通知活动会话恢复。 */
  @Remote
  async authenticate(
    windowToken: string,
    profileId: string,
    methodId: string | null,
    signal: AbortSignal,
  ): Promise<T.AcpAuthResult> {
    this.authorize(windowToken)
    await this.assertEnabled()
    return readable.authenticateOwnedAcpProfile({
      ...this.authDeps(await this.findProfile(profileId), signal),
      methodId,
      sessions: this.sessions,
    })
  }

  /** 触发指定 ACP 引擎的协议退出登录（`logout`），关闭该引擎会话、销毁常驻连接并刷新探测缓存。 */
  @Remote
  async logout(
    windowToken: string,
    profileId: string,
    signal: AbortSignal,
  ): Promise<T.AcpLogoutResult> {
    this.authorize(windowToken)
    await this.assertEnabled()
    const profile = await this.findProfile(profileId)
    return readable.logoutOwnedAcpProfile({
      ...this.authDeps(profile, signal),
      probeCache: this.probeCache,
      closeProfileSessions: () =>
        sessionEvents.closeAcpSessionsForProfile(this.sessions, profile.id),
    })
  }

  private profileMutationDeps() {
    return {
      storage: this.storage,
      probeCache: this.probeCache,
      quotaCache: this.quotaCache,
      enginePool: this.enginePool,
      closeProfileSessions: (profileId: string) =>
        sessionEvents.closeAcpSessionsForProfile(this.sessions, profileId),
    }
  }

  /** 新增或更新一条 ACP 引擎配置（内置 Antigravity 不可改名，允许调整路径与默认工具域）。 */
  @Remote
  async saveProfile(
    windowToken: string,
    request: T.SaveAcpProfileRequest,
  ): Promise<T.AcpEngineProfile> {
    this.authorize(windowToken)
    return this.mutate(() =>
      readable.saveOwnedAcpProfile({ request, ...this.profileMutationDeps() }),
    )
  }

  /** 删除指定自定义 ACP 引擎配置，并先关闭该引擎下的活动会话。 */
  @Remote
  async removeProfile(windowToken: string, id: string, revision: number): Promise<boolean> {
    this.authorize(windowToken)
    return this.mutate(() =>
      readable.removeOwnedAcpProfile({ id, revision, ...this.profileMutationDeps() }),
    )
  }

  /** 读取指定项目与引擎下由 MyDSH 自己记录的本地 ACP 历史会话，不拉取外部引擎的 `session/list`。 */
  @Remote
  async listSessions(
    windowToken: string,
    request: T.AcpListSessionsRequest,
    signal: AbortSignal,
  ): Promise<T.AcpHistorySessionItem[]> {
    this.authorize(windowToken)
    signal.throwIfAborted()
    if (!(await this.storage.loadEnabled())) return []
    await this.historyDebouncer.flush()
    const profile = await this.findProfile(request.profileId)
    const target = await resolveTrustedAcpTarget(this.ctx, request.projectId, request.workspaceId)
    return sessionEvents.listOwnedAcpSessions({
      storage: this.storage,
      profileId: profile.id,
      request,
      target,
    })
  }

  /** 按选定引擎、项目工作区与外围工具域创建新的活动 ACP 会话。 */
  @Remote
  async createSession(
    windowToken: string,
    request: T.AcpCreateSessionRequest,
    signal: AbortSignal,
  ): Promise<T.AcpSessionSummary> {
    this.authorize(windowToken)
    await this.assertEnabled()
    return sessionEvents.createOwnedAcpSession({
      request,
      findProfile: id => this.findProfile(id),
      resolveTarget: (pId, wId) => resolveTrustedAcpTarget(this.ctx, pId, wId),
      startSession: launch => this.startSessionInternal(launch),
      signal: AbortSignal.any([signal, this.lifetime.signal]),
    })
  }

  /** 复用已打开的活动 ACP 会话，或通过 `session/load` 恢复历史会话。 */
  @Remote
  async openSession(
    windowToken: string,
    request: T.AcpOpenSessionRequest,
    signal: AbortSignal,
  ): Promise<T.AcpSessionSummary> {
    this.authorize(windowToken)
    await this.assertEnabled()
    return sessionEvents.openOwnedAcpSession({
      request,
      sessions: this.sessions,
      openingSessions: this.openingSessions,
      historyDebouncer: this.historyDebouncer,
      storage: this.storage,
      findProfile: id => this.findProfile(id),
      resolveTarget: (projectId, workspaceId) =>
        resolveTrustedAcpTarget(this.ctx, projectId, workspaceId),
      startSession: launch => this.startSessionInternal(launch),
      signal: AbortSignal.any([signal, this.lifetime.signal]),
    })
  }

  /** 校验权限并异步向活动 ACP 会话派发普通或插队提示词。 */
  private dispatchPrompt(
    windowToken: string,
    sessionId: string,
    payload: {
      text: string
      images?: T.AcpImageAttachment[] | undefined
      files?: T.AcpFileAttachment[] | undefined
      folders?: T.AcpFolderAttachment[] | undefined
      steer: boolean
    },
  ): boolean {
    this.authorize(windowToken)
    return readable.dispatchOwnedAcpPrompt({ client: this.requireSession(sessionId), ...payload })
  }

  /** 将普通文件附件原子落盘至内容寻址私有目录，返回无本机路径的文件回执供后续提示词引用。 */
  @Remote
  async uploadFile(
    windowToken: string,
    request: T.AcpUploadFileRequest,
  ): Promise<T.AcpFileAttachment> {
    this.authorize(windowToken)
    await this.assertEnabled()
    return this.fileStore.saveEncoded(request)
  }

  /** 向指定活动 ACP 会话发送或排队用户文本提示与可选图片附件。 */
  @Remote
  prompt(
    windowToken: string,
    sessionId: string,
    text: string,
    images?: T.AcpImageAttachment[],
  ): boolean {
    return this.dispatchPrompt(windowToken, sessionId, { text, images, steer: false })
  }

  /** 插队发送用户提示词：中止当前正在运行的轮次并立即执行本条消息。 */
  @Remote
  steerPrompt(
    windowToken: string,
    sessionId: string,
    text: string,
    images?: T.AcpImageAttachment[],
  ): boolean {
    return this.dispatchPrompt(windowToken, sessionId, { text, images, steer: true })
  }

  /** 向指定活动 ACP 会话提交或插队发送包含文本、图片与普通文件附件的完整提示词。 */
  @Remote
  submitPrompt(windowToken: string, request: T.AcpSubmitPromptRequest): boolean {
    if (!request || typeof request !== 'object') throw new Error('ACP 提示词提交参数必须是对象')
    return this.dispatchPrompt(windowToken, request.sessionId, {
      text: request.text,
      images: request.images,
      files: request.files,
      folders: request.folders,
      steer: Boolean(request.steer),
    })
  }

  /** 对指定活动 ACP 会话的待发队列单条项目执行移除、编辑、调整顺序或插队发送。 */
  @Remote
  updateQueue(windowToken: string, request: T.AcpUpdateQueueRequest): boolean {
    this.authorize(windowToken)
    const parsed = assertAcpQueueUpdateRequest(request)
    return this.requireSession(parsed.sessionId).updateQueue(parsed)
  }

  /** 按需读取指定活动 ACP 会话单条排队消息的完整文本与图片附件（不修改队列）。 */
  @Remote
  readQueueItem(
    windowToken: string,
    request: T.AcpReadQueueItemRequest,
  ): T.AcpQueuedPromptPayload | null {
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

  /** 非消费式读取指定 ACP 客户端托管终端的增量输出块。 */
  @Remote
  readTerminalOutput(
    windowToken: string,
    request: T.AcpReadTerminalOutputRequest,
  ): T.AcpTerminalOutputRead {
    this.authorize(windowToken)
    const { sessionId, terminalId, from } = assertAcpTerminalOutputRequest(request)
    return this.requireSession(sessionId).readTerminalOutput(terminalId, from)
  }

  /** 经用户二次确认后精准终止指定 ACP 客户端托管终端。 */
  @Remote
  killTerminal(windowToken: string, request: T.AcpKillTerminalRequest): boolean {
    this.authorize(windowToken)
    const { sessionId, terminalId } = assertAcpKillTerminalRequest(request)
    return this.requireSession(sessionId).killTerminal(terminalId)
  }

  /** 答复指定 ACP 会话的引擎权限审批请求。 */
  @Remote
  respondPermission(windowToken: string, request: T.AcpRespondPermissionRequest): boolean {
    this.authorize(windowToken)
    return this.requireSession(request.sessionId).respondPermission(
      request.requestId,
      request.optionId,
    )
  }

  /** 答复由数据库、SSH、浏览器或 Computer Use 转发至 ACP 浮岛的确认卡请求。 */
  @Remote
  respondInteraction(windowToken: string, request: T.AcpRespondInteractionRequest): boolean {
    this.authorize(windowToken)
    return this.requireSession(request.sessionId).respondInteraction(
      request.interactionId,
      request.cancelled,
      request.answers,
    )
  }

  /** 切换指定活动 ACP 会话的模型。 */
  @Remote
  setModel(windowToken: string, sessionId: string, modelId: string): Promise<T.AcpSessionSummary> {
    this.authorize(windowToken)
    return this.requireSession(sessionId).setModel(modelId)
  }

  /** 切换指定活动 ACP 会话的模型推理强度。 */
  @Remote
  setThoughtLevel(
    windowToken: string,
    sessionId: string,
    thoughtLevelId: string,
  ): Promise<T.AcpSessionSummary> {
    this.authorize(windowToken)
    return this.requireSession(sessionId).setThoughtLevel(thoughtLevelId)
  }

  /** 切换指定活动 ACP 会话的操作模式。 */
  @Remote
  setMode(windowToken: string, sessionId: string, modeId: string): Promise<T.AcpSessionSummary> {
    this.authorize(windowToken)
    return this.requireSession(sessionId).setMode(modeId)
  }

  /** 开关指定活动 ACP 会话的客户端 Turbo 自动放行模式。 */
  @Remote
  setTurbo(windowToken: string, sessionId: string, enabled: boolean): Promise<T.AcpSessionSummary> {
    this.authorize(windowToken)
    if (typeof enabled !== 'boolean') throw new Error('ACP Turbo 开关参数无效')
    return this.requireSession(sessionId).setTurbo(enabled)
  }

  /** 关闭单个 ACP 会话标签并释放其会话级租约与连接授权（保留历史记录与本地快照缓存）。 */
  @Remote
  async closeSession(windowToken: string, sessionId: string): Promise<boolean> {
    this.authorize(windowToken)
    assertAcpSessionId(sessionId)
    await sessionEvents.closeOwnedAcpSession({ sessionId, ...this.persistenceDeps() })
    return true
  }

  /** 彻底删除一条活动或历史 ACP 会话：关闭活动实例、移除本地记录并清理远端引擎历史。 */
  @Remote
  async deleteSession(windowToken: string, request: T.AcpDeleteSessionRequest): Promise<boolean> {
    this.authorize(windowToken)
    assertProfileId(request.profileId)
    if (request.sessionId !== null) assertAcpSessionId(request.sessionId)
    await sessionEvents.deleteOwnedAcpSession({ request, ...this.persistenceDeps() })
    return true
  }

  /** 停止当前窗口名下的全部 ACP 会话与子进程树。 */
  @Remote
  async closeAll(windowToken: string): Promise<boolean> {
    this.authorize(windowToken)
    await this.closeOwned()
    return true
  }

  /** 工作区挂载路径变化后刷新归属该工作区的活动 ACP 会话目标路径，在下一轮对话自动重绑。 */
  async notifyProjectPathsChanged(
    target: string | { readonly id: string; readonly paths: readonly string[] },
  ): Promise<void> {
    const projectId = typeof target === 'string' ? target : target.id
    const managedOverride = typeof target === 'string' ? undefined : target
    await projectLifecycle.syncLiveAcpSessionsForProject({
      projectId,
      sessions: this.sessions,
      resolveTarget: (id, wsId) => resolveTrustedAcpTarget(this.ctx, id, wsId, managedOverride),
    })
  }

  /** 受管工作区删除时同步迁移或清理该工作区名下的全部 ACP 会话与历史索引。 */
  async handleProjectDeleted(
    projectId: string,
    sessionAction: 'delete-sessions' | 'move-to-work',
    unsharedPaths: readonly string[] = [],
  ): Promise<void> {
    await projectLifecycle.handleAcpProjectDeleted({
      projectId,
      sessionAction,
      unsharedPaths,
      ...this.persistenceDeps(),
      resolveWorkTarget: () => resolveTrustedAcpTarget(this.ctx, 'project:work', null),
    })
  }

  /** 列出全部可供跨引擎引用的活动与历史 ACP 会话摘要（只读本地索引，不启动外部进程）。 */
  listReadableSessions(): Promise<readable.AcpReadableSessionSummary[]> {
    return readable.listReadableAcpSessions({ sessions: this.sessions, storage: this.storage })
  }

  /** 按活动 ID 或稳定 `(profileId, remoteSessionId)` 读取本地 ACP 时间轴快照。 */
  readSessionTimelineByRef(
    target: readable.AcpReadableSessionTarget,
  ): Promise<readable.AcpReadableSessionData | null> {
    return readable.readReadableAcpSession(
      { sessions: this.sessions, storage: this.storage, snapshotStore: this.snapshotStore },
      target,
    )
  }

  /** 返回当前已启用且未被禁用的 ACP 引擎 Profile 列表（供跨引擎子代理编排发现）。 */
  listEnabledProfiles(): Promise<{ enabled: boolean; profiles: T.AcpEngineProfile[] }> {
    return listEnabledAcpProfiles(this.storage)
  }

  /** 以隔离无头会话在指定 ACP Profile 上执行单次子代理委派任务并自动回收资源。 */
  runSubagentTask(input: RunAcpSubagentTaskRequest): Promise<RunHeadlessAcpSubagentResult> {
    return runOwnedAcpSubagentTask({ ...this.bridgeCacheDeps(), storage: this.storage }, input)
  }

  /** 订阅单个活动 ACP 会话的事件流（首帧完整快照 + 后续增量，有界队列防背压 OOM）。 */
  @Remote({ mode: 'stream' })
  events(
    windowToken: string,
    sessionId: string,
    signal: AbortSignal,
  ): AsyncIterable<T.AcpSessionEvent> {
    this.authorize(windowToken)
    return sessionEvents.streamAcpSessionEvents(this.requireSession(sessionId), signal)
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
