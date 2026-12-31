/**
 * ACP 活动会话工作区动态重绑编排：运行在后台 Runtime。
 * 在项目挂载路径发生增删后，于下一轮 Prompt 发起前按目标修订号循环向远端引擎重绑
 * `cwd` 与附加挂载目录，保护时间轴免受部分/空回放破坏并在需要时补发完整快照。
 */
import { randomUUID } from 'node:crypto'
import type { AcpAuthMethod, AcpEngineProfile, AcpSessionSummary } from '../types.d.ts'
import type { AcpBridgeAgentHandle } from './bridge-agent.ts'
import {
  formatAcpClientStartError,
  launchStandaloneAcpTransport,
  requestSessionWithMounts,
  serializeMcpServers,
  wireStandaloneAcpTransport,
  type AcpMcpServerEntry,
} from './client-session-ops.ts'
import type { AcpScopedLeaseHandle, CreateAcpSessionClientOptions } from './client-types.ts'
import type { AcpConnectionSessionHandler, AcpEngineConnection } from './engine-pool.ts'
import type { ManagedAcpProcess } from './process-runner.ts'
import type { JsonRpcStdioTransport } from './protocol.ts'
import type { AcpTimelineStore } from './timeline-store.ts'
import {
  normalizeSessionUpdate,
  parseSessionMetadata,
  type NormalizedSessionUpdate,
  type ParsedInitializeResult,
  type ParsedSessionMetadata,
} from './update-normalizer.ts'

/** 底层共享连接或独立进程通道向会话状态机上报事件与反向请求的统一回调。 */
export interface AcpTransportCallbacks {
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
  readonly onTerminalRequest: (
    method: string,
    params: unknown,
    signal: AbortSignal,
  ) => Promise<Record<string, unknown>>
  readonly onFatalError: (detail: string) => void
}

function createSharedConnectionHandler(
  callbacks: AcpTransportCallbacks,
): AcpConnectionSessionHandler {
  return {
    onUpdate: params => {
      if (!callbacks.isClosed()) callbacks.onUpdate(normalizeSessionUpdate(params))
    },
    onPermissionRequest: callbacks.onPermissionRequest,
    onElicitationRequest: callbacks.onElicitationRequest,
    onTerminalRequest: callbacks.onTerminalRequest,
    onConnectionLost: detail => {
      if (!callbacks.isClosed()) callbacks.onFatalError(detail)
    },
  }
}

/** 统一解析或启动活动 ACP 会话的底层连接、传输通道与桥接资源，关闭竞态下立即回收。 */
export async function attachAcpClientTransport(input: {
  readonly options: Pick<
    CreateAcpSessionClientOptions,
    'profile' | 'connection' | 'resolveResources'
  >
  readonly activeCwd: string
  readonly callbacks: AcpTransportCallbacks
  readonly signal: AbortSignal
}): Promise<{
  readonly proc?: ManagedAcpProcess
  readonly connection?: AcpEngineConnection
  readonly connectionHandler?: AcpConnectionSessionHandler
  readonly mcpServers?: readonly AcpMcpServerEntry[]
  readonly bridgeAgent?: AcpBridgeAgentHandle
  readonly scopedLease?: AcpScopedLeaseHandle
  readonly transport: JsonRpcStdioTransport
  readonly initInfo: ParsedInitializeResult
}> {
  const { options, activeCwd, callbacks, signal } = input
  if (!options.resolveResources && options.connection) {
    return {
      connection: options.connection,
      transport: options.connection.transport,
      initInfo: options.connection.initInfo,
      connectionHandler: createSharedConnectionHandler(callbacks),
    }
  }
  if (!options.resolveResources) {
    const launched = await launchStandaloneAcpTransport({
      profile: options.profile,
      cwd: activeCwd,
      signal,
      wireTransport: (transport, proc) =>
        wireStandaloneAcpTransport({
          transport,
          proc,
          isClosed: callbacks.isClosed,
          onUpdate: callbacks.onUpdate,
          onPermissionRequest: callbacks.onPermissionRequest,
          onElicitationRequest: callbacks.onElicitationRequest,
          onTerminalRequest: callbacks.onTerminalRequest,
          onUnexpectedExit: callbacks.onFatalError,
        }),
    })
    return { proc: launched.proc, transport: launched.transport, initInfo: launched.initInfo }
  }
  const resources = await options.resolveResources(signal)
  if (callbacks.isClosed()) {
    resources.scopedLease?.revoke()
    await resources.bridgeAgent?.dispose().catch(() => undefined)
    throw new Error('ACP 会话已关闭')
  }
  resources.bridgeAgent?.setCwd(activeCwd)
  return {
    mcpServers: resources.mcpServers,
    ...(resources.bridgeAgent ? { bridgeAgent: resources.bridgeAgent } : {}),
    ...(resources.scopedLease ? { scopedLease: resources.scopedLease } : {}),
    connection: resources.connection,
    transport: resources.connection.transport,
    initInfo: resources.connection.initInfo,
    connectionHandler: createSharedConnectionHandler(callbacks),
  }
}

