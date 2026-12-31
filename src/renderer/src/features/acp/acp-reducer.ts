/**
 * 前端 ACP 会话流式事件纯归并器：把 `AcpSessionEvent`（含轻量 `item-delta` 文本增量）
 * 合并到单会话不可变状态对象，支持 rAF 帧内批量合并以降低高频流式渲染开销。
 * 运行在 renderer；纯函数无副作用，便于 Provider 消费与单元测试。
 */
import type {
  AcpLiveSessionState,
  AcpSessionEvent,
  AcpSessionSummary,
  AcpTerminalSummary,
  AcpTimelineItem,
} from './acp-types.ts'

function indexTerminals(
  list: readonly AcpTerminalSummary[] | undefined,
): Readonly<Record<string, AcpTerminalSummary>> {
  if (!list || list.length === 0) return {}
  const map: Record<string, AcpTerminalSummary> = {}
  for (const item of list) map[item.terminalId] = item
  return map
}

/** 由活动会话摘要构造初始空视图状态。 */
export function createInitialAcpSessionState(summary: AcpSessionSummary): AcpLiveSessionState {
  return {
    summary,
    timeline: [],
    pendingPermissions: [],
    pendingInteractions: [],
    queuedPrompts: [],
    terminals: {},
    terminalOutputRevisions: {},
    unread: false,
  }
}

function upsertTimelineItem(
  timeline: readonly AcpTimelineItem[],
  item: AcpTimelineItem,
): AcpTimelineItem[] {
  const lastIndex = timeline.length - 1
  if (lastIndex >= 0 && timeline[lastIndex]!.id === item.id) {
    const copy = [...timeline]
    copy[lastIndex] = item
    return copy
  }
  const index = timeline.findIndex(entry => entry.id === item.id)
  if (index < 0) return [...timeline, item]
  const copy = [...timeline]
  copy[index] = item
  return copy
}

function appendTimelineDelta(
  timeline: readonly AcpTimelineItem[],
  id: string,
  delta: string,
): readonly AcpTimelineItem[] {
  if (!delta) return timeline
  let index = timeline.length - 1
  if (index < 0 || timeline[index]!.id !== id) {
    index = timeline.findIndex(entry => entry.id === id)
  }
  if (index < 0) return timeline
  const target = timeline[index]!
  if (target.kind !== 'user' && target.kind !== 'thought' && target.kind !== 'assistant') {
    return timeline
  }
  const copy = [...timeline]
  copy[index] = { ...target, text: `${target.text}${delta}` }
  return copy
}

function settleTimelineStreaming(timeline: readonly AcpTimelineItem[]): readonly AcpTimelineItem[] {
  let changed = false
  const next = timeline.map(item => {
    if (item.kind === 'assistant' && item.streaming) {
      changed = true
      return { ...item, streaming: false }
    }
    if (item.kind === 'thought' && item.streaming) {
      changed = true
      return { ...item, streaming: false }
    }
    return item
  })
  return changed ? next : timeline
}

function applyPendingAcpEvent(
  current: AcpLiveSessionState,
  event: Extract<
    AcpSessionEvent,
    {
      type:
        'permission-added' | 'permission-resolved' | 'interaction-added' | 'interaction-resolved'
    }
  >,
  isFocused: boolean,
): AcpLiveSessionState {
  if (event.type === 'permission-added') {
    const exists = current.pendingPermissions.some(
      item => item.requestId === event.permission.requestId,
    )
    return {
      ...current,
      pendingPermissions: exists
        ? current.pendingPermissions
        : [...current.pendingPermissions, event.permission],
      unread: !isFocused ? true : current.unread,
    }
  }
  if (event.type === 'permission-resolved') {
    return {
      ...current,
      pendingPermissions: current.pendingPermissions.filter(
        item => item.requestId !== event.requestId,
      ),
    }
  }
  if (event.type === 'interaction-added') {
    const exists = current.pendingInteractions.some(
      item => item.interactionId === event.interaction.interactionId,
    )
    return {
      ...current,
      pendingInteractions: exists
        ? current.pendingInteractions
        : [...current.pendingInteractions, event.interaction],
      unread: !isFocused ? true : current.unread,
    }
  }
  return {
    ...current,
    pendingInteractions: current.pendingInteractions.filter(
      item => item.interactionId !== event.interactionId,
    ),
  }
}

