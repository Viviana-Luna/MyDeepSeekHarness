/**
 * WorkspaceStore 会话归档、本地置顶与历史向前分页单元测试（运行在 Vitest Node 环境）：
 * 校验归档隐藏/恢复与置顶联动、跨实例本地置顶持久化、归档全集推送与能力不可用拦截、
 * 流重置与断线期间的过期归档隔离，以及更早历史分页按 seq 合并、不前移终止、断层拒拼与切会话隔离。
 */
import { describe, expect, it, vi } from 'vitest'

import { projectIdForCwd } from '../src/renderer/src/domain/project.ts'
import { PINNED_SESSION_IDS_STORAGE_KEY } from '../src/renderer/src/domain/session-pins.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import {
  buildEmptyHistory,
  buildEventRecord,
  buildInitialSessions,
  buildWorkspaceBaseline,
  createStoreHarness,
  extractHistorySeqs,
} from './helpers/app-store-fixture.ts'

describe('WorkspaceStore 会话归档与本地置顶', () => {
  it('按工作区基线隐藏归档会话并联动清理置顶，恢复后不抢占当前选中会话', async () => {
    let archivedIds = ['甲-较早']
    const harness = createStoreHarness(
      async (operation, payload) => {
        if (operation === 'listSessions') return buildInitialSessions()
        if (operation === 'listWorkspaces') return buildWorkspaceBaseline(archivedIds)
        if (operation === 'archiveSession') {
          archivedIds = [...new Set([...archivedIds, String(payload.sessionId)])]
          return { archivedSessionIds: archivedIds }
        }
        if (operation === 'unarchiveSession') {
          archivedIds = archivedIds.filter(id => id !== payload.sessionId)
          return { archivedSessionIds: archivedIds }
        }
        if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
        throw new Error(`测试未处理 Host 操作：${operation}`)
      },
      { [PINNED_SESSION_IDS_STORAGE_KEY]: JSON.stringify(['甲-最近', '已经失效']) },
    )

    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      expect(store.getSnapshot()).toMatchObject({
        sessionArchiveCapability: 'available',
        archivedSessionIds: ['甲-较早'],
        pinnedSessionIds: ['甲-最近'],
        selectedSessionId: '甲-最近',
      })
      expect(store.getSnapshot().sessions.map(s => s.sessionId)).toEqual([
        '甲-最近',
        '乙-会话',
        '无项目',
      ])

      await expect(store.archiveSession('甲-最近')).resolves.toBe(true)
      expect(harness.hostCall).toHaveBeenCalledWith('archiveSession', { sessionId: '甲-最近' })
      expect(store.getSnapshot()).toMatchObject({
        archivedSessionIds: ['甲-较早', '甲-最近'],
        pinnedSessionIds: [],
        archivingSessionIds: [],
        selectedProjectId: projectIdForCwd('/work/甲'),
        selectedSessionId: null,
      })
      expect(harness.stored.get(PINNED_SESSION_IDS_STORAGE_KEY)).toBe('[]')
      expect(store.getSnapshot().archivedSessions.map(s => s.sessionId)).toEqual([
        '甲-最近',
        '甲-较早',
      ])

      store.selectSession('乙-会话')
      await expect(store.unarchiveSession('甲-最近')).resolves.toBe(true)
      expect(store.getSnapshot().archivedSessions.map(s => s.sessionId)).toEqual(['甲-较早'])
      expect(store.getSnapshot().sessions.map(s => s.sessionId)).toContain('甲-最近')
      expect(
        store.getSnapshot().workspaces.find(ws => ws.workspaceId === '工作区-甲')?.sessionIds,
      ).toContain('甲-最近')
      expect(store.getSnapshot()).toMatchObject({
        selectedSessionId: '乙-会话',
        archivingSessionIds: [],
      })
    } finally {
      store.dispose()
    }
  })

  it('置顶仅做本机存储不发送 Host RPC 且支持跨实例恢复；归档全集覆盖并拦截不可用能力', async () => {
    let archivedIds: string[] = []
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'listWorkspaces') return buildWorkspaceBaseline(archivedIds)
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })

    const firstStore = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await firstStore.initialize()
      harness.hostCall.mockClear()

      firstStore.togglePinnedSession('乙-会话')
      firstStore.togglePinnedSession('甲-最近')
      expect(firstStore.getSnapshot().pinnedSessionIds).toEqual(['甲-最近', '乙-会话'])
      expect(harness.stored.get(PINNED_SESSION_IDS_STORAGE_KEY)).toBe(
        JSON.stringify(['甲-最近', '乙-会话']),
      )
      expect(harness.hostCall).not.toHaveBeenCalled()
    } finally {
      firstStore.dispose()
    }

    const secondStore = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await secondStore.initialize()
      expect(secondStore.getSnapshot().pinnedSessionIds).toEqual(['甲-最近', '乙-会话'])
      secondStore.togglePinnedSession('甲-最近')
      expect(secondStore.getSnapshot().pinnedSessionIds).toEqual(['乙-会话'])

      archivedIds = ['甲-最近', '甲-较早']
      harness.emitHostFrame({
        type: 'host/archived-sessions-changed',
        archivedSessionIds: archivedIds,
      })
      await vi.waitFor(() => {
        expect(secondStore.getSnapshot().sessions.map(s => s.sessionId)).toEqual([
          '乙-会话',
          '无项目',
        ])
      })
      expect(secondStore.getSnapshot()).toMatchObject({
        sessionArchiveCapability: 'available',
        archivedSessionIds: archivedIds,
        selectedProjectId: projectIdForCwd('/work/甲'),
        selectedSessionId: null,
      })
    } finally {
      secondStore.dispose()
    }

    const unavailableHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'listWorkspaces') throw new Error('当前 Host 不支持 Workspace')
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const unavailableStore = new WorkspaceStore(
      unavailableHarness.bridge,
      unavailableHarness.storage,
    )
    try {
      await unavailableStore.initialize()
      unavailableHarness.hostCall.mockClear()
      await expect(unavailableStore.archiveSession('甲-最近')).resolves.toBe(false)
      expect(unavailableStore.getSnapshot().sessionArchiveCapability).toBe('unavailable')
      expect(unavailableHarness.hostCall).not.toHaveBeenCalled()
    } finally {
      unavailableStore.dispose()
    }
  })

  it('流重置与断线均会作废在途归档及后续列表刷新，避免旧连接结果污染新状态', async () => {
    const archiveGate = Promise.withResolvers<unknown>()
    let workspaceSupported = true
    const resetHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'listWorkspaces') {
        if (!workspaceSupported) throw new Error('新 Host 未提供 Workspace 能力')
        return buildWorkspaceBaseline(['甲-较早'])
      }
      if (operation === 'archiveSession') return archiveGate.promise
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const resetStore = new WorkspaceStore(resetHarness.bridge, resetHarness.storage)
    try {
      await resetStore.initialize()
      const staleArchive = resetStore.archiveSession('甲-最近')
      await vi.waitFor(() => {
        expect(resetStore.getSnapshot().archivingSessionIds).toEqual(['甲-最近'])
      })

      workspaceSupported = false
      resetHarness.emitSessionFrame({ type: 'session/stream-reset' })
      await vi.waitFor(() => {
        expect(resetStore.getSnapshot()).toMatchObject({
          sessionArchiveCapability: 'unavailable',
          archivedSessionIds: [],
          archivingSessionIds: [],
        })
      })
      expect(resetStore.getSnapshot().sessions.map(s => s.sessionId)).toEqual([
        '甲-最近',
        '甲-较早',
        '乙-会话',
        '无项目',
      ])

      archiveGate.resolve({ archivedSessionIds: ['甲-较早', '甲-最近'] })
      await expect(staleArchive).resolves.toBe(false)
      expect(resetStore.getSnapshot().archivedSessionIds).toEqual([])
      expect(resetStore.getSnapshot().sessions.map(s => s.sessionId)).toContain('甲-最近')
    } finally {
      resetStore.dispose()
    }

    const listGate = Promise.withResolvers<unknown>()
    let listCalls = 0
    const disconnectHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') {
        listCalls += 1
        return listCalls === 1 ? buildInitialSessions() : listGate.promise
      }
      if (operation === 'listWorkspaces') {
        return buildWorkspaceBaseline(listCalls === 1 ? [] : ['甲-最近'])
      }
      if (operation === 'archiveSession') return { archivedSessionIds: ['甲-最近'] }
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const disconnectStore = new WorkspaceStore(disconnectHarness.bridge, disconnectHarness.storage)
    try {
      await disconnectStore.initialize()
      const archiveTask = disconnectStore.archiveSession('甲-最近')
      await vi.waitFor(() => {
        expect(listCalls).toBe(2)
        expect(disconnectStore.getSnapshot().archivedSessionIds).toEqual(['甲-最近'])
      })

      disconnectHarness.emitHostStatus({ kind: 'unavailable', message: 'Host 连接已中断' })
      expect(disconnectStore.getSnapshot()).toMatchObject({
        hostStatus: { kind: 'unavailable' },
        sessionArchiveCapability: 'checking',
        archivedSessionIds: [],
        loadingSessions: false,
      })

      listGate.resolve(buildInitialSessions())
      await expect(archiveTask).resolves.toBe(false)
      expect(disconnectStore.getSnapshot()).toMatchObject({
        sessionArchiveCapability: 'checking',
        archivedSessionIds: [],
        loadingSessions: false,
      })
      expect(disconnectStore.getSnapshot().sessions.map(s => s.sessionId)).toContain('甲-最近')
    } finally {
      disconnectStore.dispose()
    }
  })
})

