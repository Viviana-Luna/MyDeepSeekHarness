/**
 * 活动 ACP 会话底层协议辅助操作：承接 `session/resume` 快路径协商、
 * `session/load` 静默回放、`session/new` 建链、独立进程传输绑定与会话元数据补丁计算。
 * 供 `LiveAcpSessionClient` 调用，保持主状态机文件简洁易读。
 */
import { randomUUID } from 'node:crypto'
import type {
  AcpAuthMethod,
  AcpEngineProfile,
  AcpImageAttachment,
  AcpPermissionRequest,
  AcpSessionEvent,
  AcpSessionSummary,
} from '../types.d.ts'
import { buildAcpPromptBlocks, summarizeTitleFromAcpPrompt } from './image-attachments.ts'
import {
  buildInitializeParams,
  formatAcpAuthRequiredMessage,
  INITIALIZE_TIMEOUT_MS,
  isAcpAuthenticationError,
} from './probe.ts'
import { buildLaunchArgs } from './profiles.ts'
import { spawnAcpProcess, type ManagedAcpProcess } from './process-runner.ts'
import { JsonRpcStdioTransport } from './protocol.ts'
import {
  isCachedSnapshotFresh,
  mergeModelEfforts,
  type CachedAcpSessionSnapshot,
} from './session-snapshots.ts'
import type { AcpTimelineStore } from './timeline-store.ts'
import { pickAutoApproveOption } from './turbo-policy.ts'
import {
  mergeSessionUsage,
  normalizeSessionUpdate,
  parseInitializeResult,
  parsePermissionRequest,
  parseSessionMetadata,
  parseSessionUsage,
  type NormalizedSessionUpdate,
  type ParsedInitializeResult,
  type ParsedSessionMetadata,
} from './update-normalizer.ts'

/** 传给 ACP `session/new` 或 `session/load` 的标准 stdio MCP 服务器描述。 */
export interface AcpMcpServerEntry {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: readonly { readonly name: string; readonly value: string }[]
}

/** 单次会话级 ACP RPC 操作的默认超时（毫秒）。 */
export const SESSION_OP_TIMEOUT_MS = 30_000

/** 将会话启动异常归类为未认证提示或常规错误文案，供 `LiveAcpSessionClient.start` 复用。 */
export function formatAcpClientStartError(
  error: unknown,
  profile: Pick<AcpEngineProfile, 'name' | 'builtin'>,
  authMethods: readonly AcpAuthMethod[] | undefined,
): { readonly authRequired: boolean; readonly message: string } {
  const authRequired = isAcpAuthenticationError(error)
  if (authRequired) {
    return {
      authRequired: true,
      message: formatAcpAuthRequiredMessage(profile, authMethods),
    }
  }
  return {
    authRequired: false,
    message: error instanceof Error ? error.message : String(error),
  }
}

/** 序列化传给 ACP 引擎的 stdio MCP 服务器配置列表。 */
export function serializeMcpServers(entries: readonly AcpMcpServerEntry[]) {
  return entries.map(item => ({
    name: item.name,
    command: item.command,
    args: [...item.args],
    env: item.env.map(entry => ({ name: entry.name, value: entry.value })),
  }))
}

function isInvalidAdditionalDirectoriesError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  if (code === -32602) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /additionalDirectories|unknown\s+field|invalid\s+params|unrecognized\s+key/iu.test(message)
}

/** 携带可选 `additionalDirectories` 发起会话创建/恢复/加载 RPC，引擎不支持该字段时自动回退标准载荷。 */
export async function requestSessionWithMounts(input: {
  readonly transport: JsonRpcStdioTransport
  readonly method: 'session/new' | 'session/resume' | 'session/load'
  readonly baseParams: Record<string, unknown>
  readonly additionalDirectories: readonly string[]
  readonly signal?: AbortSignal
}): Promise<unknown> {
  const opts = {
    timeoutMs: SESSION_OP_TIMEOUT_MS,
    ...(input.signal ? { signal: input.signal } : {}),
  }
  if (input.additionalDirectories.length === 0) {
    return input.transport.request(input.method, input.baseParams, opts)
  }
  try {
    return await input.transport.request(
      input.method,
      { ...input.baseParams, additionalDirectories: [...input.additionalDirectories] },
      opts,
    )
  } catch (error) {
    if (input.signal?.aborted || !isInvalidAdditionalDirectoriesError(error)) throw error
    // 兼容尚未支持 `additionalDirectories` 参数的旧版外部 ACP CLI，自动降级为单 cwd 参数重试。
    return input.transport.request(input.method, input.baseParams, opts)
  }
}

