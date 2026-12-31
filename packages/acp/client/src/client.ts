/**
 * 活动 ACP 会话状态机：管理单个外部 ACP 进程的握手、会话建立/恢复、
 * 流式事件归并、权限挂起审批与 MCP 外围工具桥接生命周期。
 * 运行在后台 Runtime；拥有一个外部子进程、传输通道、可选桥接 Agent 与受控租约，`close()` 完整清理。
 */
import { randomUUID } from 'node:crypto'
import type {
  AcpImageAttachment,
  AcpInteractionAnswerItem,
  AcpQueuedPromptPayload,
  AcpSessionDetailSnapshot,
  AcpSessionEvent,
  AcpSessionSummary,
  AcpTerminalOutputRead,
  AcpUpdateQueueRequest,
} from '../types.d.ts'
import type { AcpBridgeAgentHandle } from './bridge-agent.ts'
import {
  AcpPermissionQueue,
  buildSessionMetadataPatch,
  dispatchNormalizedAcpUpdate,
  openRemoteAcpSession,
  runSingleAcpPromptTurn,
  updateRemoteAcpOption,
  type AcpMcpServerEntry,
} from './client-session-ops.ts'
import {
  attachAcpClientTransport,
  disposeAcpRuntimeResources,
  handleAcpStartFailure,
  runPendingAcpWorkspaceRebind,
  sendOptionalRemoteClose,
} from './workspace-rebind.ts'
import type { AcpScopedLeaseHandle, CreateAcpSessionClientOptions } from './client-types.ts'
import type { AcpConnectionSessionHandler, AcpEngineConnection } from './engine-pool.ts'
import { AcpElicitationQueue } from './elicitation.ts'
import { isAcpAuthenticationError } from './probe.ts'
import type { ManagedAcpProcess } from './process-runner.ts'
import {
  AcpPromptQueue,
  type AcpPromptExtraAttachments,
  type AcpPromptTurnPayload,
} from './prompt-queue.ts'
import type { JsonRpcStdioTransport } from './protocol.ts'
import { AcpTerminalHost } from './terminal-host.ts'
import { AcpTimelineStore } from './timeline-store.ts'
import {
  AcpSelectionState,
  type AcpControlRpcRequest,
  type AcpSelectionMask,
} from './session-restore.ts'
import {
  buildCachedSessionSnapshot,
  buildInitialSessionSummary,
  type CachedAcpSessionSnapshot,
} from './session-snapshots.ts'
import { pickTurboTargetMode } from './turbo-policy.ts'
import type {
  NormalizedSessionUpdate,
  ParsedInitializeResult,
  ParsedSessionMetadata,
} from './update-normalizer.ts'

