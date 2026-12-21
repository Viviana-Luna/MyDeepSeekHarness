/**
 * 活动 ACP 会话状态机：管理单个外部 ACP 进程的握手、会话建立/恢复、
 * 流式事件归并、权限挂起审批与 MCP 外围工具桥接生命周期。
 * 运行在后台 Runtime；拥有一个外部子进程、传输通道、可选桥接 Agent 与受控租约，`close()` 完整清理。
 */
import { randomUUID } from 'node:crypto'
import type {
  AcpEngineProfile,
  AcpImageAttachment,
  AcpInteractionAnswerItem,
  AcpSessionDetailSnapshot,
  AcpSessionEvent,
  AcpSessionSummary,
  AcpToolDomain,
} from '../types.d.ts'
import type { AcpBridgeAgentHandle } from './bridge-agent.ts'
import {
  AcpPermissionQueue,
  buildSessionMetadataPatch,
  dispatchNormalizedAcpUpdate,
  formatAcpClientStartError,
  openRemoteAcpSession,
  runSingleAcpPromptTurn,
  SESSION_OP_TIMEOUT_MS,
  wireStandaloneAcpTransport,
  type AcpMcpServerEntry,
} from './client-session-ops.ts'
import type { AcpConnectionSessionHandler, AcpEngineConnection } from './engine-pool.ts'
import { AcpElicitationQueue } from './elicitation.ts'
import { buildInitializeParams, INITIALIZE_TIMEOUT_MS, isAcpAuthenticationError } from './probe.ts'
import { buildLaunchArgs } from './profiles.ts'
import { spawnAcpProcess, type ManagedAcpProcess } from './process-runner.ts'
import { AcpPromptQueue } from './prompt-queue.ts'
import { JsonRpcStdioTransport } from './protocol.ts'
import { AcpTimelineStore } from './timeline-store.ts'
import {
  buildCachedSessionSnapshot,
  buildInitialSessionSummary,
  type CachedAcpSessionSnapshot,
} from './session-snapshots.ts'
import { pickTurboTargetMode } from './turbo-policy.ts'
import {
  normalizeSessionUpdate,
  parseInitializeResult,
  parseSessionMetadata,
  type NormalizedSessionUpdate,
  type ParsedInitializeResult,
  type ParsedSessionMetadata,
} from './update-normalizer.ts'

/** 受控域租约句柄的最小结构接口（与 `@mydsh/cli-bridge` 保持松耦合）。 */
export interface AcpScopedLeaseHandle {
  readonly token: string
  revoke(): void
}

export type { AcpMcpServerEntry } from './client-session-ops.ts'

/** 延迟解析出的活动会话底层连接与 MCP 桥接资源集合。 */
export interface AcpSessionResources {
  readonly connection: AcpEngineConnection
  readonly mcpServers: readonly AcpMcpServerEntry[]
  readonly bridgeAgent?: AcpBridgeAgentHandle
  readonly scopedLease?: AcpScopedLeaseHandle
}

/** 创建活动 ACP 会话实例所需参数。 */
export interface CreateAcpSessionClientOptions {
  readonly id: string
  readonly profile: AcpEngineProfile
  readonly projectId: string
  readonly workspaceId: string | null
  readonly cwd: string
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly resumeRemoteSessionId?: string | null
  readonly initialTitle?: string | null
  readonly initialUpdatedAt?: number | null
  readonly cachedSnapshot?: CachedAcpSessionSnapshot | null
  readonly connection?: AcpEngineConnection
  readonly mcpServers?: readonly AcpMcpServerEntry[]
  readonly bridgeAgent?: AcpBridgeAgentHandle
  readonly scopedLease?: AcpScopedLeaseHandle
  readonly resolveResources?: (signal: AbortSignal) => Promise<AcpSessionResources>
  readonly onSummaryChanged?: (summary: AcpSessionSummary) => void
  readonly onSnapshotDirty?: (client: LiveAcpSessionClient) => void
  readonly onAuthFailure?: () => void
  readonly onClosed?: (sessionId: string) => void
}