async function loadRemoteAcpSessionWithFallback(input: {
  readonly transport: JsonRpcStdioTransport
  readonly resumeId: string
  readonly cwd: string
  readonly fallbackCwd: string | null | undefined
  readonly additionalDirectories: readonly string[]
  readonly mcpServers: ReturnType<typeof serializeMcpServers>
  readonly timeline: AcpTimelineStore
  readonly isClosed: () => boolean
  readonly registerOnSharedConnection: (remoteSessionId: string) => void
  readonly signal?: AbortSignal
}): Promise<{
  readonly meta: ParsedSessionMetadata
  readonly replayed: boolean
  readonly loadedCwd: string
}> {
  const { transport, resumeId, cwd, additionalDirectories, mcpServers, timeline, signal } = input
  timeline.clear()
  timeline.beginReplay()
  input.registerOnSharedConnection(resumeId)
  try {
    const raw = await requestSessionWithMounts({
      transport,
      method: 'session/load',
      baseParams: { sessionId: resumeId, cwd, mcpServers },
      additionalDirectories,
      ...(signal ? { signal } : {}),
    })
    timeline.endReplay()
    return {
      meta: { ...parseSessionMetadata(raw), remoteSessionId: resumeId },
      replayed: true,
      loadedCwd: cwd,
    }
  } catch (error) {
    const canFallback =
      !input.isClosed() &&
      !signal?.aborted &&
      Boolean(input.fallbackCwd) &&
      input.fallbackCwd !== cwd
    if (canFallback) {
      try {
        // 兼容按旧路径分桶索引历史的外部 CLI：主路径加载失败时退回仍存在的原目录尝试恢复。
        timeline.clear()
        const fallbackAdditional = [cwd, ...additionalDirectories].filter(
          dir => dir !== input.fallbackCwd,
        )
        const fallbackRaw = await requestSessionWithMounts({
          transport,
          method: 'session/load',
          baseParams: { sessionId: resumeId, cwd: input.fallbackCwd!, mcpServers },
          additionalDirectories: fallbackAdditional,
          ...(signal ? { signal } : {}),
        })
        timeline.endReplay()
        return {
          meta: { ...parseSessionMetadata(fallbackRaw), remoteSessionId: resumeId },
          replayed: true,
          loadedCwd: input.fallbackCwd!,
        }
      } catch {
        // 回退也失败时继续抛出主路径原始错误。
      }
    }
    timeline.endReplay()
    throw error
  }
}