export type { AcpMcpServerEntry } from './client-session-ops.ts'
export type {
  AcpScopedLeaseHandle,
  AcpSessionResources,
  CreateAcpSessionClientOptions,
} from './client-types.ts'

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
    runSingleTurnPayload: payload => this.executeSinglePrompt(payload),
    cancelActiveTurn: () => this.cancelActiveTurn(),
    emit: event => this.emit(event),
  })
  private readonly terminalHost = new AcpTerminalHost({
    getDefaultCwd: () => this.activeCwd,
    onStateChanged: terminal => this.emit({ type: 'terminal-state', terminal }),
    onOutputChanged: (terminalId, total) =>
      this.emit({ type: 'terminal-output', terminalId, total }),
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
  private readonly selection: AcpSelectionState
  private summary: AcpSessionSummary
  private activeCwd: string
  private additionalDirectories: readonly string[]
  private workspaceRebindPending = false
  private workspaceTargetRevision = 0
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
    this.activeCwd = options.cwd
    this.additionalDirectories = options.additionalDirectories
      ? [...options.additionalDirectories]
      : []
    this.hasSubmittedPrompt = Boolean(options.resumeRemoteSessionId)
    this.selection = new AcpSelectionState(options)
    this.summary = buildInitialSessionSummary(options)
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
    return this.selection.maskSummary(structuredClone(this.summary))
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
      terminals: this.terminalHost.listTerminals(),
    }
  }

  /** 按绝对字节偏移非消费式读取指定 ACP 客户端托管终端的输出分块。 */
  readTerminalOutput(terminalId: string, from: number): AcpTerminalOutputRead {
    return this.terminalHost.readOutput(terminalId, from)
  }

  /** 由用户在桌面端二次确认后精准终止单个 ACP 客户端托管终端。 */
  killTerminal(terminalId: string): boolean {
    return this.terminalHost.killFromUser(terminalId)
  }

  /** 订阅当前会话的实时事件流；返回取消订阅函数。 */
  subscribe(listener: (event: AcpSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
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
    const restoreTarget = this.selection.beginInitialRestore()
    try {
      await this.attachTransport(signal)
      const { meta, replayed, loadedCwd } = await this.openRemoteSession(this.transport!, signal)
      // `session/load` 回放历史流块后会以 streaming=true 结尾，必须立即收口避免旧消息残留光标。
      this.timeline.finishStreaming()
      if (loadedCwd !== this.activeCwd && !this.workspaceRebindPending) {
        // 回退至旧目录恢复成功时同步真实生效 cwd，避免界面与持久化记录偏离导致二次打开失败。
        this.activeCwd = loadedCwd
        this.bridgeAgent?.setCwd(loadedCwd)
      }
      this.applyMetadata(meta, { silent: restoreTarget !== null })
      if (meta.remoteSessionId) {
        this.summary = { ...this.summary, remoteSessionId: meta.remoteSessionId }
      }
      if (restoreTarget) {
        await this.restoreSelection(restoreTarget, signal)
        this.selection.clearMask()
      }
      this.updateSummary({
        cwd: this.activeCwd,
        remoteSessionId: meta.remoteSessionId ?? this.summary.remoteSessionId,
        status: 'idle',
        error: null,
      })
      if (replayed && this.listeners.size > 0) {
        this.emit({ type: 'snapshot', snapshot: this.getSnapshot() })
      }
      this.markSnapshotDirtyIfReady()
      return this.getSummary()
    } catch (error) {
      this.selection.clearMask()
      return handleAcpStartFailure({
        error,
        profile: this.options.profile,
        authMethods: this.initInfo?.authMethods,
        detached: this.detached,
        isClosed: () => this.closed,
        timeline: this.timeline,
        releaseRuntimeResources: () => this.releaseRuntimeResources(),
        updateSummary: patch => this.updateSummary(patch),
        getSummary: () => this.getSummary(),
        close: () => this.close(),
      })
    }
  }

  private async attachTransport(signal: AbortSignal): Promise<void> {
    const attached = await attachAcpClientTransport({
      options: this.options,
      activeCwd: this.activeCwd,
      callbacks: {
        isClosed: () => this.closed,
        onUpdate: update => this.applyUpdate(update),
        onPermissionRequest: (params, reqSignal) =>
          this.permissions.request({
            params,
            signal: reqSignal,
            closed: this.closed,
            turbo: this.turbo,
          }),
        onElicitationRequest: (params, reqSignal) =>
          this.elicitations.request({ params, signal: reqSignal, closed: this.closed }),
        onTerminalRequest: (method, params, reqSignal) =>
          this.terminalHost.handleRequest(method, params, reqSignal),
        onFatalError: detail => this.failSession(detail),
      },
      signal,
    })
    if (attached.proc) this.proc = attached.proc
    if (attached.connection) this.connection = attached.connection
    if (attached.connectionHandler) this.connectionHandler = attached.connectionHandler
    if (attached.mcpServers) this.mcpServers = attached.mcpServers
    if (attached.bridgeAgent) this.bridgeAgent = attached.bridgeAgent
    if (attached.scopedLease) this.scopedLease = attached.scopedLease
    this.transport = attached.transport
    this.initInfo = attached.initInfo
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

  /** 发送或排队一条用户消息（支持附带图片、文件、文件夹与插队抢占）。 */
  prompt(
    text: string,
    images: readonly AcpImageAttachment[] = [],
    steer = false,
    extras?: AcpPromptExtraAttachments,
  ): Promise<void> {
    return this.promptQueue.submit(text, images, steer, extras)
  }

  /** 修改当前会话待发队列中的单条消息（移除、编辑、调整顺序或插队发送）。 */
  updateQueue(request: Omit<AcpUpdateQueueRequest, 'sessionId'>): boolean {
    return this.promptQueue.update(
      request.action,
      request.itemId,
      request.text,
      request.targetIndex,
    )
  }

  /** 按标识读取单条排队消息的完整文本与图片附件，供前端按需撤回编辑。 */
  readQueueItem(itemId: string): AcpQueuedPromptPayload | null {
    return this.promptQueue.readItem(itemId)
  }

  /** 在所属引擎重新登录成功后清理旧的未认证错误态，并在时间轴追加恢复提示。 */
  notifyReauthenticated(): void {
    if (this.closed || this.summary.status === 'error') return
    if (!this.summary.error || !isAcpAuthenticationError(this.summary.error)) return
    this.appendNotice('info', '已完成重新登录，可以继续发送消息。')
    this.updateSummary({ error: null }, { persist: false })
  }

  /** 工作区挂载路径变动后更新本会话目标路径，并在下一轮对话前静默向远端引擎重绑挂载目录。 */
  updateWorkspaceTarget(target: {
    readonly cwd: string
    readonly workspaceId: string | null
    readonly additionalDirectories: readonly string[]
  }): void {
    if (this.closed) return
    const nextDirs = [...target.additionalDirectories]
    const sameCwd = this.activeCwd === target.cwd
    const sameDirs =
      this.additionalDirectories.length === nextDirs.length &&
      this.additionalDirectories.every((dir, index) => dir === nextDirs[index])
    if (sameCwd && sameDirs && this.summary.workspaceId === target.workspaceId) return
    this.activeCwd = target.cwd
    this.additionalDirectories = nextDirs
    this.bridgeAgent?.setCwd(target.cwd)
    if (!sameCwd || !sameDirs) {
      this.workspaceTargetRevision += 1
      this.workspaceRebindPending = true
    }
    this.updateSummary({ cwd: target.cwd, workspaceId: target.workspaceId })
  }

  private async rebindWorkspaceIfPending(): Promise<void> {
    if (!this.workspaceRebindPending) return
    const target = this.selection.captureRebindTarget(this.summary)
    try {
      await runPendingAcpWorkspaceRebind({
        isPending: () => this.workspaceRebindPending,
        isClosed: () => this.closed,
        getRevision: () => this.workspaceTargetRevision,
        clearPendingIfRevision: rev => {
          if (this.workspaceTargetRevision === rev) this.workspaceRebindPending = false
        },
        getContext: () => ({
          transport: this.transport,
          initInfo: this.initInfo,
          remoteSessionId: this.summary.remoteSessionId,
          cwd: this.activeCwd,
          additionalDirectories: this.additionalDirectories,
          mcpServers: this.mcpServers,
        }),
        timeline: this.timeline,
        signal: this.lifecycleAbort.signal,
        beforeAttempt: () => this.selection.armRebindAttempt(target),
        applyMetadata: async meta => {
          this.applyMetadata(meta, { silent: target !== null })
          if (target) {
            await this.restoreSelection(target, this.lifecycleAbort.signal)
            this.selection.clearMask()
            this.updateSummary({})
          }
        },
        emitSnapshot: () => {
          if (this.listeners.size > 0) this.emit({ type: 'snapshot', snapshot: this.getSnapshot() })
        },
      })
    } finally {
      this.selection.clearMask()
    }
  }

  private executeSinglePrompt(payload: AcpPromptTurnPayload): Promise<void> {
    return runSingleAcpPromptTurn({
      profile: this.options.profile,
      ...payload,
      fileStore: this.options.fileStore,
      ensureReady: () => this.ensureReady(),
      beforePrompt: () => this.rebindWorkspaceIfPending(),
      isClosed: () => this.closed,
      getTransport: () => this.transport,
      getInitInfo: () => this.initInfo,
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
      onSnapshotDirty: () => this.markSnapshotDirtyIfReady(),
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

  private markSnapshotDirtyIfReady(): void {
    if (!this.closed && this.hasSubmittedPrompt && this.timeline.length > 0) {
      this.options.onSnapshotDirty?.(this)
    }
  }

  private async sendControlDirect(
    request: AcpControlRpcRequest,
    signal: AbortSignal,
  ): Promise<ParsedSessionMetadata> {
    if (this.closed || !this.transport || !this.summary.remoteSessionId) {
      throw new Error('ACP 会话不可用')
    }
    return updateRemoteAcpOption({
      transport: this.transport,
      method: request.method,
      params: { sessionId: this.summary.remoteSessionId, ...request.params },
      signal,
    })
  }

  private async applyRemoteControl(
    buildRequest: () => AcpControlRpcRequest,
  ): Promise<ParsedSessionMetadata> {
    await this.ensureReady()
    const parsed = await this.sendControlDirect(buildRequest(), this.lifecycleAbort.signal)
    this.applyMetadata(parsed)
    return parsed
  }

  private restoreSelection(target: AcpSelectionMask, signal: AbortSignal): Promise<void> {
    return this.selection.restore(target, {
      isClosed: () => this.closed,
      getSummary: () => this.summary,
      sendControlDirect: (req, sig) => this.sendControlDirect(req, sig),
      applyMetadataSilent: meta => this.applyMetadata(meta, { silent: true }),
      setSummarySilent: patch => {
        this.summary = { ...this.summary, ...patch }
      },
      signal,
    })
  }

  /** 切换当前 ACP 会话的模型。 */
  async setModel(modelId: string): Promise<AcpSessionSummary> {
    this.selection.noteModelChange()
    await this.applyRemoteControl(() => this.selection.buildModelRequest(modelId))
    this.updateSummary({ currentModelId: modelId })
    this.markSnapshotDirtyIfReady()
    return this.getSummary()
  }

  /** 切换当前 ACP 会话的模型推理强度。 */
  async setThoughtLevel(thoughtLevelId: string): Promise<AcpSessionSummary> {
    this.selection.noteThoughtLevelChange()
    const parsed = await this.applyRemoteControl(() =>
      this.selection.buildThoughtLevelRequest(thoughtLevelId),
    )
    this.updateSummary({ currentThoughtLevelId: parsed.currentThoughtLevelId ?? thoughtLevelId })
    this.markSnapshotDirtyIfReady()
    return this.getSummary()
  }

  /** 切换当前 ACP 会话的操作模式。 */
  async setMode(modeId: string): Promise<AcpSessionSummary> {
    await this.applyRemoteControl(() => this.selection.buildModeRequest(modeId))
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
    if (!enabled) return this.getSummary()
    this.permissions.flushInTurbo()
    const targetModeId = pickTurboTargetMode(
      this.summary.availableModes,
      this.summary.currentModeId,
    )
    if (targetModeId) await this.setMode(targetModeId).catch(() => undefined)
    return this.getSummary()
  }

  private async releaseRuntimeResources(): Promise<void> {
    const resources = {
      connection: this.connection,
      connectionHandler: this.connectionHandler,
      registeredRemoteId: this.registeredRemoteId,
      scopedLease: this.scopedLease,
      bridgeAgent: this.bridgeAgent,
      transport: this.transport,
      proc: this.proc,
    }
    this.connection = undefined
    this.connectionHandler = undefined
    this.registeredRemoteId = null
    this.scopedLease = undefined
    this.bridgeAgent = undefined
    this.transport = undefined
    this.proc = undefined
    await disposeAcpRuntimeResources(resources)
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
      await this.terminalHost.dispose()
      await sendOptionalRemoteClose(this.initInfo, this.transport, this.summary.remoteSessionId)
      await this.releaseRuntimeResources()
      this.timeline.finishStreaming()
      this.updateSummary({ status: 'closed' }, { persist: false })
      this.options.onClosed?.(this.summary.id)
    })()
    return this.closing
  }

  private appendNotice(tone: 'info' | 'error', text: string): void {
    this.timeline.append({ kind: 'notice', id: randomUUID(), tone, text, createdAt: Date.now() })
  }

  private failSession(detail: string): void {
    this.appendNotice('error', detail)
    this.updateSummary({ status: 'error', error: detail })
    void this.close()
  }

  private registerOnSharedConnection(remoteSessionId: string): void {
    if (!this.connection || !this.connectionHandler) return
    if (this.registeredRemoteId && this.registeredRemoteId !== remoteSessionId) {
      this.connection.unregisterSession(this.registeredRemoteId, this.connectionHandler)
    }
    this.registeredRemoteId = remoteSessionId
    this.connection.registerSession(remoteSessionId, this.connectionHandler)
  }

  private async openRemoteSession(
    transport: JsonRpcStdioTransport,
    signal?: AbortSignal,
  ): Promise<{
    readonly meta: ParsedSessionMetadata
    readonly replayed: boolean
    readonly loadedCwd: string
  }> {
    const startRevision = this.workspaceTargetRevision
    const result = await openRemoteAcpSession({
      transport,
      initInfo: this.initInfo,
      cwd: this.activeCwd,
      additionalDirectories: this.additionalDirectories,
      ...(this.options.fallbackCwd !== undefined ? { fallbackCwd: this.options.fallbackCwd } : {}),
      mcpServers: this.mcpServers,
      resumeRemoteSessionId: this.options.resumeRemoteSessionId,
      cachedSnapshot: this.options.cachedSnapshot,
      initialUpdatedAt: this.options.initialUpdatedAt,
      timeline: this.timeline,
      isClosed: () => this.closed,
      registerOnSharedConnection: id => this.registerOnSharedConnection(id),
      ...(signal ? { signal } : {}),
    })
    if (this.workspaceTargetRevision === startRevision) this.workspaceRebindPending = false
    return result
  }

  private applyMetadata(
    meta: ParsedSessionMetadata,
    options?: { readonly silent?: boolean },
  ): void {
    this.selection.absorbMetadata(meta)
    const patch = buildSessionMetadataPatch(this.summary, meta)
    if (Object.keys(patch).length === 0) return
    if (options?.silent || this.selection.isMasked()) {
      this.summary = { ...this.summary, ...patch }
      return
    }
    this.updateSummary(patch)
  }

  private applyUpdate(update: NormalizedSessionUpdate): void {
    dispatchNormalizedAcpUpdate({
      update,
      timeline: this.timeline,
      fileStore: this.options.fileStore,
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
    this.summary = {
      ...this.summary,
      ...patch,
      updatedAt: options?.touchUpdatedAt === true ? Date.now() : this.summary.updatedAt,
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