/** 持有单个外部 ACP 子进程及其会话状态、事件订阅与双通道交互队列的客户端。 */
export class LiveAcpSessionClient {
  private readonly options: CreateAcpSessionClientOptions
  private readonly listeners = new Set<(event: AcpSessionEvent) => void>()
  private readonly permissions = new AcpPermissionQueue(event => this.emit(event))
  private readonly elicitations = new AcpElicitationQueue(event => this.emit(event))
  private readonly lifecycleAbort = new AbortController()
  private readonly timeline = new AcpTimelineStore(
    event => this.emit(event),
    () => this.listeners.size > 0,
  )
  private readonly promptQueue = new AcpPromptQueue({
    isClosed: () => this.closed,
    runSingleTurn: (text, images, hasMoreQueued) =>
      this.executeSinglePrompt(text, images, hasMoreQueued),
    cancelActiveTurn: () => this.cancelActiveTurn(),
    emit: event => this.emit(event),
  })
  private proc: ManagedAcpProcess | undefined
  private connection: AcpEngineConnection | undefined
  private connectionHandler: AcpConnectionSessionHandler | undefined
  private mcpServers: readonly AcpMcpServerEntry[]
  private bridgeAgent: AcpBridgeAgentHandle | undefined
  private scopedLease: AcpScopedLeaseHandle | undefined
  private registeredRemoteId: string | null = null
  private transport: JsonRpcStdioTransport | undefined
  private initInfo: ParsedInitializeResult | undefined
  private modelConfigId: string | null = null
  private thoughtLevelConfigId: string | null = null
  private modeConfigId: string | null = null
  private summary: AcpSessionSummary
  private turbo = false
  private hasSubmittedPrompt: boolean
  private startPromise: Promise<AcpSessionSummary> | null = null
  private detached = false
  private closed = false
  private closing: Promise<void> | undefined

  /** 构造尚未启动进程的会话句柄，调用 `start()` 完成握手与会话建立。 */
  constructor(options: CreateAcpSessionClientOptions) {
    this.options = options
    this.mcpServers = options.mcpServers ?? []
    this.bridgeAgent = options.bridgeAgent
    this.scopedLease = options.scopedLease
    this.hasSubmittedPrompt = Boolean(options.resumeRemoteSessionId)
    this.summary = buildInitialSessionSummary({
      id: options.id,
      profile: options.profile,
      projectId: options.projectId,
      workspaceId: options.workspaceId,
      cwd: options.cwd,
      enabledDomains: options.enabledDomains,
      ...(options.resumeRemoteSessionId !== undefined
        ? { resumeRemoteSessionId: options.resumeRemoteSessionId }
        : {}),
      ...(options.initialTitle !== undefined ? { initialTitle: options.initialTitle } : {}),
      ...(options.initialUpdatedAt !== undefined
        ? { initialUpdatedAt: options.initialUpdatedAt }
        : {}),
      ...(options.cachedSnapshot !== undefined ? { cachedSnapshot: options.cachedSnapshot } : {}),
    })
    if (options.cachedSnapshot && options.cachedSnapshot.timeline.length > 0) {
      this.timeline.hydrate(options.cachedSnapshot.timeline)
    }
  }

  /** 返回当前会话是否已有真实用户提问或来自历史恢复（用于避免把空会话写入本地历史）。 */
  hasUserActivity(): boolean {
    return this.hasSubmittedPrompt
  }

  /** 生成当前会话可落盘的本地时间轴快照；空时间轴或未分配远端标识时返回 `null`。 */
  captureCachedSnapshot(): CachedAcpSessionSnapshot | null {
    if (!this.hasSubmittedPrompt || this.timeline.length === 0 || this.timeline.isReplaying()) {
      return null
    }
    return buildCachedSessionSnapshot(this.summary, this.timeline.snapshot())
  }