describe('WorkspaceStore 历史向前分页', () => {
  it('正常合并去重更早页并沿用 hasMore，无进展页停止分页，断层页拒绝拼接并给出错误提示', async () => {
    const mergeHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage' && payload.beforeSeq === 3) {
        return {
          records: [
            buildEventRecord('user/message', 1, 100, { content: [{ type: 'text', text: '最早' }] }),
            buildEventRecord('assistant/message', 2, 200, {
              message: { content: [{ type: 'text', text: '较早' }] },
            }),
            buildEventRecord('user/message', 3, 300, {
              content: [{ type: 'text', text: '重叠项' }],
            }),
          ],
          hasMore: false,
        }
      }
      if (operation === 'loadSessionPage') {
        return {
          records: [
            buildEventRecord('user/message', 3, 300, {
              content: [{ type: 'text', text: '当前页重叠项' }],
            }),
            buildEventRecord('assistant/message', 4, 400, {
              message: { content: [{ type: 'text', text: '最新' }] },
            }),
          ],
          hasMore: true,
          sessionId: payload.sessionId,
        }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const mergeStore = new WorkspaceStore(mergeHarness.bridge, mergeHarness.storage)
    try {
      await mergeStore.initialize()
      mergeHarness.hostCall.mockClear()

      await expect(mergeStore.loadOlderHistory()).resolves.toBe(true)
      expect(mergeHarness.hostCall).toHaveBeenCalledWith('loadSessionPage', {
        sessionId: '甲-最近',
        throughSeq: 2,
        beforeSeq: 3,
        maxMessages: 25,
      })
      expect(extractHistorySeqs(mergeStore.getSnapshot().history)).toEqual([1, 2, 3, 4])
      expect(mergeStore.getSnapshot()).toMatchObject({
        historyHasMore: false,
        loadingOlderHistory: false,
      })
    } finally {
      mergeStore.dispose()
    }

    const stagnantHarness = createStoreHarness(async operation => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') {
        return {
          events: [
            buildEventRecord('user/message', 3, 300, {
              content: [{ type: 'text', text: '重叠项' }],
            }),
          ],
          hasMore: true,
        }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const stagnantStore = new WorkspaceStore(stagnantHarness.bridge, stagnantHarness.storage)
    try {
      await stagnantStore.initialize()
      const beforeSeqs = extractHistorySeqs(stagnantStore.getSnapshot().history)
      await expect(stagnantStore.loadOlderHistory()).resolves.toBe(false)
      expect(extractHistorySeqs(stagnantStore.getSnapshot().history)).toEqual(beforeSeqs)
      expect(stagnantStore.getSnapshot()).toMatchObject({
        historyHasMore: false,
        loadingOlderHistory: false,
      })
    } finally {
      stagnantStore.dispose()
    }

    const gapHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage' && payload.beforeSeq === 3) {
        return {
          events: [
            buildEventRecord('user/message', 1, 100, {
              content: [{ type: 'text', text: '缺口之前的消息' }],
            }),
          ],
          hasMore: true,
        }
      }
      if (operation === 'loadSessionPage') {
        return {
          events: [
            buildEventRecord('user/message', 3, 300, {
              content: [{ type: 'text', text: '当前页开头' }],
            }),
            buildEventRecord('assistant/message', 4, 400, {
              message: { content: [{ type: 'text', text: '最新' }] },
            }),
          ],
          hasMore: true,
          sessionId: payload.sessionId,
        }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const gapStore = new WorkspaceStore(gapHarness.bridge, gapHarness.storage)
    try {
      await gapStore.initialize()
      const beforeSeqs = extractHistorySeqs(gapStore.getSnapshot().history)
      await expect(gapStore.loadOlderHistory()).resolves.toBe(false)
      expect(extractHistorySeqs(gapStore.getSnapshot().history)).toEqual(beforeSeqs)
      expect(gapStore.getSnapshot()).toMatchObject({
        historyHasMore: true,
        loadingOlderHistory: false,
        historyError: '更早历史页与当前会话窗口不连续，请重试加载。',
      })
    } finally {
      gapStore.dispose()
    }
  })

  it('翻页请求未返回时切换会话，迟到旧页不会覆盖新会话历史', async () => {
    const olderGate = Promise.withResolvers<unknown>()
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage' && payload.beforeSeq === 3) return olderGate.promise
      if (operation === 'loadSessionPage' && payload.sessionId === '乙-会话') {
        return {
          events: [
            buildEventRecord('assistant/message', 20, 2_000, {
              message: { content: [{ type: 'text', text: '乙会话内容' }] },
            }),
          ],
          hasMore: false,
        }
      }
      if (operation === 'loadSessionPage') {
        return {
          events: [
            buildEventRecord('user/message', 3, 300, {
              content: [{ type: 'text', text: '甲会话内容' }],
            }),
          ],
          hasMore: true,
        }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      const loadingOlder = store.loadOlderHistory()
      store.selectSession('乙-会话')
      await vi.waitFor(() => {
        expect(extractHistorySeqs(store.getSnapshot().history)).toEqual([20])
      })

      olderGate.resolve({
        events: [
          buildEventRecord('user/message', 1, 100, {
            content: [{ type: 'text', text: '过期内容' }],
          }),
        ],
        hasMore: false,
      })
      await expect(loadingOlder).resolves.toBe(false)
      expect(store.getSnapshot()).toMatchObject({
        selectedSessionId: '乙-会话',
        historyHasMore: false,
      })
      expect(extractHistorySeqs(store.getSnapshot().history)).toEqual([20])
    } finally {
      store.dispose()
    }
  })
})
