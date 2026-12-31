/**
 * 主进程 Host 级实时事件流投影器。
 * 运行在 Electron 主进程；复用固定多路复用载体订阅 `$events` 与 `workspace/follow` 两条逻辑流，
 * 将运行核心事件投影为桌面端 Host/Session 帧，并在内存中维护当前流的待用户交互关联表；
 * 所有资源随调用方传入的 `AbortSignal` 终止时自动释放。
 */

import type { DesktopHostFrame } from '../../shared/host-live.ts'
import { parseDesktopHostFrame } from '../../shared/host-live.ts'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { parseDesktopSessionFrame } from '../../shared/session-live.ts'
import { boundedString, isRecord, type UnknownRecord } from '../../shared/validation.ts'
import {
  parseDesktopWorkspaceListResult,
  type DesktopWorkspaceListResult,
} from '../../shared/workspace-capabilities.ts'
import {
  followDshRemoteStreams,
  type DshRemoteStreamResult,
  type OpenRemoteStreamSocket,
  type RemoteStreamSocket,
  type RemoteStreamSocketOptions,
} from './remote-stream.ts'

const IDENTIFIER_MAX_LENGTH = 512
const HOST_HOME_MAX_LENGTH = 16 * 1024
const BASELINE_READ_TIMEOUT_MS = 15_000

/** Host 事件流单帧允许的最大字节数（8 MiB）。 */
export const HOST_EVENT_STREAM_MAX_FRAME_BYTES = 8 * 1024 * 1024

/** Host 事件流的终态结果类型。 */
export type DshHostEventStreamResult = DshRemoteStreamResult

/** Host 事件流载体连接选项类型。 */
export type HostEventStreamSocketOptions = RemoteStreamSocketOptions

/** Host 事件流载体连接接口类型。 */
export type HostEventStreamSocket = RemoteStreamSocket

/** 打开 Host 事件流载体的工厂函数类型。 */
export type OpenHostEventStreamSocket = OpenRemoteStreamSocket

/** Remote waterfall 交互请求对应的主进程内部应答关联标识（严禁透传至 renderer）。 */
export interface DshRemoteInteractionTarget {
  readonly clientId: string
  readonly eventId: string
  readonly event: 'approval/request' | 'user-questions/request'
}

/** 订阅 Host 级 `$events` 与 `workspace/follow` 实时流的输入参数。 */
export interface FollowDshHostEventStreamOptions {
  readonly targetUrl: URL
  readonly cookie?: string
  readonly signal: AbortSignal
  readonly onFrame: (frame: DesktopHostFrame) => void | Promise<void>
  readonly onSessionFrame?: (
    frame: DesktopSessionFrame,
    target: DshRemoteInteractionTarget,
  ) => void | Promise<void>
  readonly openSocket?: OpenHostEventStreamSocket
}

/** 一次性读取 `workspace/follow` 初始基线的输入参数。 */
export interface ReadDshWorkspaceBaselineOptions {
  readonly targetUrl: URL
  readonly cookie?: string
  readonly signal?: AbortSignal
  readonly openSocket?: OpenHostEventStreamSocket
}

interface TrackedInteraction {
  readonly sessionId: string
  readonly kind: 'approval' | 'question'
}

function hostProtocolError(detail: string): Error {
  return new Error(`MyDSH 运行核心 事件流协议错误：${detail}`)
}

async function emitValidHostFrame(
  rawFrame: unknown,
  onFrame: FollowDshHostEventStreamOptions['onFrame'],
): Promise<void> {
  const frame = parseDesktopHostFrame(rawFrame)
  if (frame !== null) await onFrame(frame)
}

function emitSequential<T>(
  items: readonly T[],
  emit: (item: T) => void | Promise<void>,
): Promise<void> {
  // Workspace 基线必须严格保持运行核心返回的排列顺序逐条投递。
  return items.reduce<Promise<void>>(
    (chain, item) => chain.then(() => emit(item)),
    Promise.resolve(),
  )
}

async function projectWorkspaceBaseline(
  rawBaseline: unknown,
  onFrame: FollowDshHostEventStreamOptions['onFrame'],
): Promise<void> {
  const baseline = parseDesktopWorkspaceListResult(rawBaseline)
  await emitSequential(baseline.items, workspace =>
    onFrame({ type: 'host/workspace-changed', workspace }),
  )
  await onFrame({
    type: 'host/workspace-order-changed',
    workspaceIds: baseline.items.map(workspace => workspace.workspaceId),
  })
  await onFrame({
    type: 'host/archived-sessions-changed',
    archivedSessionIds: baseline.archivedSessionIds,
  })
}