  /** 标记本会话已由非阻塞 `openSession` 提前返回给界面，后续后台启动失败时保留错误提示而非直接抛错。 */
  markDetached(): void {
    this.detached = true
  }

  /** 返回当前会话是否已关闭，避免事件循环每次排空队列都深拷贝整份摘要。 */
  isClosed(): boolean {
    return this.closed
  }

  /** 返回当前会话摘要的不可变副本。 */
  getSummary(): AcpSessionSummary {
    return structuredClone(this.summary)
  }

  /** 返回包含时间轴与双通道待决交互的完整会话快照。 */
  getSnapshot(): AcpSessionDetailSnapshot {
    return {
      session: this.getSummary(),
      // `session/load` 回放期间不暴露半成品时间轴，待全量回放收口后原子下发完整快照。
      timeline: this.timeline.isReplaying() ? [] : this.timeline.snapshot(),
      pendingPermissions: this.permissions.snapshot(),
      pendingInteractions: [
        ...this.elicitations.snapshot(),
        ...(this.bridgeAgent?.pendingInteractions() ?? []),
      ],
      queuedPrompts: this.promptQueue.snapshot(),
    }
  }

  /** 订阅当前会话的实时事件流；返回取消订阅函数。 */
  subscribe(listener: (event: AcpSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 向本会话事件流直接发布来自桥接 Agent 的确认卡事件。 */
  emitExternalEvent(event: AcpSessionEvent): void {
    this.emit(event)
  }

  /** 拉起外部 ACP 进程或复用常驻连接，完成 `initialize` 与 `session/new|resume|load`。 */
  start(signal?: AbortSignal): Promise<AcpSessionSummary> {
    if (this.startPromise) return this.startPromise
    const combined = signal
      ? AbortSignal.any([signal, this.lifecycleAbort.signal])
      : this.lifecycleAbort.signal
    const task = this.runStart(combined).finally(() => {
      if (this.startPromise === task) this.startPromise = null
    })
    this.startPromise = task
    return task
  }

  private async runStart(signal: AbortSignal): Promise<AcpSessionSummary> {
    try {
      await this.attachTransport(signal)
      const { meta, replayed } = await this.openRemoteSession(this.transport!, signal)
      // `session/load` 回放历史流块后会以 streaming=true 结尾，必须立即收口避免旧消息残留光标。
      this.timeline.finishStreaming()
      this.applyMetadata(meta)
      this.updateSummary({
        remoteSessionId: meta.remoteSessionId ?? this.summary.remoteSessionId,
        status: 'idle',
        error: null,
      })
      if (replayed && this.listeners.size > 0) {
        this.emit({ type: 'snapshot', snapshot: this.getSnapshot() })
      }
      if (this.hasSubmittedPrompt && this.timeline.length > 0) {
        this.options.onSnapshotDirty?.(this)
      }
      return this.getSummary()
    } catch (error) {
      const { authRequired, message } = formatAcpClientStartError(
        error,
        this.options.profile,
        this.initInfo?.authMethods,
      )
      if (this.detached && !this.closed) {
        await this.releaseRuntimeResources()
        this.timeline.append({
          kind: 'notice',
          id: randomUUID(),
          tone: 'error',
          text: `恢复 ACP 会话失败：${message}`,
          ...(authRequired ? { authRequired: true } : {}),
          createdAt: Date.now(),
        })
        this.updateSummary({ status: 'error', error: message })
        return this.getSummary()
      }
      this.updateSummary({ status: 'error', error: message })
      await this.close()
      const wrapped = new Error(message, { cause: error }) as Error & { code?: number }
      if (authRequired) wrapped.code = -32000
      throw wrapped
    }
  }

  private async attachTransport(signal: AbortSignal): Promise<void> {
    if (this.options.resolveResources) {
      const resources = await this.options.resolveResources(signal)
      if (this.closed) {
        resources.scopedLease?.revoke()
        await resources.bridgeAgent?.dispose().catch(() => undefined)
        throw new Error('ACP 会话已关闭')
      }
      this.mcpServers = resources.mcpServers
      this.bridgeAgent = resources.bridgeAgent
      this.scopedLease = resources.scopedLease
      this.connection = resources.connection
      this.transport = resources.connection.transport
      this.initInfo = resources.connection.initInfo
      this.connectionHandler = this.createConnectionHandler()
      return
    }
    if (this.options.connection) {
      this.connection = this.options.connection
      this.transport = this.connection.transport
      this.initInfo = this.connection.initInfo
      this.connectionHandler = this.createConnectionHandler()
      return
    }
    const proc = await spawnAcpProcess({
      command: this.options.profile.command,
      args: buildLaunchArgs(this.options.profile),
      cwd: this.options.cwd,
      builtin: this.options.profile.builtin,
    })
    this.proc = proc
    const transport = new JsonRpcStdioTransport(proc.stdin, proc.stdout)
    this.transport = transport
    this.wireTransport(transport, proc)
    const initRaw = await transport.request('initialize', buildInitializeParams(), {
      timeoutMs: INITIALIZE_TIMEOUT_MS,
      signal,
    })
    this.initInfo = parseInitializeResult(initRaw)
  }

  private async ensureReady(): Promise<void> {
    if (this.startPromise && !this.closed) {
      await this.startPromise.catch(() => undefined)
    }
  }

  /** 同步校验当前会话是否可接收新消息或入队，避免异步入队失败时静默吞没用户输入。 */
  assertCanAcceptPrompt(): void {
    if (this.closed) {
      throw new Error('ACP 会话已关闭')
    }
    if (!this.startPromise && (!this.transport || !this.summary.remoteSessionId)) {
      throw new Error(this.summary.error || 'ACP 会话尚未就绪或已断开')
    }
    if (this.promptQueue.isFull()) {
      throw new Error('待发队列已达上限，请等待当前消息处理完成或清理排队项')
    }
  }

  /** 发送或排队一条用户消息（支持附带图片与插队抢占）。 */
  prompt(text: string, images: readonly AcpImageAttachment[] = [], steer = false): Promise<void> {
    return this.promptQueue.submit(text, images, steer)
  }

  /** 修改当前会话待发队列中的单条消息（移除、编辑或插队发送）。 */
  updateQueue(action: 'remove' | 'steer' | 'edit', itemId: string, text?: string | null): boolean {
    return this.promptQueue.update(action, itemId, text)
  }

  /** 在所属引擎重新登录成功后清理旧的未认证错误态，并在时间轴追加恢复提示。 */
  notifyReauthenticated(): void {
    if (this.closed || this.summary.status === 'error') return
    if (!this.summary.error || !isAcpAuthenticationError(this.summary.error)) return
    this.timeline.append({
      kind: 'notice',
      id: randomUUID(),
      tone: 'info',
      text: '已完成重新登录，可以继续发送消息。',
      createdAt: Date.now(),
    })
    this.updateSummary({ error: null }, { persist: false })
  }

  private executeSinglePrompt(
    text: string,
    images: readonly AcpImageAttachment[],
    hasMoreQueued: () => boolean,
  ): Promise<void> {
    return runSingleAcpPromptTurn({
      profile: this.options.profile,
      text,
      images,
      hasMoreQueued,
      ensureReady: () => this.ensureReady(),
      isClosed: () => this.closed,
      getTransport: () => this.transport,
      getSummary: () => this.summary,
      getAuthMethods: () => this.initInfo?.authMethods,
      timeline: this.timeline,
      bridgeAgent: this.bridgeAgent,
      markPromptSubmitted: () => {
        this.hasSubmittedPrompt = true
      },
      updateSummary: (patch, opts) => this.updateSummary(patch, opts),
      onAuthFailure: () => {
        this.promptQueue.pause()
        this.options.onAuthFailure?.()
      },
      onSnapshotDirty: () => {
        if (this.hasSubmittedPrompt && this.timeline.length > 0) {
          this.options.onSnapshotDirty?.(this)
        }
      },
      signal: this.lifecycleAbort.signal,
    })
  }

  /** 向外部 ACP 引擎发送 `session/cancel` 中止当前轮次，保留待发队列但暂停自动续发。 */
  cancel(): void {
    this.promptQueue.cancel()
  }

  private cancelActiveTurn(): void {
    this.permissions.cancelAll()
    this.elicitations.cancelAll()
    this.bridgeAgent?.cancelPendingInteractions('当前轮次已取消')
    if (this.closed || !this.transport || !this.summary.remoteSessionId) return
    try {
      this.transport.notify('session/cancel', { sessionId: this.summary.remoteSessionId })
    } catch {
      // 通道断开时忽略取消通知发送异常。
    }
  }

  /** 答复一条待确认的 ACP `session/request_permission` 请求。 */
  respondPermission(requestId: string, optionId: string | null): boolean {
    return this.permissions.respond(requestId, optionId)
  }

  /** 答复一条 ACP `elicitation/create` 提问卡片或 MyDSH 外围工具确认卡请求。 */
  respondInteraction(
    interactionId: string,
    cancelled: boolean,
    answers: readonly AcpInteractionAnswerItem[],
  ): boolean {
    if (this.elicitations.respond(interactionId, cancelled, answers)) return true
    return this.bridgeAgent?.respondInteraction(interactionId, cancelled, answers) ?? false
  }

  /** 切换当前 ACP 会话的模型。 */
  async setModel(modelId: string): Promise<AcpSessionSummary> {
    await this.ensureReady()
    if (this.closed || !this.transport || !this.summary.remoteSessionId) {
      throw new Error('ACP 会话不可用')
    }
    const method = this.modelConfigId ? 'session/set_config_option' : 'session/set_model'
    const params = this.modelConfigId
      ? { sessionId: this.summary.remoteSessionId, configId: this.modelConfigId, value: modelId }
      : { sessionId: this.summary.remoteSessionId, modelId }
    const raw = await this.transport.request(method, params, {
      timeoutMs: SESSION_OP_TIMEOUT_MS,
      signal: this.lifecycleAbort.signal,
    })
    this.applyMetadata(parseSessionMetadata(raw))
    this.updateSummary({ currentModelId: modelId })
    return this.getSummary()
  }

  /** 切换当前 ACP 会话的模型推理强度。 */
  async setThoughtLevel(thoughtLevelId: string): Promise<AcpSessionSummary> {
    await this.ensureReady()
    if (this.closed || !this.transport || !this.summary.remoteSessionId) {
      throw new Error('ACP 会话不可用')
    }
    const raw = await this.transport.request(
      'session/set_config_option',
      {
        sessionId: this.summary.remoteSessionId,
        configId: this.thoughtLevelConfigId ?? 'thought_level',
        value: thoughtLevelId,
      },
      { timeoutMs: SESSION_OP_TIMEOUT_MS, signal: this.lifecycleAbort.signal },
    )
    const parsed = parseSessionMetadata(raw)
    this.applyMetadata(parsed)
    this.updateSummary({ currentThoughtLevelId: parsed.currentThoughtLevelId ?? thoughtLevelId })
    return this.getSummary()
  }

  /** 切换当前 ACP 会话的操作模式。 */
  async setMode(modeId: string): Promise<AcpSessionSummary> {
    await this.ensureReady()
    if (this.closed || !this.transport || !this.summary.remoteSessionId) {
      throw new Error('ACP 会话不可用')
    }
    const method = this.modeConfigId ? 'session/set_config_option' : 'session/set_mode'
    const params = this.modeConfigId
      ? { sessionId: this.summary.remoteSessionId, configId: this.modeConfigId, value: modeId }
      : { sessionId: this.summary.remoteSessionId, modeId }
    const raw = await this.transport.request(method, params, {
      timeoutMs: SESSION_OP_TIMEOUT_MS,
      signal: this.lifecycleAbort.signal,
    })
    this.applyMetadata(parseSessionMetadata(raw))
    this.updateSummary({ currentModeId: modeId })
    return this.getSummary()
  }

  /**
   * 开关当前 ACP 会话的客户端 Turbo 自动放行模式。
   * 开启时立即自动批准已在途的引擎权限请求并尽量切至最宽松执行模式，但不放行 MyDSH 外围高危确认卡。
   */
  async setTurbo(enabled: boolean): Promise<AcpSessionSummary> {
    await this.ensureReady()
    if (this.closed || !this.transport || !this.summary.remoteSessionId) {
      throw new Error('ACP 会话不可用')
    }
    this.turbo = enabled
    this.updateSummary({ turbo: enabled })
    if (enabled) {
      this.permissions.flushInTurbo()
      const targetModeId = pickTurboTargetMode(
        this.summary.availableModes,
        this.summary.currentModeId,
      )
      if (targetModeId) {
        await this.setMode(targetModeId).catch(() => undefined)
      }
    }
    return this.getSummary()
  }

  private async releaseRuntimeResources(): Promise<void> {
    const conn = this.connection
    const handler = this.connectionHandler
    const transport = this.transport
    const proc = this.proc
    this.connection = undefined
    this.connectionHandler = undefined
    this.transport = undefined
    this.proc = undefined
    if (conn && handler && this.registeredRemoteId) {
      conn.unregisterSession(this.registeredRemoteId, handler)
      this.registeredRemoteId = null
    }
    this.scopedLease?.revoke()
    this.scopedLease = undefined
    const bridge = this.bridgeAgent
    this.bridgeAgent = undefined
    await bridge?.dispose().catch(() => undefined)
    if (!conn) {
      transport?.close('ACP 会话已关闭')
      await proc?.close()
    }
  }

  /** 完整关闭当前 ACP 会话：释放全部交互、租约、桥接 Agent，独立进程模式同时关闭进程树。 */
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = (async () => {
      // 必须在置 closed=true 之前先取消在途轮次与待决权限，否则 cancelActiveTurn 会被提前短路。
      this.cancelActiveTurn()
      this.closed = true
      this.lifecycleAbort.abort(new Error('ACP 会话已关闭'))
      this.promptQueue.dispose()
      if (this.initInfo?.supportsClose && this.transport && this.summary.remoteSessionId) {
        await this.transport
          .request(
            'session/close',
            { sessionId: this.summary.remoteSessionId },
            { timeoutMs: 2_000 },
          )
          .catch(() => undefined)
      }
      await this.releaseRuntimeResources()
      this.timeline.finishStreaming()
      this.updateSummary({ status: 'closed' }, { persist: false })
      this.options.onClosed?.(this.summary.id)
    })()
    return this.closing
  }

  private createConnectionHandler(): AcpConnectionSessionHandler {
    return {
      onUpdate: params => {
        if (!this.closed) this.applyUpdate(normalizeSessionUpdate(params))
      },
      onPermissionRequest: (params, signal) => this.handlePermissionRequest(params, signal),
      onElicitationRequest: (params, signal) => this.handleElicitationRequest(params, signal),
      onConnectionLost: detail => {
        if (this.closed) return
        this.timeline.append({
          kind: 'notice',
          id: randomUUID(),
          tone: 'error',
          text: detail,
          createdAt: Date.now(),
        })
        this.updateSummary({ status: 'error', error: detail })
        void this.close()
      },
    }
  }

  private registerOnSharedConnection(remoteSessionId: string): void {
    if (!this.connection || !this.connectionHandler) return
    if (this.registeredRemoteId && this.registeredRemoteId !== remoteSessionId) {
      this.connection.unregisterSession(this.registeredRemoteId, this.connectionHandler)
    }
    this.registeredRemoteId = remoteSessionId
    this.connection.registerSession(remoteSessionId, this.connectionHandler)
  }

  private openRemoteSession(
    transport: JsonRpcStdioTransport,
    signal?: AbortSignal,
  ): Promise<{ readonly meta: ParsedSessionMetadata; readonly replayed: boolean }> {
    return openRemoteAcpSession({
      transport,
      initInfo: this.initInfo,
      cwd: this.options.cwd,
      mcpServers: this.mcpServers,
      resumeRemoteSessionId: this.options.resumeRemoteSessionId,
      cachedSnapshot: this.options.cachedSnapshot,
      initialUpdatedAt: this.options.initialUpdatedAt,
      timeline: this.timeline,
      isClosed: () => this.closed,
      registerOnSharedConnection: id => this.registerOnSharedConnection(id),
      ...(signal ? { signal } : {}),
    })
  }

  private wireTransport(transport: JsonRpcStdioTransport, proc: ManagedAcpProcess): void {
    wireStandaloneAcpTransport({
      transport,
      proc,
      isClosed: () => this.closed,
      onUpdate: update => this.applyUpdate(update),
      onPermissionRequest: (params, signal) => this.handlePermissionRequest(params, signal),
      onElicitationRequest: (params, signal) => this.handleElicitationRequest(params, signal),
      onUnexpectedExit: detail => {
        this.timeline.append({
          kind: 'notice',
          id: randomUUID(),
          tone: 'error',
          text: detail,
          createdAt: Date.now(),
        })
        this.updateSummary({ status: 'error', error: detail })
        void this.close()
      },
    })
  }

  private handlePermissionRequest(
    params: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.permissions.request({ params, signal, closed: this.closed, turbo: this.turbo })
  }

  private handleElicitationRequest(
    params: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.elicitations.request({ params, signal, closed: this.closed })
  }

  private applyMetadata(meta: ParsedSessionMetadata): void {
    if (meta.modelConfigId) this.modelConfigId = meta.modelConfigId
    if (meta.thoughtLevelConfigId) this.thoughtLevelConfigId = meta.thoughtLevelConfigId
    if (meta.modeConfigId) this.modeConfigId = meta.modeConfigId
    const patch = buildSessionMetadataPatch(this.summary, meta)
    if (Object.keys(patch).length > 0) this.updateSummary(patch)
  }

  private applyUpdate(update: NormalizedSessionUpdate): void {
    dispatchNormalizedAcpUpdate({
      update,
      timeline: this.timeline,
      currentUsage: this.summary.usage,
      applyMetadata: meta => this.applyMetadata(meta),
      updateSummary: (patch, opts) => this.updateSummary(patch, opts),
    })
  }

  private updateSummary(
    patch: Partial<AcpSessionSummary>,
    options?: { readonly persist?: boolean; readonly touchUpdatedAt?: boolean },
  ): void {
    const persist = options?.persist !== false
    // 仅真实对话轮次推进 updatedAt；打开历史、切模型/模式或关闭标签均保留原时间戳。
    const touchUpdatedAt = options?.touchUpdatedAt === true
    this.summary = {
      ...this.summary,
      ...patch,
      updatedAt: touchUpdatedAt ? Date.now() : this.summary.updatedAt,
    }
    if (!this.options.onSummaryChanged && this.listeners.size === 0) return
    const snapshot = this.getSummary()
    if (persist) this.options.onSummaryChanged?.(snapshot)
    if (this.listeners.size > 0) this.emit({ type: 'session', session: snapshot })
  }

  private emit(event: AcpSessionEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}
