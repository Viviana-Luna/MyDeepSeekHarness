/**
 * WorkspaceStore 实时会话事件流、待响应交互与队列控制单元测试（运行在 Vitest Node 环境）：
 * 校验后台流异常独立重建且隔离前台会话、待回答交互按会话去重与收口、队列全量替换与断线清理、
 * 事件按 seq 去重与动画帧合批发布、Host 运行态权威以及队列编辑/移除/插队与只读拦截。
 */
import { describe, expect, it, vi } from 'vitest'

import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopSessionFrame } from '../src/shared/session-live.ts'
import {
  buildEmptyHistory,
  buildEventRecord,
  buildInitialSessions,
  buildQueueSnapshot,
  buildQueuedMessage,
  createStoreHarness,
} from './helpers/app-store-fixture.ts'

function makeEarlierSnapshotFrame(seq: number) {
  return {
    type: 'snapshot',
    header: { id: '甲-较早' },
    cursor: seq,
    records: [{ type: 'event', event: buildEventRecord('turn/start', seq, seq, { turn: 1 }) }],
    hasMore: false,
    projections: { asOfSeq: seq, values: {} },
  }
}

describe('WorkspaceStore 实时会话流、交互队列与帧合批', () => {
  it('后台观察流收到 abandoned 仅重建该会话连接，不干扰前台会话的历史、队列与审批', async () => {
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      return {}
    })
    const follows: Array<{
      readonly receive: (value: unknown) => void
      readonly dispose: ReturnType<typeof vi.fn>
    }> = []
    vi.spyOn(harness.bridge.remote, 'follow').mockImplementation((_endpoint, _args, receive) => {
      const dispose = vi.fn()
      follows.push({ receive, dispose })
      return dispose
    })

    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      store.selectSession('甲-较早')
      store.selectSession('甲-最近')

      harness.emitSessionFrame({
        type: 'session/queue',
        sessionId: '甲-最近',
        queue: buildQueueSnapshot([buildQueuedMessage('队列-1', '稍后处理')]),
      })
      harness.emitSessionFrame({
        type: 'session/interaction-requested',
        sessionId: '甲-最近',
        interaction: {
          kind: 'approval',
          key: 'approval:1',
          approvalId: '审批-1',
          toolName: 'Bash',
        },
      })

      const stopObserve = store.observeSession('甲-较早')

      follows[0]!.receive(makeEarlierSnapshotFrame(1))
      await vi.waitFor(() => {
        expect(store.sessionSnapshot('甲-较早').loadingHistory).toBe(false)
      })
      const focusedHistoryRef = store.getSnapshot().history

      follows[0]!.receive({
        type: 'assistant-stream',
        frame: {
          type: 'start',
          attemptId: '尝试-1',
          revision: 1,
          startedAfterSeq: 1,
          turn: 1,
          step: 0,
        },
      })
      follows[0]!.receive({
        type: 'assistant-stream',
        frame: {
          type: 'end',
          attemptId: '尝试-1',
          revision: 2,
          index: 0,
          outcome: { kind: 'abandoned' },
        },
      })

      await vi.waitFor(() => expect(follows).toHaveLength(2))
      expect(follows[0]!.dispose).toHaveBeenCalledOnce()

      follows[0]!.receive(makeEarlierSnapshotFrame(99))
      follows[1]!.receive(makeEarlierSnapshotFrame(2))
      await vi.waitFor(() => {
        expect(store.sessionSnapshot('甲-较早').history).toMatchObject({
          events: [{ seq: 1 }, { seq: 2 }],
        })
      })
      expect(store.getSnapshot().history).toBe(focusedHistoryRef)
      expect(store.getSnapshot().sessionQueue.items.map(item => item.id)).toEqual(['队列-1'])
      expect(store.getSnapshot().pendingInteractions.map(item => item.key)).toEqual(['approval:1'])

      stopObserve()
      expect(follows[1]!.dispose).toHaveBeenCalledOnce()
    } finally {
      store.dispose()
    }
  })

  it('待回答交互按会话隔离并去重，收到 Host resolved 帧后才从待处理集合移除', async () => {
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const respond = vi
      .fn()
      .mockResolvedValueOnce({ accepted: false as const, reason: 'in-flight' as const })
      .mockResolvedValueOnce({ accepted: true as const })
    harness.bridge.interactions = { respond }

    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      const questionFrame: DesktopSessionFrame = {
        type: 'session/interaction-requested',
        sessionId: '甲-最近',
        interaction: {
          kind: 'question',
          key: 'question:rpc-1',
          questions: [{ id: 'city', question: '查询哪个城市？' }],
        },
      }
      harness.emitSessionFrame(questionFrame)
      harness.emitSessionFrame(questionFrame)
      harness.emitSessionFrame({
        type: 'session/interaction-requested',
        sessionId: '乙-会话',
        interaction: {
          kind: 'approval',
          key: 'approval:rpc-2',
          approvalId: '审批-2',
          toolName: 'Bash',
        },
      })
      expect(store.getSnapshot().pendingInteractions.map(item => item.key)).toEqual([
        'question:rpc-1',
      ])

      store.selectSession('乙-会话')
      expect(store.getSnapshot().pendingInteractions.map(item => item.key)).toEqual([
        'approval:rpc-2',
      ])
      store.selectSession('甲-最近')

      await expect(
        store.respondPendingInteraction({
          kind: 'question',
          sessionId: '甲-最近',
          key: 'question:rpc-1',
          answers: [{ id: 'city', selected: [], custom: '北京' }],
        }),
      ).resolves.toEqual({ accepted: false, reason: 'in-flight' })
      expect(store.getSnapshot().pendingInteractions).toHaveLength(1)

      await expect(
        store.respondPendingInteraction({
          kind: 'question',
          sessionId: '甲-最近',
          key: 'question:rpc-1',
          answers: [{ id: 'city', selected: [], custom: '北京' }],
        }),
      ).resolves.toEqual({ accepted: true })
      expect(store.getSnapshot().pendingInteractions).toHaveLength(1)

      harness.emitSessionFrame({
        type: 'session/interaction-resolved',
        sessionId: '甲-最近',
        resolution: { kind: 'question', key: 'question:rpc-1', outcome: 'answered' },
      })
      expect(store.getSnapshot().pendingInteractions).toEqual([])
    } finally {
      store.dispose()
    }
  })

  it('实时事件按 seq 去重且以最终消息替换增量分片，不从 turn 事件推测运行状态', async () => {
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') {
        return {
          events: [
            buildEventRecord('user/message', 1, 100, {
              content: [{ type: 'text', text: '已有消息' }],
            }),
          ],
          sessionId: payload.sessionId,
        }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('turn/start', 2, 200, { turn: 1 }),
      })
      expect(store.selectedSession()?.running).toBe(false)
      expect(store.getSnapshot().liveEvents.map(item => item.seq)).toEqual([2])

      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('turn/start', 2, 200, { turn: 1 }),
      })
      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('assistant/chunk', 2.5, 225, {
          turn: 1,
          step: 0,
          chunk: { type: 'text-delta', index: 0, text: '实时' },
        }),
      })
      expect(store.getSnapshot().liveEvents.map(item => item.seq)).toEqual([2, 2.5])

      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('assistant/message', 3, 250, {
          turn: 1,
          step: 0,
          message: { content: [{ type: 'text', text: '实时回复' }] },
        }),
      })
      expect(store.getSnapshot().liveEvents.map(item => item.seq)).toEqual([2, 3])

      harness.hostCall.mockClear()
      store.selectSession('甲-最近')
      expect(harness.hostCall).not.toHaveBeenCalled()

      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('turn/end', 4, 300, { turn: 1 }),
      })
      expect(store.selectedSession()).toMatchObject({ running: false, updatedAt: 300 })
      expect(store.getSnapshot().liveEvents.map(item => item.seq)).toEqual([2, 3, 4])
    } finally {
      store.dispose()
    }
  })

  it('增量分片合批至动画帧广播，草稿输入与完整消息立即刷新，销毁时取消待执行帧', async () => {
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()

    let pendingCallback: FrameRequestCallback | undefined
    const rafSpy = vi.fn((callback: FrameRequestCallback) => {
      pendingCallback = callback
      return 1
    })
    const cancelRafSpy = vi.fn(() => {
      pendingCallback = undefined
    })
    vi.stubGlobal('requestAnimationFrame', rafSpy)
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy)

    const subscriber = vi.fn()
    store.subscribe(subscriber)
    const emitChunk = (seq: number) =>
      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('assistant/chunk', seq, seq * 100, {
          turn: 1,
          step: 0,
          chunk: { type: 'text-delta', index: 0, text: '实时' },
        }),
      })

    try {
      emitChunk(2)
      emitChunk(3)
      expect(rafSpy).toHaveBeenCalledTimes(1)
      expect(subscriber).not.toHaveBeenCalled()
      expect(store.getSnapshot().liveEvents.map(item => item.seq)).toEqual([2, 3])

      pendingCallback?.(0)
      expect(subscriber).toHaveBeenCalledTimes(1)

      emitChunk(4)
      store.setSessionDraft('甲-最近', '继续输入')
      expect(subscriber).toHaveBeenCalledTimes(2)
      expect(pendingCallback).toBeUndefined()

      emitChunk(5)
      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: '甲-最近',
        event: buildEventRecord('assistant/message', 6, 600, {
          turn: 1,
          step: 0,
          message: { content: [{ type: 'text', text: '完整回复' }] },
        }),
      })
      expect(subscriber).toHaveBeenCalledTimes(3)
      expect(store.getSnapshot().liveEvents.map(item => item.seq)).toEqual([6])
      expect(pendingCallback).toBeUndefined()

      emitChunk(7)
    } finally {
      store.dispose()
      vi.unstubAllGlobals()
    }
    expect(cancelRafSpy).toHaveBeenCalledTimes(3)
    expect(pendingCallback).toBeUndefined()
  })

  it('队列快照随断线与重连清空，Host 状态控制运行态，并支持编辑/移除/插队及拦截只读项编辑', async () => {
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'updateSessionQueue') return { accepted: true }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()

      harness.emitSessionFrame({
        type: 'session/queue',
        sessionId: '甲-最近',
        queue: buildQueueSnapshot([buildQueuedMessage('排队-1', '第一条')]),
      })
      expect(store.getSnapshot().sessionQueue.items.map(item => item.id)).toEqual(['排队-1'])

      harness.emitSessionFrame({
        type: 'session/queue',
        sessionId: '甲-最近',
        queue: buildQueueSnapshot([buildQueuedMessage('排队-2', '后来一条')]),
      })
      expect(store.getSnapshot().sessionQueue).toEqual(
        buildQueueSnapshot([buildQueuedMessage('排队-2', '后来一条')]),
      )

      harness.emitSessionFrame({ type: 'session/stream-reset' })
      expect(store.getSnapshot().sessionQueue).toEqual(buildQueueSnapshot([]))

      harness.emitSessionFrame({
        type: 'session/queue',
        sessionId: '甲-最近',
        queue: buildQueueSnapshot([buildQueuedMessage('排队-3', '重连前')]),
      })
      harness.emitHostStatus({ kind: 'unavailable', message: 'Host 正在重启' })
      expect(store.getSnapshot().sessionQueue).toEqual(buildQueueSnapshot([]))

      harness.emitSessionFrame({ type: 'session/subscribed', sessionId: '甲-最近', lastSeq: 1 })
      expect(store.getSnapshot().sessionQueue).toEqual(buildQueueSnapshot([]))
    } finally {
      store.dispose()
    }
  })

  it('编辑、移除、插队调用 updateSessionQueue，拦截只读项，并由 Host 状态控制运行态与移除清理', async () => {
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'updateSessionQueue') return { accepted: true }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      harness.emitSessionFrame({
        type: 'session/queue',
        sessionId: '甲-最近',
        queue: buildQueueSnapshot([
          buildQueuedMessage('待编辑', '旧内容'),
          buildQueuedMessage('待移除', '移除我'),
          buildQueuedMessage('待插入', '现在处理'),
          {
            id: '超长项',
            placement: 'queued',
            preview: '只读预览',
            previewTruncated: true,
            edit: { kind: 'read-only', reason: 'text-too-large' },
          },
        ]),
      })
      harness.hostCall.mockClear()

      await expect(
        store.updateSessionQueue('超长项', {
          kind: 'edit',
          content: [{ type: 'text', text: '错误覆盖' }],
        }),
      ).resolves.toBe(false)
      expect(harness.hostCall).not.toHaveBeenCalled()
      expect(store.getSnapshot().sessionQueue.items[3]?.edit).toEqual({
        kind: 'read-only',
        reason: 'text-too-large',
      })

      await expect(
        store.updateSessionQueue('待编辑', {
          kind: 'edit',
          content: [{ type: 'text', text: '新内容' }],
        }),
      ).resolves.toBe(true)
      await expect(store.updateSessionQueue('待移除', { kind: 'remove' })).resolves.toBe(true)
      await expect(store.updateSessionQueue('待插入', { kind: 'steer' })).resolves.toBe(true)

      expect(harness.hostCall).toHaveBeenNthCalledWith(1, 'updateSessionQueue', {
        sessionId: '甲-最近',
        itemId: '待编辑',
        action: { kind: 'edit', content: [{ type: 'text', text: '新内容' }] },
      })
      expect(harness.hostCall).toHaveBeenNthCalledWith(2, 'updateSessionQueue', {
        sessionId: '甲-最近',
        itemId: '待移除',
        action: { kind: 'remove' },
      })
      expect(harness.hostCall).toHaveBeenNthCalledWith(3, 'updateSessionQueue', {
        sessionId: '甲-最近',
        itemId: '待插入',
        action: { kind: 'steer' },
      })
      expect(store.getSnapshot().sessionQueue.items.map(item => [item.id, item.placement])).toEqual(
        [
          ['待编辑', 'queued'],
          ['待插入', 'steering'],
          ['超长项', 'queued'],
        ],
      )
      expect(store.getSnapshot().queueUpdatingIds).toEqual([])

      harness.emitHostFrame({ type: 'host/session-status', sessionId: '甲-最近', running: true })
      expect(store.selectedSession()).toMatchObject({ running: true, blank: false })
      harness.emitHostFrame({ type: 'host/session-status', sessionId: '甲-最近', running: false })
      expect(store.selectedSession()?.running).toBe(false)
      harness.emitHostFrame({ type: 'host/session-removed', sessionId: '甲-最近' })
      expect(store.getSnapshot().sessionQueue).toEqual(buildQueueSnapshot([]))
    } finally {
      store.dispose()
    }
  })
})
