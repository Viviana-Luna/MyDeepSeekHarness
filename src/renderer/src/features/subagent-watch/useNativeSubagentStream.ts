/**
 * 原生子代理实时会话流与续聊投递 Hook：运行在 renderer。
 * 优先经公开 `session/follow`（`address.kind = 'subagent'`）建立零轮询实时事件流，
 * 同步渲染思考、流式正文、工具调用与待处理队列；在不可用或跨引擎桥接场景自动回退到
 * `readNativeSubagent` 快照轮询，并通过 `promptSessionSubagent` 支持中途引导（steer）与续聊（queue）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { NativeSubagentDetailSnapshot } from '../../../../shared/multi-agent.ts'
import { SessionFollowProjection } from '../../../../shared/session-follow.ts'
import {
  EMPTY_DESKTOP_QUEUE_SNAPSHOT,
  type DesktopQueueSnapshot,
  type DesktopSessionFrame,
} from '../../../../shared/session-live.ts'
import type { CanonicalSessionEvent } from '../../../../shared/session-projection.ts'
import { isRecord } from '../../../../shared/validation.ts'
import type { OptimisticUserMessage } from '../../models/workspace/store.ts'

const FALLBACK_POLL_INTERVAL_MS = 900
const FOLLOW_MAX_MESSAGES = 200

/** 子代理消息投递模式：运行中支持立即引导（steer）或排队跟进（queue）。 */
export type SubagentMessageDelivery = 'steer' | 'queue'

/** `useNativeSubagentStream` 返回的实时状态与交互动作。 */
export interface NativeSubagentStreamState {
  readonly detail: NativeSubagentDetailSnapshot | null
  readonly history: readonly unknown[]
  readonly queue: DesktopQueueSnapshot
  readonly optimisticMessages: readonly OptimisticUserMessage[]
  readonly streamRunning: boolean | null
  readonly liveToolCount: number | undefined
  readonly loading: boolean
  readonly error: string | null
  readonly sending: boolean
  readonly sendError: string | null
  clearSendError(): void
  refresh(): Promise<void>
  sendMessage(text: string, delivery: SubagentMessageDelivery): Promise<boolean>
}

interface StreamBuckets {
  readonly baseEvents: readonly CanonicalSessionEvent[]
  readonly liveEvents: readonly CanonicalSessionEvent[]
  readonly queue: DesktopQueueSnapshot
  readonly hasSnapshot: boolean
}

const EMPTY_BUCKETS: StreamBuckets = {
  baseEvents: [],
  liveEvents: [],
  queue: EMPTY_DESKTOP_QUEUE_SNAPSHOT,
  hasSnapshot: false,
}

function parseNativeEventsJson(eventsJson: string | undefined): readonly unknown[] {
  if (!eventsJson) return []
  try {
    const parsed: unknown = JSON.parse(eventsJson)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function inferOpenTurnFromEvents(events: readonly CanonicalSessionEvent[]): boolean | null {
  let state: boolean | null = null
  for (const event of events) {
    if (event.type === 'turn/start') state = true
    else if (event.type === 'turn/end') state = false
  }
  return state
}

function createSettlementFilter(
  event: CanonicalSessionEvent,
): ((candidate: CanonicalSessionEvent) => boolean) | null {
  if (
    (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') ||
    !isRecord(event.data) ||
    typeof event.data.turn !== 'number' ||
    typeof event.data.step !== 'number'
  ) {
    return null
  }
  const { turn, step } = event.data
  return candidate =>
    candidate.type !== 'assistant/chunk' ||
    !isRecord(candidate.data) ||
    candidate.data.turn !== turn ||
    candidate.data.step !== step
}

function appendStreamEvent(buckets: StreamBuckets, event: CanonicalSessionEvent): StreamBuckets {
  const duplicate =
    buckets.liveEvents.some(item => item.seq === event.seq) ||
    buckets.baseEvents.some(item => item.seq === event.seq)
  if (duplicate) return buckets
  const keep = createSettlementFilter(event)
  const baseEvents = keep === null ? buckets.baseEvents : buckets.baseEvents.filter(keep)
  const filteredLive = keep === null ? buckets.liveEvents : buckets.liveEvents.filter(keep)
  const liveEvents = [...filteredLive, event]
  if ((filteredLive.at(-1)?.seq ?? -1) > event.seq) {
    liveEvents.sort((left, right) => left.seq - right.seq)
  }
  return { ...buckets, baseEvents, liveEvents }
}

function extractUserEventText(event: CanonicalSessionEvent): string {
  if (event.type !== 'user/message' || !isRecord(event.data)) return ''
  const content = event.data.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (part): part is { readonly type: 'text'; readonly text: string } =>
        isRecord(part) && part.type === 'text' && typeof part.text === 'string',
    )
    .map(part => part.text.trim())
    .filter(Boolean)
    .join('\n')
}

function extractUserEventRpcId(event: CanonicalSessionEvent): string | undefined {
  if (event.type !== 'user/message' || !isRecord(event.data) || !isRecord(event.data.source)) {
    return undefined
  }
  return typeof event.data.source.rpcId === 'string' ? event.data.source.rpcId : undefined
}

function reconcileOptimisticList(
  current: readonly OptimisticUserMessage[],
  events: readonly CanonicalSessionEvent[],
): readonly OptimisticUserMessage[] {
  if (current.length === 0 || events.length === 0) return current
  const rpcIds = new Set<string>()
  const texts = new Set<string>()
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const rpcId = extractUserEventRpcId(event)
    if (rpcId) rpcIds.add(rpcId)
    const text = extractUserEventText(event)
    if (text) texts.add(text)
  }
  if (rpcIds.size === 0 && texts.size === 0) return current
  const remaining = current.filter(
    item => !rpcIds.has(item.clientId) && !texts.has(item.text.trim()),
  )
  return remaining.length === current.length ? current : remaining
}

function generateRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `sub_${String(Date.now())}_${Math.random().toString(36).slice(2, 10)}`
}