/** 协商建立或恢复远端 ACP 会话：命中新鲜本地缓存且引擎支持时走 `session/resume` 毫秒级秒开，否则静默回放 `session/load` 或新建。 */
export async function openRemoteAcpSession(input: {
  readonly transport: JsonRpcStdioTransport
  readonly initInfo: ParsedInitializeResult | undefined
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly fallbackCwd?: string | null
  readonly mcpServers: readonly AcpMcpServerEntry[]
  readonly resumeRemoteSessionId: string | null | undefined
  readonly cachedSnapshot: CachedAcpSessionSnapshot | null | undefined
  readonly initialUpdatedAt: number | null | undefined
  readonly timeline: AcpTimelineStore
  readonly isClosed: () => boolean
  readonly registerOnSharedConnection: (remoteSessionId: string) => void
  readonly signal?: AbortSignal
}): Promise<{
  readonly meta: ParsedSessionMetadata
  readonly replayed: boolean
  readonly loadedCwd: string
}> {
  const { transport, initInfo, cwd, timeline, signal } = input
  const additionalDirectories = input.additionalDirectories ?? []
  const mcpServers = serializeMcpServers(input.mcpServers)
  const resumeId = input.resumeRemoteSessionId
  if (
    resumeId &&
    initInfo?.supportsResume &&
    isCachedSnapshotFresh(input.cachedSnapshot, input.initialUpdatedAt)
  ) {
    input.registerOnSharedConnection(resumeId)
    try {
      const raw = await requestSessionWithMounts({
        transport,
        method: 'session/resume',
        baseParams: { sessionId: resumeId, cwd, mcpServers },
        additionalDirectories,
        ...(signal ? { signal } : {}),
      })
      return {
        meta: { ...parseSessionMetadata(raw), remoteSessionId: resumeId },
        replayed: false,
        loadedCwd: cwd,
      }
    } catch (error) {
      if (input.isClosed() || signal?.aborted) throw error
      // 远端拒绝 resume 时清空预水合缓存并自动降级至全量 session/load。
      timeline.clear()
    }
  }
  if (resumeId && initInfo?.supportsLoad) {
    return loadRemoteAcpSessionWithFallback({
      transport,
      resumeId,
      cwd,
      fallbackCwd: input.fallbackCwd,
      additionalDirectories,
      mcpServers,
      timeline,
      isClosed: input.isClosed,
      registerOnSharedConnection: input.registerOnSharedConnection,
      ...(signal ? { signal } : {}),
    })
  }
  if (resumeId) {
    throw new Error('当前 ACP 引擎不支持恢复历史会话，请新建会话')
  }
  const raw = await requestSessionWithMounts({
    transport,
    method: 'session/new',
    baseParams: { cwd, mcpServers },
    additionalDirectories,
    ...(signal ? { signal } : {}),
  })
  const meta = parseSessionMetadata(raw)
  if (!meta.remoteSessionId) throw new Error('ACP 服务端未返回有效 sessionId')
  input.registerOnSharedConnection(meta.remoteSessionId)
  return { meta, replayed: false, loadedCwd: cwd }
}

/** 向远端 ACP 会话发送模型、推理强度或操作模式切换 RPC，返回解析后的元数据补丁。 */
export async function updateRemoteAcpOption(input: {
  readonly transport: JsonRpcStdioTransport
  readonly method: string
  readonly params: Record<string, unknown>
  readonly signal: AbortSignal
}): Promise<ParsedSessionMetadata> {
  const raw = await input.transport.request(input.method, input.params, {
    timeoutMs: SESSION_OP_TIMEOUT_MS,
    signal: input.signal,
  })
  return parseSessionMetadata(raw)
}

/** 启动独立 ACP 外部进程、绑定传输事件并完成 `initialize` 握手，返回进程、传输通道与初始化能力摘要。 */
export async function launchStandaloneAcpTransport(input: {
  readonly profile: AcpEngineProfile
  readonly cwd: string
  readonly signal: AbortSignal
  readonly wireTransport: (transport: JsonRpcStdioTransport, proc: ManagedAcpProcess) => void
}): Promise<{
  readonly proc: ManagedAcpProcess
  readonly transport: JsonRpcStdioTransport
  readonly initInfo: ParsedInitializeResult
}> {
  const proc = await spawnAcpProcess({
    command: input.profile.command,
    args: buildLaunchArgs(input.profile),
    cwd: input.cwd,
    builtin: input.profile.builtin,
  })
  const transport = new JsonRpcStdioTransport(proc.stdin, proc.stdout)
  input.wireTransport(transport, proc)
  const initRaw = await transport.request('initialize', buildInitializeParams(), {
    timeoutMs: INITIALIZE_TIMEOUT_MS,
    signal: input.signal,
  })
  return { proc, transport, initInfo: parseInitializeResult(initRaw) }
}