async function projectWorkspaceFollowItem(
  input: unknown,
  onFrame: FollowDshHostEventStreamOptions['onFrame'],
): Promise<void> {
  if (!isRecord(input) || typeof input.type !== 'string') {
    throw hostProtocolError('收到无效的 workspace/follow 帧')
  }
  switch (input.type) {
    case 'baseline':
    case 'replace':
      await projectWorkspaceBaseline(input.value, onFrame)
      return
    case 'upsert':
      await emitValidHostFrame(
        { type: 'host/workspace-changed', workspace: input.workspace },
        onFrame,
      )
      return
    case 'remove':
      await emitValidHostFrame(
        { type: 'host/workspace-removed', workspaceId: input.workspaceId },
        onFrame,
      )
      return
    case 'order':
      await emitValidHostFrame(
        { type: 'host/workspace-order-changed', workspaceIds: input.workspaceIds },
        onFrame,
      )
      return
    case 'archived':
      await emitValidHostFrame(
        {
          type: 'host/archived-sessions-changed',
          archivedSessionIds: input.archivedSessionIds,
        },
        onFrame,
      )
      return
    default:
      return
  }
}

function buildWaterfallInput(
  event: 'approval/request' | 'user-questions/request',
  sessionId: string,
  eventId: string,
  request: UnknownRecord,
): UnknownRecord {
  if (event === 'approval/request') {
    return {
      type: 'approval/requested',
      sessionId,
      approvalId: eventId,
      toolName: request.toolName,
      callId: request.callId,
      reason: request.reason,
    }
  }
  return {
    type: 'question/requested',
    sessionId,
    questions: request.questions,
  }
}

function buildCancelledInput(pending: TrackedInteraction, eventId: string): UnknownRecord {
  if (pending.kind === 'approval') {
    return {
      type: 'approval/resolved',
      sessionId: pending.sessionId,
      approvalId: eventId,
      outcome: 'cancelled',
    }
  }
  return {
    type: 'question/resolved',
    sessionId: pending.sessionId,
    questionRpcId: eventId,
    outcome: 'cancelled',
  }
}

class RemoteEventsProjector {
  private clientId: string | undefined
  private readonly pending = new Map<string, TrackedInteraction>()

  constructor(
    private readonly onFrame: FollowDshHostEventStreamOptions['onFrame'],
    private readonly onSessionFrame: FollowDshHostEventStreamOptions['onSessionFrame'],
  ) {}

  async accept(value: unknown): Promise<void> {
    if (!isRecord(value) || typeof value.type !== 'string') {
      throw hostProtocolError('收到无效的 $events 帧')
    }
    switch (value.type) {
      case 'ready':
        this.handleReady(value)
        return
      case 'emit':
        await this.handleEmit(value)
        return
      case 'waterfall':
        await this.handleWaterfall(value)
        return
      case 'cancel':
        await this.handleCancel(value)
        return
      default:
        throw hostProtocolError('收到未知的 $events 帧')
    }
  }

  private handleReady(frame: UnknownRecord): void {
    const nextClientId = boundedString(frame.clientId, IDENTIFIER_MAX_LENGTH)
    const hostRecord = isRecord(frame.host) ? frame.host : null
    if (
      this.clientId !== undefined ||
      nextClientId === null ||
      hostRecord === null ||
      boundedString(hostRecord.home, HOST_HOME_MAX_LENGTH) === null
    ) {
      throw hostProtocolError('收到无效的 $events ready 帧')
    }
    this.clientId = nextClientId
  }

  private async handleEmit(frame: UnknownRecord): Promise<void> {
    if (
      this.clientId === undefined ||
      boundedString(frame.event, IDENTIFIER_MAX_LENGTH) === null ||
      !Array.isArray(frame.args)
    ) {
      throw hostProtocolError('收到无效的 $events emit 帧')
    }
    await emitValidHostFrame(
      { type: 'host/remote-event', event: frame.event, args: frame.args },
      this.onFrame,
    )
  }