function countToolCalls(events: readonly unknown[]): number {
  let count = 0
  for (const item of events) {
    if (isRecord(item) && item.type === 'tool/call') count += 1
  }
  return count
}

function useNativeSubagentFollowEffect(options: {
  readonly enabled: boolean
  readonly parentSessionId: string | undefined
  readonly childSessionId: string | undefined
  readonly onFrame: (frame: DesktopSessionFrame) => void
  readonly onActiveChange: (active: boolean) => void
}): void {
  const { enabled, parentSessionId, childSessionId, onFrame, onActiveChange } = options
  const onFrameRef = useRef(onFrame)
  onFrameRef.current = onFrame
  const onActiveChangeRef = useRef(onActiveChange)
  onActiveChangeRef.current = onActiveChange

  useEffect(() => {
    const follow = window.dshDesktop?.remote?.follow
    if (!enabled || !parentSessionId || !childSessionId || typeof follow !== 'function') {
      onActiveChangeRef.current(false)
      return
    }
    let alive = true
    let generation = 0
    let dispose: (() => void) | undefined

    const open = () => {
      const current = ++generation
      let pending = Promise.resolve()
      const isCurrent = () => alive && current === generation
      const fail = () => {
        if (isCurrent()) onActiveChangeRef.current(false)
      }
      const projection = new SessionFollowProjection(childSessionId, frame => {
        if (!isCurrent()) return
        if (frame.type === 'session/stream-reset') {
          generation += 1
          dispose?.()
          queueMicrotask(() => {
            if (alive) open()
          })
          return
        }
        onFrameRef.current(frame)
      })
      dispose = follow(
        'session/follow',
        {
          request: {
            address: {
              kind: 'subagent',
              parentSessionId,
              childSessionId,
              mode: 'unknown',
            },
            assistantStream: true,
            maxMessages: FOLLOW_MAX_MESSAGES,
          },
        },
        value => {
          pending = pending
            .then(() => {
              if (isCurrent()) return projection.accept(value)
            })
            .catch(fail)
        },
        fail,
      )
    }

    open()
    return () => {
      alive = false
      generation += 1
      dispose?.()
      onActiveChangeRef.current(false)
    }
  }, [childSessionId, enabled, parentSessionId])
}