/** 统一释放活动 ACP 会话占用的共享连接注册、租约、桥接 Agent 或独立进程资源。 */
export async function disposeAcpRuntimeResources(input: {
  readonly connection: AcpEngineConnection | undefined
  readonly connectionHandler: AcpConnectionSessionHandler | undefined
  readonly registeredRemoteId: string | null
  readonly scopedLease: AcpScopedLeaseHandle | undefined
  readonly bridgeAgent: AcpBridgeAgentHandle | undefined
  readonly transport: JsonRpcStdioTransport | undefined
  readonly proc: ManagedAcpProcess | undefined
}): Promise<void> {
  if (input.connection && input.connectionHandler && input.registeredRemoteId) {
    input.connection.unregisterSession(input.registeredRemoteId, input.connectionHandler)
  }
  input.scopedLease?.revoke()
  await input.bridgeAgent?.dispose().catch(() => undefined)
  if (!input.connection) {
    input.transport?.close('ACP 会话已关闭')
    await input.proc?.close()
  }
}

/** 统一处理 `LiveAcpSessionClient.start` 失败分支：分离态保留错误时间轴，否则收尾关闭并包装错误码。 */
export async function handleAcpStartFailure(input: {
  readonly error: unknown
  readonly profile: Pick<AcpEngineProfile, 'name' | 'builtin'>
  readonly authMethods: readonly AcpAuthMethod[] | undefined
  readonly detached: boolean
  readonly isClosed: () => boolean
  readonly timeline: AcpTimelineStore
  readonly releaseRuntimeResources: () => Promise<void>
  readonly updateSummary: (patch: Partial<AcpSessionSummary>) => void
  readonly getSummary: () => AcpSessionSummary
  readonly close: () => Promise<void>
}): Promise<AcpSessionSummary> {
  const { authRequired, message } = formatAcpClientStartError(
    input.error,
    input.profile,
    input.authMethods,
  )
  if (input.detached && !input.isClosed()) {
    await input.releaseRuntimeResources()
    input.timeline.append({
      kind: 'notice',
      id: randomUUID(),
      tone: 'error',
      text: `恢复 ACP 会话失败：${message}`,
      ...(authRequired ? { authRequired: true } : {}),
      createdAt: Date.now(),
    })
    input.updateSummary({ status: 'error', error: message })
    return input.getSummary()
  }
  if (!input.isClosed()) input.updateSummary({ status: 'error', error: message })
  await input.close()
  const wrapped = new Error(message, { cause: input.error }) as Error & { code?: number }
  if (authRequired) wrapped.code = -32000
  throw wrapped
}

/** 统一发送可选 `session/close` 通知并回收底层连接与子进程资源。 */
export async function sendOptionalRemoteClose(
  initInfo: ParsedInitializeResult | undefined,
  transport: JsonRpcStdioTransport | undefined,
  remoteSessionId: string | null,
): Promise<void> {
  if (!initInfo?.supportsClose || !transport || !remoteSessionId) return
  await transport
    .request('session/close', { sessionId: remoteSessionId }, { timeoutMs: 2_000 })
    .catch(() => undefined)
}

/** 工作区重绑远端 ACP 会话后的结构化结果。 */
export type RebindRemoteAcpWorkspaceResult =
  | {
      readonly status: 'rebound'
      readonly meta: ParsedSessionMetadata
      readonly replayed: boolean
    }
  | { readonly status: 'unsupported' }
  | { readonly status: 'failed'; readonly error: unknown }