function applyAcpTerminalEvent(
  current: AcpLiveSessionState,
  event: Extract<AcpSessionEvent, { type: 'terminal-state' | 'terminal-output' }>,
): AcpLiveSessionState {
  if (event.type === 'terminal-state') {
    return {
      ...current,
      terminals: {
        ...current.terminals,
        [event.terminal.terminalId]: event.terminal,
      },
    }
  }
  const prevTerminals = current.terminals ?? {}
  const existing = prevTerminals[event.terminalId]
  const prevRevs = current.terminalOutputRevisions ?? {}
  return {
    ...current,
    ...(existing
      ? {
          terminals: {
            ...prevTerminals,
            [event.terminalId]: { ...existing, outputTotal: event.total },
          },
        }
      : {}),
    terminalOutputRevisions: {
      ...prevRevs,
      [event.terminalId]: (prevRevs[event.terminalId] ?? 0) + 1,
    },
  }
}

/** 将一条流式事件应用到指定会话状态，并在非当前聚焦会话收到新输出时标记未读。 */
export function applyAcpSessionEvent(
  current: AcpLiveSessionState,
  event: AcpSessionEvent,
  isFocused: boolean,
): AcpLiveSessionState {
  if (event.type === 'snapshot') {
    const settled =
      event.snapshot.session.status === 'running'
        ? [...event.snapshot.timeline]
        : settleTimelineStreaming(event.snapshot.timeline)
    return {
      summary: event.snapshot.session,
      timeline: settled,
      pendingPermissions: [...event.snapshot.pendingPermissions],
      pendingInteractions: [...event.snapshot.pendingInteractions],
      queuedPrompts: event.snapshot.queuedPrompts ? [...event.snapshot.queuedPrompts] : [],
      terminals: indexTerminals(event.snapshot.terminals),
      terminalOutputRevisions: current.terminalOutputRevisions ?? {},
      unread: isFocused ? false : current.unread,
    }
  }
  if (event.type === 'terminal-state' || event.type === 'terminal-output') {
    return applyAcpTerminalEvent(current, event)
  }
  if (event.type === 'queue-updated') {
    return {
      ...current,
      queuedPrompts: [...event.queue],
    }
  }
  if (event.type === 'session') {
    const isRunning = event.session.status === 'running'
    return {
      ...current,
      summary: event.session,
      timeline: isRunning ? current.timeline : settleTimelineStreaming(current.timeline),
    }
  }
  if (event.type === 'item-delta') {
    const nextTimeline = appendTimelineDelta(current.timeline, event.id, event.delta)
    const markUnread = !isFocused && event.kind !== 'user'
    if (nextTimeline === current.timeline && (!markUnread || current.unread)) return current
    return {
      ...current,
      timeline: nextTimeline,
      unread: markUnread ? true : current.unread,
    }
  }
  if (event.type === 'item-upsert') {
    const markUnread = !isFocused && event.item.kind !== 'user'
    return {
      ...current,
      timeline: upsertTimelineItem(current.timeline, event.item),
      unread: markUnread ? true : current.unread,
    }
  }
  return applyPendingAcpEvent(current, event, isFocused)
}

/** 将一帧内缓存的多条流式事件（含连续文本增量、重复条目更新与连续摘要）批量合并到单会话状态中。 */
export function applyAcpSessionEvents(
  current: AcpLiveSessionState,
  events: readonly AcpSessionEvent[],
  isFocused: boolean,
): AcpLiveSessionState {
  if (events.length === 0) return current
  if (events.length === 1) return applyAcpSessionEvent(current, events[0]!, isFocused)
  // 先合并相邻的同条目增量、同条目覆盖及连续摘要，避免单帧内反复拷贝时间轴数组。
  const compacted: AcpSessionEvent[] = []
  for (const event of events) {
    const prev = compacted.at(-1)
    if (
      event.type === 'item-delta' &&
      prev?.type === 'item-delta' &&
      prev.id === event.id &&
      prev.kind === event.kind
    ) {
      compacted[compacted.length - 1] = { ...prev, delta: `${prev.delta}${event.delta}` }
      continue
    }
    if (
      event.type === 'item-upsert' &&
      prev?.type === 'item-upsert' &&
      prev.item.id === event.item.id
    ) {
      compacted[compacted.length - 1] = event
      continue
    }
    if (event.type === 'session' && prev?.type === 'session') {
      compacted[compacted.length - 1] = event
      continue
    }
    if (event.type === 'queue-updated' && prev?.type === 'queue-updated') {
      compacted[compacted.length - 1] = event
      continue
    }
    if (
      event.type === 'terminal-output' &&
      prev?.type === 'terminal-output' &&
      prev.terminalId === event.terminalId
    ) {
      compacted[compacted.length - 1] = event
      continue
    }
    compacted.push(event)
  }
  let next = current
  for (const event of compacted) {
    next = applyAcpSessionEvent(next, event, isFocused)
  }
  return next
}