function useSubagentMessageSender(options: {
  readonly parentSessionId: string | undefined
  readonly childSessionId: string | undefined
  readonly streamActive: boolean
  readonly onStreamRunning: () => void
  readonly onOptimisticAdd: (message: OptimisticUserMessage) => void
  readonly onOptimisticRemove: (clientId: string) => void
  readonly onFallbackRefresh: () => void
}) {
  const {
    parentSessionId,
    childSessionId,
    streamActive,
    onStreamRunning,
    onOptimisticAdd,
    onOptimisticRemove,
    onFallbackRefresh,
  } = options
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)

  useEffect(() => {
    setSendError(null)
  }, [childSessionId, parentSessionId])

  const sendMessage = useCallback(
    async (rawText: string, delivery: SubagentMessageDelivery): Promise<boolean> => {
      const text = rawText.trim()
      if (!text || !parentSessionId || !childSessionId || sending) return false
      const callHost = window.dshDesktop?.host?.call
      if (typeof callHost !== 'function') {
        setSendError('当前桌面桥接暂不支持向子代理发送消息')
        return false
      }
      const requestId = generateRequestId()
      onOptimisticAdd({
        clientId: requestId,
        sessionId: childSessionId,
        text,
        time: Date.now(),
        afterSeq: -1,
        images: [],
        fileAttachments: [],
      })
      setSending(true)
      setSendError(null)
      try {
        await callHost('promptSessionSubagent', {
          parentSessionId,
          childSessionId,
          text,
          delivery,
          requestId,
        })
        onStreamRunning()
        if (!streamActive) onFallbackRefresh()
        return true
      } catch (caught) {
        onOptimisticRemove(requestId)
        setSendError(caught instanceof Error ? caught.message : String(caught))
        return false
      } finally {
        setSending(false)
      }
    },
    [
      childSessionId,
      onFallbackRefresh,
      onOptimisticAdd,
      onOptimisticRemove,
      onStreamRunning,
      parentSessionId,
      sending,
      streamActive,
    ],
  )

  const clearSendError = useCallback(() => {
    setSendError(null)
  }, [])

  return { sending, sendError, clearSendError, sendMessage }
}

function useSubagentMetadataRefresh(options: {
  readonly enabled: boolean
  readonly parentSessionId: string | undefined
  readonly childSessionId: string | undefined
  readonly onReconcileEvents: (events: readonly CanonicalSessionEvent[]) => void
}) {
  const { enabled, parentSessionId, childSessionId, onReconcileEvents } = options
  const [detail, setDetail] = useState<NativeSubagentDetailSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    requestSeqRef.current += 1
    setDetail(null)
    setError(null)
    setLoading(false)
  }, [childSessionId, parentSessionId])

  const refresh = useCallback(async () => {
    const api = window.dshDesktop?.orchestration
    if (!parentSessionId || !childSessionId || typeof api?.readNativeSubagent !== 'function') {
      return
    }
    const seq = ++requestSeqRef.current
    setLoading(true)
    try {
      const next = await api.readNativeSubagent(parentSessionId, childSessionId)
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setDetail(next)
      setError(null)
      if (next?.eventsJson) {
        onReconcileEvents(parseNativeEventsJson(next.eventsJson) as CanonicalSessionEvent[])
      }
    } catch (caught) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [childSessionId, onReconcileEvents, parentSessionId])

  useEffect(() => {
    if (!enabled) return
    void refresh()
  }, [enabled, refresh])

  return { detail, loading, error, setError, refresh }
}

function useFollowStreamBuckets(options: {
  readonly enabled: boolean
  readonly parentSessionId: string | undefined
  readonly childSessionId: string | undefined
  readonly onClearMetaError: () => void
  readonly onTurnEnd: () => void
  readonly onReconcileEvents: (events: readonly CanonicalSessionEvent[]) => void
}) {
  const {
    enabled,
    parentSessionId,
    childSessionId,
    onClearMetaError,
    onTurnEnd,
    onReconcileEvents,
  } = options
  const [buckets, setBuckets] = useState<StreamBuckets>(EMPTY_BUCKETS)
  const [streamActive, setStreamActive] = useState(false)
  const [streamRunning, setStreamRunning] = useState<boolean | null>(null)

  useEffect(() => {
    setBuckets(EMPTY_BUCKETS)
    setStreamActive(false)
    setStreamRunning(null)
  }, [childSessionId, parentSessionId])

  const handleFollowFrame = useCallback(
    (frame: DesktopSessionFrame) => {
      if (frame.type === 'session/snapshot') {
        setStreamActive(true)
        onClearMetaError()
        setBuckets(current => ({
          ...current,
          baseEvents: frame.events,
          liveEvents: [],
          hasSnapshot: true,
        }))
        setStreamRunning(inferOpenTurnFromEvents(frame.events))
        onReconcileEvents(frame.events)
        return
      }
      if (frame.type === 'session/event') {
        setStreamActive(true)
        setBuckets(current => appendStreamEvent(current, frame.event))
        if (frame.event.type === 'turn/start') setStreamRunning(true)
        else if (frame.event.type === 'turn/end') {
          setStreamRunning(false)
          onTurnEnd()
        } else if (frame.event.type === 'user/message') {
          onReconcileEvents([frame.event])
        }
        return
      }
      if (frame.type === 'session/queue') {
        setBuckets(current => ({ ...current, queue: frame.queue }))
      }
    },
    [onClearMetaError, onReconcileEvents, onTurnEnd],
  )

  useNativeSubagentFollowEffect({
    enabled,
    parentSessionId,
    childSessionId,
    onFrame: handleFollowFrame,
    onActiveChange: setStreamActive,
  })

  return { buckets, streamActive, streamRunning, setStreamRunning }
}