/** 根据远端返回的元数据增量构造摘要补丁，保留既有模型的单模型推理强度与剩余额度。 */
export function buildSessionMetadataPatch(
  currentSummary: AcpSessionSummary,
  meta: ParsedSessionMetadata,
): Partial<AcpSessionSummary> {
  const patch: Partial<AcpSessionSummary> = {}
  if (meta.currentModelId) patch.currentModelId = meta.currentModelId
  if (meta.availableModels.length > 0) {
    patch.availableModels = mergeModelEfforts(currentSummary.availableModels, meta.availableModels)
  }
  if (meta.availableThoughtLevels.length > 0) {
    patch.availableThoughtLevels = meta.availableThoughtLevels
  }
  if (meta.currentThoughtLevelId) {
    patch.currentThoughtLevelId = meta.currentThoughtLevelId
  } else if (
    meta.hasConfigOptions &&
    meta.availableModels.length > 0 &&
    meta.availableThoughtLevels.length === 0
  ) {
    // 完整 configOptions 返回中不再包含 thought_level（如切换至不支持强度的模型），立即清空强度态。
    patch.currentThoughtLevelId = null
    patch.availableThoughtLevels = []
  }
  if (meta.currentModeId) patch.currentModeId = meta.currentModeId
  if (meta.availableModes.length > 0) patch.availableModes = meta.availableModes
  return patch
}