/** 工作区挂载路径变化后，向远端引擎重绑当前会话的 `cwd` 与附加挂载目录。 */
export async function rebindRemoteAcpWorkspace(input: {
  readonly transport: JsonRpcStdioTransport
  readonly initInfo: ParsedInitializeResult | undefined
  readonly remoteSessionId: string
  readonly cwd: string
  readonly additionalDirectories: readonly string[]
  readonly mcpServers: readonly AcpMcpServerEntry[]
  readonly timeline: AcpTimelineStore
  readonly signal?: AbortSignal
}): Promise<RebindRemoteAcpWorkspaceResult> {
  const mcpServers = serializeMcpServers(input.mcpServers, input.initInfo?.mcpCapabilities)
  let lastError: unknown
  let attempted = false
  if (input.initInfo?.supportsResume) {
    attempted = true
    try {
      const raw = await requestSessionWithMounts({
        transport: input.transport,
        method: 'session/resume',
        baseParams: { sessionId: input.remoteSessionId, cwd: input.cwd, mcpServers },
        additionalDirectories: input.additionalDirectories,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      return { status: 'rebound', meta: parseSessionMetadata(raw), replayed: false }
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason
      lastError = error
    }
  }
  if (input.initInfo?.supportsLoad) {
    attempted = true
    const previous = input.timeline.snapshot()
    input.timeline.clear()
    input.timeline.beginReplay()
    try {
      const raw = await requestSessionWithMounts({
        transport: input.transport,
        method: 'session/load',
        baseParams: { sessionId: input.remoteSessionId, cwd: input.cwd, mcpServers },
        additionalDirectories: input.additionalDirectories,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      input.timeline.endReplay()
      input.timeline.finishStreaming()
      // 引擎对已打开会话执行 session/load 时可能不再重发历史块，需还原既有时间轴防止清空历史。
      if (input.timeline.length === 0 && previous.length > 0) {
        input.timeline.hydrate(previous)
        return { status: 'rebound', meta: parseSessionMetadata(raw), replayed: false }
      }
      return { status: 'rebound', meta: parseSessionMetadata(raw), replayed: true }
    } catch (error) {
      input.timeline.endReplay()
      // 无论部分回放是否已产生条目，失败后均无条件还原完整旧时间轴，避免残留半截历史。
      input.timeline.clear()
      if (previous.length > 0) input.timeline.hydrate(previous)
      if (input.signal?.aborted) throw input.signal.reason
      lastError = error
    }
  }
  return attempted ? { status: 'failed', error: lastError } : { status: 'unsupported' }
}

/** 按目标修订号循环执行待决工作区重绑，直到远端与最新挂载目录对齐或显式失败。 */
export async function runPendingAcpWorkspaceRebind(input: {
  readonly isPending: () => boolean
  readonly isClosed: () => boolean
  readonly getRevision: () => number
  readonly clearPendingIfRevision: (revision: number) => void
  readonly getContext: () => {
    readonly transport: JsonRpcStdioTransport | undefined
    readonly initInfo: ParsedInitializeResult | undefined
    readonly remoteSessionId: string | null
    readonly cwd: string
    readonly additionalDirectories: readonly string[]
    readonly mcpServers: readonly AcpMcpServerEntry[]
  }
  readonly timeline: AcpTimelineStore
  readonly signal: AbortSignal
  readonly beforeAttempt?: () => void
  readonly applyMetadata: (meta: ParsedSessionMetadata) => Promise<void> | void
  readonly emitSnapshot: () => void
}): Promise<void> {
  while (input.isPending() && !input.isClosed()) {
    const ctx = input.getContext()
    if (!ctx.transport || !ctx.remoteSessionId) return
    const attemptRevision = input.getRevision()
    input.beforeAttempt?.()
    // oxlint-disable-next-line no-await-in-loop -- 重绑期间若目标再次变更需按序循环至最新修订。
    const result = await rebindRemoteAcpWorkspace({
      transport: ctx.transport,
      initInfo: ctx.initInfo,
      remoteSessionId: ctx.remoteSessionId,
      cwd: ctx.cwd,
      additionalDirectories: [...ctx.additionalDirectories],
      mcpServers: ctx.mcpServers,
      timeline: input.timeline,
      signal: input.signal,
    })
    if (input.isClosed()) return
    if (result.status === 'failed') {
      throw new Error('切换 ACP 工作区挂载路径失败，请重试或重新打开该会话', {
        cause: result.error,
      })
    }
    if (result.status === 'unsupported') {
      input.clearPendingIfRevision(attemptRevision)
      input.timeline.append({
        kind: 'notice',
        id: randomUUID(),
        tone: 'info',
        text: '当前 ACP 引擎不支持实时切换工作区目录，重新打开会话后将使用最新挂载路径。',
        createdAt: Date.now(),
      })
      return
    }
    // oxlint-disable-next-line no-await-in-loop -- 重绑完成后须先恢复会话模型与推理强度再下发快照。
    await input.applyMetadata(result.meta)
    if (result.replayed) input.emitSnapshot()
    input.clearPendingIfRevision(attemptRevision)
  }
}