function useOptimisticSubagentMessages(
  parentSessionId: string | undefined,
  childSessionId: string | undefined,
) {
  const [messages, setMessages] = useState<readonly OptimisticUserMessage[]>([])
  useEffect(() => {
    setMessages([])
  }, [childSessionId, parentSessionId])
  const reconcile = useCallback((events: readonly CanonicalSessionEvent[]) => {
    setMessages(current => reconcileOptimisticList(current, events))
  }, [])
  const add = useCallback((message: OptimisticUserMessage) => {
    setMessages(current => [...current, message])
  }, [])
  const remove = useCallback((clientId: string) => {
    setMessages(current => current.filter(item => item.clientId !== clientId))
  }, [])
  return { messages, reconcile, add, remove }
}

/** 订阅原生子代理的实时事件流与元数据快照，并提供直接向子代理发送消息的能力。 */
export function useNativeSubagentStream(options: {
  readonly parentSessionId: string | undefined
  readonly childSessionId: string | undefined
  readonly visible: boolean
}): NativeSubagentStreamState {
  const { parentSessionId, childSessionId, visible } = options
  const enabled = visible && Boolean(parentSessionId && childSessionId)
  const optimistic = useOptimisticSubagentMessages(parentSessionId, childSessionId)
  const meta = useSubagentMetadataRefresh({
    enabled,
    parentSessionId,
    childSessionId,
    onReconcileEvents: optimistic.reconcile,
  })
  const { setError: setMetaError, refresh: refreshMeta } = meta
  const clearMetaError = useCallback(() => setMetaError(null), [setMetaError])
  const triggerRefresh = useCallback(() => {
    void refreshMeta()
  }, [refreshMeta])
  const stream = useFollowStreamBuckets({
    enabled,
    parentSessionId,
    childSessionId,
    onClearMetaError: clearMetaError,
    onTurnEnd: triggerRefresh,
    onReconcileEvents: optimistic.reconcile,
  })
  const { setStreamRunning } = stream

  const effectiveRunning =
    stream.streamRunning ?? (meta.detail === null || meta.detail.summary.status === 'running')
  useEffect(() => {
    if (!enabled || !effectiveRunning || stream.streamActive) return
    const timer = window.setInterval(triggerRefresh, FALLBACK_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [effectiveRunning, enabled, stream.streamActive, triggerRefresh])

  const fallbackHistory = useMemo(
    () => parseNativeEventsJson(meta.detail?.eventsJson),
    [meta.detail?.eventsJson],
  )
  const history = useMemo<readonly unknown[]>(() => {
    if (!stream.buckets.hasSnapshot) return fallbackHistory
    return stream.buckets.liveEvents.length === 0
      ? stream.buckets.baseEvents
      : [...stream.buckets.baseEvents, ...stream.buckets.liveEvents]
  }, [fallbackHistory, stream.buckets])
  const liveToolCount = useMemo(
    () =>
      stream.buckets.hasSnapshot ? countToolCalls(history) : meta.detail?.summary.toolCallCount,
    [history, meta.detail?.summary.toolCallCount, stream.buckets.hasSnapshot],
  )
  const markStreamRunning = useCallback(() => setStreamRunning(true), [setStreamRunning])
  const sender = useSubagentMessageSender({
    parentSessionId,
    childSessionId,
    streamActive: stream.streamActive,
    onStreamRunning: markStreamRunning,
    onOptimisticAdd: optimistic.add,
    onOptimisticRemove: optimistic.remove,
    onFallbackRefresh: triggerRefresh,
  })

  return {
    detail: meta.detail,
    history,
    queue: stream.buckets.queue,
    optimisticMessages: optimistic.messages,
    streamRunning: stream.streamRunning,
    liveToolCount,
    loading: meta.loading,
    error: meta.error,
    sending: sender.sending,
    sendError: sender.sendError,
    clearSendError: sender.clearSendError,
    refresh: meta.refresh,
    sendMessage: sender.sendMessage,
  }
}
