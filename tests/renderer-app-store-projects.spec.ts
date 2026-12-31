/**
 * WorkspaceStore 项目选择、标签切换与快照隔离单元测试（运行在 Vitest Node 环境）：
 * 校验授权前草稿实体化竞态、首屏快照整批广播与切签历史保留、标签重排与未读/闭签留草稿，
 * 以及单工作区持久化收敛与 Work 模式双向记忆；工作区创建与会话变更见 `renderer-app-store-sessions.spec.ts`。
 */
import { describe, expect, it, vi } from 'vitest'

import { WORK_PROJECT_ID, projectIdForCwd } from '../src/renderer/src/domain/project.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import {
  buildEmptyHistory,
  buildEventRecord,
  buildInitialSessions,
  buildWorkspaceBaseline,
  createStoreHarness,
  extractHistorySeqs,
} from './helpers/app-store-fixture.ts'

async function basicSessionHost(operation: string, payload: Record<string, unknown>) {
  if (operation === 'listSessions') return buildInitialSessions()
  if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
  throw new Error(`测试未处理 Host 操作：${operation}`)
}

describe('WorkspaceStore 项目选择、标签切换与快照隔离', () => {
  it.each(['成功', '失败', '切换项目'] as const)(
    '授权前实体化草稿：%s 场景保留最新输入且不提前触发 promptSession',
    async outcome => {
      let sessions = buildInitialSessions()
      const gate = Promise.withResolvers<void>()
      const harness = createStoreHarness(async (operation, payload) => {
        if (operation === 'listSessions') return sessions
        if (operation === 'listWorkspaces') return buildWorkspaceBaseline()
        if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
        if (operation === 'createSessionForWorkspace') {
          await gate.promise
          if (outcome === '失败') throw new Error('会话创建失败')
          sessions = {
            items: [
              {
                sessionId: '授权新会话',
                updatedAt: 1000,
                running: false,
                blank: true,
                cwd: '/work/甲',
              },
              ...(sessions.items as unknown[]),
            ],
          }
          return { sessionId: '授权新会话' }
        }
        return { events: [] }
      })

      const store = new WorkspaceStore(harness.bridge, harness.storage)
      try {
        await store.initialize()
        store.selectProject(projectIdForCwd('/work/甲'), true)
        store.setNewSessionDraft('点击授权时的草稿')

        const pendingCreate = store.ensureComposerSession()
        store.setNewSessionDraft('等待期间继续输入的草稿')
        if (outcome === '切换项目') store.selectProject(projectIdForCwd('/work/乙'))
        gate.resolve()

        expect(await pendingCreate).toBe(outcome === '成功' ? '授权新会话' : null)
        if (outcome === '成功') {
          expect(store.getSnapshot().sessionDrafts['授权新会话']).toBe('等待期间继续输入的草稿')
        }
        if (outcome === '失败') {
          expect(store.getSnapshot().newSessionDraft).toBe('等待期间继续输入的草稿')
        }
        if (outcome === '切换项目') {
          expect(store.getSnapshot().selectedProjectId).toBe(projectIdForCwd('/work/乙'))
        }
        expect(harness.hostCall.mock.calls.some(([op]) => op === 'promptSession')).toBe(false)
      } finally {
        store.dispose()
      }
    },
  )

  it('整批应用 session/snapshot 仅广播一次，隔离迟到首屏并在切回标签后保留已读历史', async () => {
    const sampleEvents = [
      buildEventRecord('user/message', 1, 100, { content: [{ type: 'text', text: '历史问题' }] }),
      buildEventRecord('assistant/message', 2, 200, {
        message: { content: [{ type: 'text', text: '历史回答' }] },
      }),
    ]
    const firstPageGate = Promise.withResolvers<unknown>()
    let isFirstPage = true

    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage' && payload.sessionId === '甲-最近') {
        if (isFirstPage) {
          isFirstPage = false
          return firstPageGate.promise
        }
        return { events: sampleEvents.slice(1), hasMore: true }
      }
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })

    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      const initPromise = store.initialize()
      await vi.waitFor(() => expect(store.getSnapshot().loadingHistory).toBe(true))

      const listener = vi.fn()
      const unsubscribe = store.subscribe(listener)
      harness.emitSessionFrame({
        type: 'session/snapshot',
        sessionId: '甲-最近',
        events: sampleEvents,
        lastSeq: 2,
        hasMore: false,
      })
      expect(listener).toHaveBeenCalledOnce()
      expect(store.getSnapshot().loadingHistory).toBe(false)

      firstPageGate.resolve({ events: [], hasMore: false })
      await initPromise
      expect(extractHistorySeqs(store.getSnapshot().history)).toEqual([1, 2])

      store.selectSession('乙-会话')
      await vi.waitFor(() => expect(store.getSnapshot().loadingHistory).toBe(false))
      store.selectSession('甲-最近')
      expect(store.getSnapshot().loadingHistory).toBe(false)
      expect(extractHistorySeqs(store.getSnapshot().history)).toEqual([1, 2])

      await store.refreshSessions()
      expect(extractHistorySeqs(store.getSnapshot().history)).toEqual([1, 2])
      expect(store.getSnapshot().historyHasMore).toBe(false)
      unsubscribe()
    } finally {
      store.dispose()
    }
  })

  it('标签重排、未读标记与切签恢复右侧浮岛及草稿，关闭项目末签原地留草稿', async () => {
    const harness = createStoreHarness(basicSessionHost)
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      expect(store.getSnapshot().openedSessionIds).toEqual(['甲-最近'])

      store.setSessionDraft('甲-最近', '保留的草稿')
      store.initializeRightIsland('session-info')
      store.selectRightIsland('git-history')
      store.setView('trajectory')
      store.selectSession('乙-会话')
      expect(store.getSnapshot()).toMatchObject({
        activeView: 'conversation',
        activeRightIslandId: null,
        rightIslandsInitialized: false,
      })

      store.initializeRightIsland('session-info')
      store.selectRightIsland('file-outline-tasks')
      store.setView('files')

      harness.emitHostFrame({ type: 'host/session-status', sessionId: '甲-最近', running: false })
      expect(store.getSnapshot().unreadSessionIds).toEqual([])
      harness.emitHostFrame({ type: 'host/session-status', sessionId: '甲-最近', running: true })
      harness.emitHostFrame({ type: 'host/session-status', sessionId: '甲-最近', running: false })
      harness.emitHostFrame({ type: 'host/session-status', sessionId: '甲-最近', running: false })
      expect(store.getSnapshot().unreadSessionIds).toEqual(['甲-最近'])

      store.moveSessionTab('甲-最近', 1)
      expect(store.getSnapshot()).toMatchObject({
        openedSessionIds: ['乙-会话', '甲-最近'],
        selectedSessionId: '乙-会话',
        activeView: 'files',
        activeRightIslandId: 'file-outline-tasks',
        sessionDrafts: { '甲-最近': '保留的草稿' },
      })

      store.selectSessionTab('甲-最近')
      expect(store.getSnapshot()).toMatchObject({
        unreadSessionIds: [],
        selectedSessionId: '甲-最近',
        activeView: 'conversation',
        activeRightIslandId: 'git-history',
      })

      const projectAId = store.getSnapshot().selectedProjectId
      store.closeSessionTab('甲-最近')
      expect(store.getSnapshot()).toMatchObject({
        openedSessionIds: ['乙-会话'],
        selectedProjectId: projectAId,
        selectedSessionId: null,
        newSessionProjectId: projectAId,
        activeView: 'conversation',
        activeRightIslandId: null,
        rightIslandsInitialized: false,
        sessionDrafts: { '甲-最近': '保留的草稿' },
      })

      store.selectSessionTab('乙-会话')
      const projectBId = store.getSnapshot().selectedProjectId
      store.closeSessionTab('乙-会话')
      await store.refreshSessions()
      expect(store.getSnapshot()).toMatchObject({
        openedSessionIds: [],
        selectedProjectId: projectBId,
        selectedSessionId: null,
        newSessionProjectId: projectBId,
        sessionDrafts: { '甲-最近': '保留的草稿' },
      })

      store.selectSession('甲-最近')
      expect(store.getSnapshot()).toMatchObject({
        openedSessionIds: ['甲-最近'],
        selectedSessionId: '甲-最近',
        activeRightIslandId: 'git-history',
        sessionDrafts: { '甲-最近': '保留的草稿' },
      })
    } finally {
      store.dispose()
    }
  })

  it('维持单工作区不变量与持久化收敛，支持跨项目选会话及 Work 模式双向记忆', async () => {
    const projectAId = projectIdForCwd('/work/甲')
    const projectBId = projectIdForCwd('/work/乙')

    const harness = createStoreHarness(basicSessionHost)
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      expect(store.getSnapshot()).toMatchObject({
        selectedProjectId: projectAId,
        selectedSessionId: '甲-最近',
      })
      expect(store.focusedProject()?.id).toBe(projectAId)
      expect(store.selectedProject()?.id).toBe(projectAId)
      expect(store.focusedSessions().map(s => s.sessionId)).toEqual(['甲-最近', '甲-较早'])
      expect(store.getSnapshot().orphanSessions.map(s => s.sessionId)).toEqual(['无项目'])
      expect(harness.stored.get('mydsh:selected-project')).toBe(projectAId)

      store.selectProject(projectBId)
      expect(store.getSnapshot()).toMatchObject({
        selectedProjectId: projectBId,
        selectedSessionId: '乙-会话',
        activeView: 'conversation',
      })
      await vi.waitFor(() => {
        expect(harness.hostCall).toHaveBeenCalledWith(
          'loadSessionPage',
          expect.objectContaining({ sessionId: '乙-会话' }),
        )
      })

      store.selectProject(null)
      expect(store.getSnapshot().selectedProjectId).toBe(projectBId)
      store.selectProject('project:不存在')
      expect(store.getSnapshot().selectedProjectId).toBe(projectBId)

      store.enterWorkMode()
      expect(store.getSnapshot()).toMatchObject({
        activeView: 'conversation',
        navigationView: 'conversation',
        selectedProjectId: WORK_PROJECT_ID,
      })
      store.selectProject(null)
      expect(store.getSnapshot()).toMatchObject({
        selectedProjectId: projectBId,
        selectedSessionId: '乙-会话',
      })

      store.enterWorkMode()
      store.setView('files', { syncNavigation: true })
      expect(store.getSnapshot()).toMatchObject({
        activeView: 'files',
        navigationView: 'files',
        selectedProjectId: projectBId,
      })

      store.selectProject(projectAId)
      const secondStore = new WorkspaceStore(harness.bridge, harness.storage)
      try {
        await secondStore.initialize()
        expect(secondStore.getSnapshot()).toMatchObject({
          selectedProjectId: projectAId,
          selectedSessionId: '甲-最近',
        })
      } finally {
        secondStore.dispose()
      }
    } finally {
      store.dispose()
    }

    const persistedBeta = createStoreHarness(basicSessionHost, {
      'mydsh:selected-project': projectBId,
    })
    const restoredBetaStore = new WorkspaceStore(persistedBeta.bridge, persistedBeta.storage)
    try {
      await restoredBetaStore.initialize()
      expect(restoredBetaStore.getSnapshot()).toMatchObject({
        selectedProjectId: projectBId,
        selectedSessionId: '乙-会话',
      })
      expect(restoredBetaStore.focusedSessions().map(s => s.sessionId)).toEqual(['乙-会话'])
    } finally {
      restoredBetaStore.dispose()
    }

    const stalePersisted = createStoreHarness(basicSessionHost, {
      'mydsh:selected-project': 'project:已经移除',
    })
    const normalizedStore = new WorkspaceStore(stalePersisted.bridge, stalePersisted.storage)
    try {
      await normalizedStore.initialize()
      expect(normalizedStore.getSnapshot().selectedProjectId).toBe(projectAId)
      expect(stalePersisted.stored.get('mydsh:selected-project')).toBe(projectAId)
    } finally {
      normalizedStore.dispose()
    }
  })
})