/** 将独立子进程传输通道的通知、反向权限/表单提问请求与意外退出事件绑定到会话状态机。 */
export function wireStandaloneAcpTransport(input: {
  readonly transport: JsonRpcStdioTransport
  readonly proc: ManagedAcpProcess
  readonly isClosed: () => boolean
  readonly onUpdate: (update: NormalizedSessionUpdate) => void
  readonly onPermissionRequest: (
    params: unknown,
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>
  readonly onElicitationRequest: (
    params: unknown,
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>
  readonly onUnexpectedExit: (detail: string) => void
}): void {
  const {
    transport,
    proc,
    isClosed,
    onUpdate,
    onPermissionRequest,
    onElicitationRequest,
    onUnexpectedExit,
  } = input
  transport.onNotification((method, params) => {
    if (method === 'session/update') onUpdate(normalizeSessionUpdate(params))
  })
  transport.onServerRequest(async (method, params, signal) => {
    if (method === 'session/request_permission') {
      return onPermissionRequest(params, signal)
    }
    if (method === 'elicitation/create') {
      return onElicitationRequest(params, signal)
    }
    const error = new Error(`客户端未实现方法：${method}`) as Error & { code?: number }
    error.code = -32601
    throw error
  })
  void proc.exited.then(
    ({ code, signal }) => {
      if (isClosed()) return
      const tail = proc.stderrTail()
      const detail = tail
        ? `ACP 进程意外退出（退出码 ${String(code ?? signal ?? '未知')}）：${tail.slice(0, 300)}`
        : `ACP 进程意外退出（退出码 ${String(code ?? signal ?? '未知')}）`
      onUnexpectedExit(detail)
    },
    error => {
      if (isClosed()) return
      onUnexpectedExit(error instanceof Error ? error.message : String(error))
    },
  )
}

/** 将归一化后的 `session/update` 增量路由到时间轴存储或会话摘要更新。 */
export function dispatchNormalizedAcpUpdate(input: {
  readonly update: NormalizedSessionUpdate
  readonly timeline: AcpTimelineStore
  readonly currentUsage: AcpSessionSummary['usage']
  readonly applyMetadata: (meta: ParsedSessionMetadata) => void
  readonly updateSummary: (
    patch: Partial<AcpSessionSummary>,
    options?: { readonly persist?: boolean; readonly touchUpdatedAt?: boolean },
  ) => void
}): void {
  const { update, timeline, currentUsage, applyMetadata, updateSummary } = input
  if (update.kind === 'ignore') return
  if (update.kind === 'user-chunk') {
    timeline.appendUserChunk(update.text, update.images)
    return
  }
  if (update.kind === 'thought-chunk') return timeline.appendThoughtChunk(update.text)
  if (update.kind === 'assistant-chunk') return timeline.appendAssistantChunk(update.text)
  if (update.kind === 'tool') return timeline.upsertToolCall(update)
  if (update.kind === 'plan') return timeline.upsertPlan(update)
  if (update.kind === 'mode-changed') return updateSummary({ currentModeId: update.modeId })
  if (update.kind === 'options-changed') {
    return applyMetadata({
      remoteSessionId: null,
      currentModelId: update.currentModelId ?? null,
      availableModels: update.availableModels ?? [],
      modelConfigId: update.modelConfigId ?? null,
      currentThoughtLevelId: update.currentThoughtLevelId ?? null,
      availableThoughtLevels: update.availableThoughtLevels ?? [],
      thoughtLevelConfigId: update.thoughtLevelConfigId ?? null,
      currentModeId: update.currentModeId ?? null,
      availableModes: update.availableModes ?? [],
      modeConfigId: update.modeConfigId ?? null,
      hasConfigOptions: update.hasConfigOptions ?? false,
    })
  }
  if (update.kind === 'usage-update') {
    const nextUsage = mergeSessionUsage(currentUsage, update.usage)
    // 用量读数未实质变化时跳过广播；变化时也不推进 updatedAt 或触发历史落盘，避免侧栏与磁盘抖动。
    if (nextUsage !== currentUsage) {
      updateSummary({ usage: nextUsage }, { persist: false })
    }
    return
  }
  if (update.kind === 'commands-updated') {
    updateSummary({ availableCommands: update.commands })
  }
}

interface PendingPermissionEntry {
  readonly view: AcpPermissionRequest
  resolve(outcome: Record<string, unknown>): void
  cleanup(): void
}

/** 单会话的引擎反向权限审批挂起队列，支持 Turbo 自动放行、单条答复与取消时批量清理。 */
export class AcpPermissionQueue {
  private readonly pending = new Map<string, PendingPermissionEntry>()

  constructor(private readonly emit: (event: AcpSessionEvent) => void) {}

  /** 返回当前挂起待确认权限列表的不可变副本。 */
  snapshot(): AcpPermissionRequest[] {
    return [...this.pending.values()].map(item => structuredClone(item.view))
  }

  /** 答复指定权限请求；若已过期或不存在返回 `false`。 */
  respond(requestId: string, optionId: string | null): boolean {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    this.pending.delete(requestId)
    entry.cleanup()
    this.emit({ type: 'permission-resolved', requestId })
    const outcome = optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId }
    entry.resolve({ outcome })
    return true
  }

  /** 批量取消全部在途权限请求并释放信号监听。 */
  cancelAll(): void {
    for (const [requestId, entry] of this.pending) {
      entry.cleanup()
      this.pending.delete(requestId)
      this.emit({ type: 'permission-resolved', requestId })
      entry.resolve({ outcome: { outcome: 'cancelled' } })
    }
  }

  /** 开启 Turbo 模式时立即放行所有存在自动批准选项的在途权限请求。 */
  flushInTurbo(): void {
    for (const [requestId, entry] of this.pending) {
      const autoOption = pickAutoApproveOption(entry.view.options)
      if (!autoOption) continue
      this.pending.delete(requestId)
      entry.cleanup()
      this.emit({ type: 'permission-resolved', requestId })
      entry.resolve({ outcome: { outcome: 'selected', optionId: autoOption.optionId } })
    }
  }

  /** 接收一条 ACP `session/request_permission` 请求并挂起等待界面或 Turbo 策略裁决。 */
  request(input: {
    readonly params: unknown
    readonly signal: AbortSignal
    readonly closed: boolean
    readonly turbo: boolean
  }): Promise<Record<string, unknown>> {
    if (input.closed || input.signal.aborted) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    }
    const requestId = randomUUID()
    const view = parsePermissionRequest(requestId, input.params)
    if (input.turbo) {
      const autoOption = pickAutoApproveOption(view.options)
      if (autoOption) {
        return Promise.resolve({ outcome: { outcome: 'selected', optionId: autoOption.optionId } })
      }
    }
    return new Promise(resolve => {
      const onAbort = (): void => {
        const item = this.pending.get(requestId)
        if (!item) return
        this.pending.delete(requestId)
        item.cleanup()
        this.emit({ type: 'permission-resolved', requestId })
        resolve({ outcome: { outcome: 'cancelled' } })
      }
      const cleanup = (): void => {
        input.signal.removeEventListener('abort', onAbort)
      }
      input.signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, { view, resolve, cleanup })
      this.emit({ type: 'permission-added', permission: structuredClone(view) })
    })
  }
}