  private async handleWaterfall(frame: UnknownRecord): Promise<void> {
    const eventId = boundedString(frame.eventId, IDENTIFIER_MAX_LENGTH)
    const sessionId = boundedString(frame.agentId, IDENTIFIER_MAX_LENGTH)
    const event = frame.event
    const isSupportedEvent = event === 'approval/request' || event === 'user-questions/request'
    if (
      this.clientId === undefined ||
      eventId === null ||
      sessionId === null ||
      !isRecord(frame.request) ||
      !isSupportedEvent
    ) {
      throw hostProtocolError('收到无效的 $events waterfall 帧')
    }
    const parsed = parseDesktopSessionFrame(
      buildWaterfallInput(event, sessionId, eventId, frame.request),
      eventId,
    )
    if (parsed === null || parsed.type !== 'session/interaction-requested') {
      throw hostProtocolError('收到无效的待用户交互请求')
    }
    this.pending.set(eventId, {
      sessionId,
      kind: event === 'approval/request' ? 'approval' : 'question',
    })
    await this.onSessionFrame?.(parsed, { clientId: this.clientId, eventId, event })
  }

  private async handleCancel(frame: UnknownRecord): Promise<void> {
    const eventId = boundedString(frame.eventId, IDENTIFIER_MAX_LENGTH)
    if (this.clientId === undefined || eventId === null) {
      throw hostProtocolError('收到无效的 $events cancel 帧')
    }
    const tracked = this.pending.get(eventId)
    if (tracked === undefined) return
    this.pending.delete(eventId)
    const parsed = parseDesktopSessionFrame(buildCancelledInput(tracked, eventId))
    if (parsed === null || parsed.type !== 'session/interaction-resolved') return
    const event = tracked.kind === 'approval' ? 'approval/request' : 'user-questions/request'
    await this.onSessionFrame?.(parsed, { clientId: this.clientId, eventId, event })
  }
}

/**
 * 读取 `$events` 与 `workspace/follow` 两条固定逻辑流，并投影为桌面端已有的 Host/Session 帧。
 * Remote waterfall 的关联标识仅交由主进程应答表保管，不进入 renderer。
 * @throws 收到协议错误帧或载体异常时抛出中文错误。
 */
export async function followDshHostEventStream(
  options: FollowDshHostEventStreamOptions,
): Promise<DshHostEventStreamResult> {
  const projector = new RemoteEventsProjector(options.onFrame, options.onSessionFrame)
  return followDshRemoteStreams({
    targetUrl: options.targetUrl,
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    signal: options.signal,
    maxFrameBytes: HOST_EVENT_STREAM_MAX_FRAME_BYTES,
    subject: 'Host 事件流',
    streams: [
      { endpoint: '$events', payload: { args: {} }, onItem: value => projector.accept(value) },
      {
        endpoint: 'workspace/follow',
        payload: { args: {} },
        onItem: value => projectWorkspaceFollowItem(value, options.onFrame),
      },
    ],
    ...(options.openSocket === undefined ? {} : { openSocket: options.openSocket }),
  })
}

/**
 * 读取 `workspace/follow` 的首个 baseline 快照，供一次性 Workspace 刷新与授权同步使用。
 * @throws 能力不可用、读取超时、调用方取消或流在首帧前断开时抛出中文错误。
 */
export async function readDshWorkspaceBaseline(
  options: ReadDshWorkspaceBaselineOptions,
): Promise<DesktopWorkspaceListResult> {
  const doneController = new AbortController()
  const timeoutSignal = AbortSignal.timeout(BASELINE_READ_TIMEOUT_MS)
  const combinedSignal =
    options.signal === undefined
      ? AbortSignal.any([doneController.signal, timeoutSignal])
      : AbortSignal.any([doneController.signal, timeoutSignal, options.signal])

  let capturedBaseline: DesktopWorkspaceListResult | undefined
  const result = await followDshRemoteStreams({
    targetUrl: options.targetUrl,
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    signal: combinedSignal,
    maxFrameBytes: HOST_EVENT_STREAM_MAX_FRAME_BYTES,
    subject: 'Workspace 状态流',
    streams: [
      {
        endpoint: 'workspace/follow',
        payload: { args: {} },
        onItem: value => {
          if (!isRecord(value) || value.type !== 'baseline') {
            throw hostProtocolError('workspace/follow 首帧不是 baseline')
          }
          capturedBaseline = parseDesktopWorkspaceListResult(value.value)
          doneController.abort()
        },
      },
    ],
    ...(options.openSocket === undefined ? {} : { openSocket: options.openSocket }),
  })

  if (capturedBaseline !== undefined) return capturedBaseline
  if (result.kind === 'capability-unavailable') {
    throw new Error('当前 MyDSH 运行核心 不支持 Workspace 状态流')
  }
  if (options.signal?.aborted === true) throw new Error('Workspace 状态读取已取消')
  if (timeoutSignal.aborted) throw new Error('Workspace 状态读取超时')
  throw new Error('DSH Workspace 状态流在 baseline 前断开')
}
