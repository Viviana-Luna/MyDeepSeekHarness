/**
 * 主进程会话实时流投影器。
 * 运行在 Electron 主进程；复用固定多路复用载体同时订阅全局 `session/control` 与当前选中会话的
 * `session/follow`，负责插件投影缓存去重与切换代际隔离；资源随 `AbortSignal` 取消自动清理。
 */

import { PluginProjectionCache } from '../../shared/plugin-projections.ts'
import { emitControlFrame, SessionFollowProjection } from '../../shared/session-follow.ts'
import type { DesktopSessionFrame } from '../../shared/session-live.ts'
import { boundedString } from '../../shared/validation.ts'
import {
  followDshRemoteStreams,
  type DshRemoteLogicalStream,
  type DshRemoteStreamResult,
  type OpenRemoteStreamSocket,
  type RemoteStreamSocket,
  type RemoteStreamSocketOptions,
} from './remote-stream.ts'

const SESSION_ID_MAX_LENGTH = 512
const FOLLOW_MAX_MESSAGES = 25

/** Session 事件流单帧允许的最大字节数（32 MiB）。 */
export const SESSION_STREAM_MAX_FRAME_BYTES = 32 * 1024 * 1024

/** Session 事件流的终态结果类型。 */
export type DshSessionStreamResult = DshRemoteStreamResult

/** Session 事件流载体连接选项类型。 */
export type SessionStreamSocketOptions = RemoteStreamSocketOptions

/** Session 事件流载体连接接口类型。 */
export type SessionStreamSocket = RemoteStreamSocket

/** 打开 Session 事件流载体的工厂函数类型。 */
export type OpenSessionStreamSocket = OpenRemoteStreamSocket

/** 订阅 Session 控制流与会话跟进流的输入参数。 */
export interface FollowDshSessionStreamOptions {
  readonly targetUrl: URL
  readonly cookie?: string
  readonly signal: AbortSignal
  readonly sessionId?: string
  readonly onFrame: (frame: DesktopSessionFrame) => void | Promise<void>
  readonly subscribeSelection?: (select: (sessionId: string | undefined) => void) => () => void
  readonly openSocket?: OpenSessionStreamSocket
}

function createProjectionDeduplicator(
  deliver: FollowDshSessionStreamOptions['onFrame'],
): FollowDshSessionStreamOptions['onFrame'] {
  const cache = new PluginProjectionCache()
  return frame => {
    if (frame.type === 'session/stream-reset') {
      cache.clear()
      return deliver(frame)
    }
    if (frame.type !== 'session/plugin-projections') {
      return deliver(frame)
    }
    const previousOmitted = cache.read(frame.sessionId)?.omitted ?? 0
    if (!cache.apply(frame.sessionId, frame.change)) return
    const snapshot = cache.read(frame.sessionId)
    if (snapshot === undefined) return
    const acceptedValues = Object.fromEntries(
      Object.entries(frame.change.values).filter(([key, value]) => snapshot.values[key] === value),
    )
    const omitted =
      frame.change.kind === 'snapshot'
        ? snapshot.omitted
        : Math.max(0, snapshot.omitted - previousOmitted)
    return deliver({
      ...frame,
      change: {
        ...frame.change,
        values: acceptedValues,
        omitted,
      },
    })
  }
}

class SessionFollowFactory {
  private generation = 0

  constructor(
    private readonly signal: AbortSignal,
    private readonly deliverFrame: FollowDshSessionStreamOptions['onFrame'],
  ) {}

  create(sessionId: string | undefined): DshRemoteLogicalStream | null {
    const activeGeneration = ++this.generation
    if (sessionId === undefined) return null
    if (boundedString(sessionId, SESSION_ID_MAX_LENGTH) === null) {
      throw new Error('Session 事件流协议错误：会话标识无效')
    }
    // 仅当选中代际仍匹配且流未取消时才向下游投递，避免快速切换会话时旧快照覆盖新会话。
    const projection = new SessionFollowProjection(sessionId, frame => {
      if (activeGeneration === this.generation && !this.signal.aborted) {
        return this.deliverFrame(frame)
      }
    })
    return {
      endpoint: 'session/follow',
      payload: {
        args: {
          request: {
            address: { kind: 'session', sessionId },
            assistantStream: true,
            maxMessages: FOLLOW_MAX_MESSAGES,
          },
        },
      },
      onItem: value => projection.accept(value),
    }
  }
}

function validateInitialSessionId(sessionId: string | undefined): string | undefined {
  if (sessionId === undefined) return undefined
  const valid = boundedString(sessionId, SESSION_ID_MAX_LENGTH)
  if (valid === null) {
    throw new Error('Session 事件流缺少有效的会话标识')
  }
  return valid
}

/**
 * 读取运行核心共享的 `session/control`，并在选中会话存在时同时读取该会话的 `session/follow`。
 * 两条逻辑流复用固定 `/api/remote.mux` 物理连接，支持在不重建连接的情况下动态切换跟进会话。
 * @throws 会话标识非法、收到失序帧或协议错误时抛出中文错误。
 */
export async function followDshSessionStream(
  options: FollowDshSessionStreamOptions,
): Promise<DshSessionStreamResult> {
  const initialSessionId = validateInitialSessionId(options.sessionId)
  const deliverFrame = createProjectionDeduplicator(options.onFrame)
  const followFactory = new SessionFollowFactory(options.signal, deliverFrame)

  const initialFollow = followFactory.create(initialSessionId)
  const controlStream: DshRemoteLogicalStream = {
    endpoint: 'session/control',
    payload: { args: {} },
    onItem: value => emitControlFrame(value, deliverFrame),
  }
  const streams = initialFollow === null ? [controlStream] : [initialFollow, controlStream]

  return followDshRemoteStreams({
    targetUrl: options.targetUrl,
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    signal: options.signal,
    maxFrameBytes: SESSION_STREAM_MAX_FRAME_BYTES,
    subject: 'Session 事件流',
    streams,
    ...(options.subscribeSelection === undefined
      ? {}
      : {
          onReady: replace =>
            options.subscribeSelection!(nextSessionId => {
              replace('session/follow', followFactory.create(nextSessionId))
            }),
        }),
    ...(options.openSocket === undefined ? {} : { openSocket: options.openSocket }),
  })
}