/** 单轮 ACP `session/prompt` 执行所需上下文与回调集合。 */
export interface RunSingleAcpPromptInput {
  readonly profile: Pick<AcpEngineProfile, 'name' | 'builtin'>
  readonly text: string
  readonly images: readonly AcpImageAttachment[]
  readonly hasMoreQueued: () => boolean
  readonly ensureReady: () => Promise<void>
  readonly beforePrompt?: () => Promise<void>
  readonly isClosed: () => boolean
  readonly getTransport: () => JsonRpcStdioTransport | undefined
  readonly getSummary: () => AcpSessionSummary
  readonly getAuthMethods?: () => readonly AcpAuthMethod[] | undefined
  readonly timeline: AcpTimelineStore
  readonly bridgeAgent: { setStatus(status: 'idle' | 'running'): void } | undefined
  readonly markPromptSubmitted: () => void
  readonly updateSummary: (
    patch: Partial<AcpSessionSummary>,
    options?: { readonly persist?: boolean; readonly touchUpdatedAt?: boolean },
  ) => void
  readonly onAuthFailure?: () => void
  readonly onSnapshotDirty: () => void
  readonly signal?: AbortSignal
}

/** 执行单轮 ACP `session/prompt` 请求，维护时间轴追加、运行状态流转与快照脏标记。 */
export async function runSingleAcpPromptTurn(input: RunSingleAcpPromptInput): Promise<void> {
  await input.ensureReady()
  await input.beforePrompt?.()
  const transport = input.getTransport()
  const initialSummary = input.getSummary()
  if (input.isClosed() || !transport || !initialSummary.remoteSessionId) {
    throw new Error('ACP 会话尚未就绪或已关闭')
  }
  const promptBlocks = buildAcpPromptBlocks(input.text, input.images)
  if (promptBlocks.length === 0) throw new Error('ACP 消息内容与图片不能同时为空')
  const now = Date.now()
  input.timeline.finishStreaming()
  input.markPromptSubmitted()
  if (initialSummary.title === '新 ACP 会话') {
    input.updateSummary(
      { title: summarizeTitleFromAcpPrompt(input.text, input.images) },
      { touchUpdatedAt: true },
    )
  }
  input.timeline.append({
    kind: 'user',
    id: randomUUID(),
    text: input.text,
    ...(input.images.length > 0 ? { images: [...input.images] } : {}),
    createdAt: now,
  })
  input.updateSummary({ status: 'running', error: null }, { touchUpdatedAt: true })
  input.bridgeAgent?.setStatus('running')
  try {
    const promptResult = await transport.request(
      'session/prompt',
      {
        sessionId: initialSummary.remoteSessionId,
        prompt: promptBlocks,
      },
      input.signal ? { signal: input.signal } : {},
    )
    const promptUsage = parseSessionUsage(promptResult)
    input.timeline.finishStreaming()
    if (!input.isClosed()) {
      const current = input.getSummary()
      input.updateSummary(
        {
          status: input.hasMoreQueued() ? 'running' : 'idle',
          error: null,
          ...(promptUsage ? { usage: mergeSessionUsage(current.usage, promptUsage) } : {}),
        },
        { touchUpdatedAt: true },
      )
    }
  } catch (error) {
    input.timeline.finishStreaming()
    const authRequired = isAcpAuthenticationError(error)
    let message = error instanceof Error ? error.message : String(error)
    if (authRequired) {
      input.onAuthFailure?.()
      message = formatAcpAuthRequiredMessage(input.profile, input.getAuthMethods?.())
    }
    input.timeline.append({
      kind: 'notice',
      id: randomUUID(),
      tone: 'error',
      text: message,
      ...(authRequired ? { authRequired: true } : {}),
      createdAt: Date.now(),
    })
    if (!input.isClosed()) {
      input.updateSummary(
        { status: input.hasMoreQueued() ? 'running' : 'idle', error: message },
        { touchUpdatedAt: true },
      )
    }
  } finally {
    if (!input.hasMoreQueued()) input.bridgeAgent?.setStatus('idle')
    input.onSnapshotDirty()
  }
}
