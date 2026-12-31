/**
 * WorkspaceStore 工作区创建、会话操作与拖入目录单元测试（运行在 Vitest Node 环境）：
 * 校验 Durable Workspace 主进程 opaque id 桥接、新建项目延迟建会话与重试、四种建会话路径
 * （legacy cwd / Durable Workspace / 无项目 / Work 懒注册）、重命名/分叉/排序以及拖入文件夹自动路由。
 */
import { describe, expect, it, vi } from 'vitest'

import { WORK_PROJECT_ID, projectIdForCwd } from '../src/renderer/src/domain/project.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import {
  buildEmptyHistory,
  buildInitialSessions,
  buildWorkspaceBaseline,
  createStoreHarness,
} from './helpers/app-store-fixture.ts'

describe('WorkspaceStore 工作区创建、会话操作与拖入目录', () => {
  it('Durable Workspace 使用主进程 opaque id 调项目服务，目录选择异常不污染全局错误', async () => {
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'listWorkspaces') return buildWorkspaceBaseline()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'pickWorkspaceDirectory') {
        throw new Error("Error invoking remote method 'dsh-desktop:host:call': Error: 目录选择失败")
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const projectCall = vi.fn(async () => ({ available: true }))
    harness.bridge.projects = {
      list: async () => [
        {
          id: '受信任-甲',
          name: '甲',
          cwd: '/work/甲',
          displayPath: '/work/甲',
          sessionCount: 2,
          lastActivity: 300,
        },
      ],
      call: projectCall,
    }

    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      await store.callProject('gitSummary')
      await expect(store.revealProject(projectIdForCwd('/work/甲'))).resolves.toBe(true)

      expect(store.selectedProject()?.id).toBe(projectIdForCwd('/work/甲'))
      expect(store.selectedProject()?.projectAccessId).toBe('受信任-甲')
      expect(projectCall).toHaveBeenCalledWith('gitSummary', { projectId: '受信任-甲' })
      expect(projectCall).toHaveBeenCalledWith('revealInFinder', { projectId: '受信任-甲' })

      await expect(store.createWorkspace()).rejects.toThrow('目录选择失败')
      expect(store.getSnapshot().error).toBeNull()
    } finally {
      store.dispose()
    }
  })

  it('新建项目停留在草稿态，首次发送先创建会话再发送，失败保留草稿可重试', async () => {
    let sessions = buildInitialSessions()
    let workspaces = buildWorkspaceBaseline()
    let failCreate = true
    const createdWorkspace = {
      workspaceId: '工作区-新项目',
      path: '/work/新项目',
      title: '新项目',
      sessionIds: [] as string[],
      createdAt: '2026-09-11T06:00:00.000Z',
      updatedAt: '2026-09-11T06:00:00.000Z',
    }

    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return sessions
      if (operation === 'listWorkspaces') return workspaces
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'pickWorkspaceDirectory') return createdWorkspace.path
      if (operation === 'createWorkspace') {
        workspaces = {
          items: [...(workspaces.items as unknown[]), createdWorkspace],
          archivedSessionIds: [],
        }
        return { workspace: createdWorkspace, created: true }
      }
      if (operation === 'createSessionForWorkspace') {
        if (failCreate) throw new Error('会话创建失败')
        sessions = {
          items: [
            {
              sessionId: '新项目-会话',
              updatedAt: 500,
              running: false,
              blank: true,
              cwd: createdWorkspace.path,
            },
            ...(sessions.items as unknown[]),
          ],
        }
        const items = [...(workspaces.items as Array<Record<string, unknown>>)]
        const idx = items.findIndex(item => item.workspaceId === createdWorkspace.workspaceId)
        items[idx] = { ...items[idx], sessionIds: ['新项目-会话'] }
        workspaces = { ...workspaces, items }
        return { sessionId: '新项目-会话' }
      }
      if (operation === 'promptSession') return { accepted: true }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })

    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      await expect(store.createWorkspace()).resolves.toBe(true)

      const newProjectId = projectIdForCwd(createdWorkspace.path)
      expect(store.getSnapshot()).toMatchObject({
        selectedProjectId: newProjectId,
        selectedSessionId: null,
        newSessionProjectId: newProjectId,
        newSessionDraft: '',
      })
      expect(store.focusedSessions()).toHaveLength(0)
      expect(harness.hostCall).not.toHaveBeenCalledWith(
        'createSessionForWorkspace',
        expect.anything(),
      )

      store.setNewSessionDraft('第一条消息')
      await expect(store.sendMessage('第一条消息')).resolves.toBe(false)
      expect(store.getSnapshot()).toMatchObject({
        selectedSessionId: null,
        newSessionProjectId: newProjectId,
        newSessionDraft: '第一条消息',
        creatingSession: false,
        error: '会话创建失败',
      })
      expect(harness.hostCall).not.toHaveBeenCalledWith('promptSession', expect.anything())

      failCreate = false
      store.setNewSessionDraft('第一条消息')
      harness.hostCall.mockClear()
      await expect(store.sendMessage('第一条消息')).resolves.toBe(true)

      const ops = harness.hostCall.mock.calls.map(([op]) => op)
      expect(ops.filter(op => op === 'createSessionForWorkspace')).toHaveLength(1)
      expect(ops.filter(op => op === 'promptSession')).toHaveLength(1)
      expect(ops.indexOf('createSessionForWorkspace')).toBeLessThan(ops.indexOf('promptSession'))
      expect(harness.hostCall).toHaveBeenCalledWith('createSessionForWorkspace', {
        workspaceId: createdWorkspace.workspaceId,
      })
      expect(harness.hostCall).toHaveBeenCalledWith(
        'promptSession',
        expect.objectContaining({
          sessionId: '新项目-会话',
          mode: 'queue',
          content: [{ type: 'text', text: '第一条消息' }],
        }),
      )
      expect(store.getSnapshot()).toMatchObject({
        selectedProjectId: newProjectId,
        selectedSessionId: '新项目-会话',
        newSessionProjectId: null,
        newSessionDraft: '',
        creatingSession: false,
        error: null,
      })
      expect(store.getSnapshot().sessionDrafts['新项目-会话']).toBeUndefined()
    } finally {
      store.dispose()
    }
  })

  it('兼容 legacy cwd、Durable Workspace、无项目及 Work 懒注册四种建会话路径', async () => {
    let sessions = buildInitialSessions()
    let listReads = 0
    const slowRefresh = Promise.withResolvers<unknown>()
    const legacyHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') {
        listReads += 1
        return listReads === 2 ? slowRefresh.promise : sessions
      }
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'createSession') {
        sessions = {
          items: [
            { sessionId: '甲-新建', updatedAt: 400, running: false, blank: true, cwd: '/work/甲' },
            ...(sessions.items as unknown[]),
          ],
        }
        return { sessionId: '甲-新建' }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const legacyStore = new WorkspaceStore(legacyHarness.bridge, legacyHarness.storage)
    try {
      await legacyStore.initialize()
      expect(legacyHarness.hostCall).toHaveBeenCalledWith('loadSessionPage', {
        sessionId: '甲-最近',
        throughSeq: 0,
        maxMessages: 25,
      })
      legacyHarness.hostCall.mockClear()

      const refreshing = legacyStore.refreshSessions()
      await vi.waitFor(() => expect(listReads).toBe(2))
      const creating = legacyStore.createSession()
      for (let i = 0; i < 20; i += 1) {
        legacyHarness.emitHostFrame({ type: 'host/workspace-order-changed', workspaceIds: [] })
      }
      slowRefresh.resolve(buildInitialSessions())
      await Promise.all([refreshing, creating])
      expect(listReads).toBe(3)
      expect(legacyHarness.hostCall).toHaveBeenCalledWith('createSession', { cwd: '/work/甲' })
      expect(legacyStore.getSnapshot()).toMatchObject({
        selectedProjectId: projectIdForCwd('/work/甲'),
        selectedSessionId: '甲-新建',
        creatingSession: false,
      })
      expect(legacyStore.focusedSessions().map(item => item.sessionId)).toContain('甲-新建')
    } finally {
      legacyStore.dispose()
    }

    let orphanSessions: { items: Array<Record<string, unknown>> } = {
      items: [{ sessionId: '无项目', updatedAt: 100, running: false, blank: false }],
    }
    const orphanHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return orphanSessions
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'createSession') {
        expect(payload).toEqual({})
        orphanSessions = {
          items: [
            { sessionId: '无项目-新建', updatedAt: 500, running: false, blank: true },
            ...orphanSessions.items,
          ],
        }
        return { sessionId: '无项目-新建' }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const orphanStore = new WorkspaceStore(orphanHarness.bridge, orphanHarness.storage)
    try {
      await orphanStore.initialize()
      expect(orphanStore.selectedProject()).toBeUndefined()
      orphanHarness.hostCall.mockClear()
      await orphanStore.createSession()
      expect(orphanHarness.hostCall).toHaveBeenCalledWith('createSession', {})
      expect(orphanStore.getSnapshot()).toMatchObject({
        selectedProjectId: null,
        selectedSessionId: '无项目-新建',
        creatingSession: false,
      })
    } finally {
      orphanStore.dispose()
    }

    const workDir = '/Users/luna/.mydsh/work'
    let workEnsured = false
    let workSessions: { items: Array<Record<string, unknown>> } = {
      items: [...(buildInitialSessions().items as Array<Record<string, unknown>>)],
    }
    const workHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return workSessions
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'mydshWork.info') return { path: workDir }
      if (operation === 'mydshWork.ensure') {
        workEnsured = true
        return {
          workspace: {
            workspaceId: 'work-ws-1',
            path: workDir,
            title: 'Work',
            sessionIds: [],
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
          created: true,
        }
      }
      if (operation === 'listWorkspaces') {
        const baseItems = buildWorkspaceBaseline().items as Array<Record<string, unknown>>
        const extraWork = workEnsured
          ? [
              {
                workspaceId: 'work-ws-1',
                path: workDir,
                title: 'Work',
                sessionIds: ['work-新会话'],
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
            ]
          : []
        return { items: [...baseItems, ...extraWork], archivedSessionIds: [] }
      }
      if (operation === 'createSessionForWorkspace') {
        const id = payload.workspaceId === 'work-ws-1' ? 'work-新会话' : '乙-新建'
        const cwd = payload.workspaceId === 'work-ws-1' ? workDir : '/work/乙'
        workSessions = {
          items: [
            { sessionId: id, updatedAt: 900, running: false, blank: true, cwd },
            ...workSessions.items,
          ],
        }
        return { sessionId: id }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const workStore = new WorkspaceStore(workHarness.bridge, workHarness.storage)
    try {
      await workStore.initialize()
      expect(workHarness.hostCall).toHaveBeenCalledWith('mydshWork.info', {})
      expect(workEnsured).toBe(false)

      await workStore.createSession(projectIdForCwd('/work/乙'))
      expect(workHarness.hostCall).toHaveBeenCalledWith('createSessionForWorkspace', {
        workspaceId: '工作区-乙',
      })
      expect(workStore.getSnapshot().selectedSessionId).toBe('乙-新建')

      workStore.enterWorkMode()
      await workStore.createSession(WORK_PROJECT_ID)
      expect(workEnsured).toBe(true)
      expect(workHarness.hostCall).toHaveBeenCalledWith('mydshWork.ensure', {})
      expect(workStore.getSnapshot()).toMatchObject({
        activeView: 'conversation',
        navigationView: 'conversation',
        selectedProjectId: WORK_PROJECT_ID,
        selectedSessionId: 'work-新会话',
      })
    } finally {
      workStore.dispose()
    }
  })

  it('会话重命名、分叉、工作区排序与拖入目录均由 Host 权威收口', async () => {
    let sessions = buildInitialSessions()
    let workspaces = buildWorkspaceBaseline()
    const setAlphaSessions = (ids: readonly string[]) => {
      const items = [...(workspaces.items as Array<Record<string, unknown>>)]
      const index = items.findIndex(item => item.workspaceId === '工作区-甲')
      const updated = { ...items[index], sessionIds: [...ids] }
      items[index] = updated
      workspaces = { ...workspaces, items }
      return updated
    }

    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return sessions
      if (operation === 'listWorkspaces') return workspaces
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      if (operation === 'renameSession') return { title: '固定标题', seq: 21 }
      if (operation === 'forkSession') {
        sessions = {
          items: [
            { sessionId: '甲-分叉', updatedAt: 410, running: false, blank: false, cwd: '/work/甲' },
            ...(sessions.items as unknown[]),
          ],
        }
        setAlphaSessions(['甲-分叉', '甲-最近', '甲-较早'])
        return { sessionId: '甲-分叉', workspaceAttachFailed: false }
      }
      if (operation === 'reorderWorkspaceSession') {
        return { workspace: setAlphaSessions(['甲-较早', '甲-分叉', '甲-最近']) }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      await expect(store.renameSession('甲-最近', '  固定标题  ')).resolves.toBe(true)
      expect(store.selectedSession()).toMatchObject({
        sessionId: '甲-最近',
        projections: { values: { title: '固定标题' } },
      })
      expect(harness.hostCall).toHaveBeenCalledWith('renameSession', {
        sessionId: '甲-最近',
        title: '  固定标题  ',
      })

      await expect(store.forkSession('甲-最近')).resolves.toBe(true)
      expect(store.getSnapshot().selectedSessionId).toBe('甲-分叉')

      await expect(
        store.reorderWorkspaceSession(projectIdForCwd('/work/甲'), '甲-较早', '甲-分叉'),
      ).resolves.toBe(true)
      expect(harness.hostCall).toHaveBeenCalledWith('reorderWorkspaceSession', {
        workspaceId: '工作区-甲',
        sessionId: '甲-较早',
        beforeSessionId: '甲-分叉',
      })
      expect(
        store.getSnapshot().projects.find(p => p.id === projectIdForCwd('/work/甲'))?.sessionIds,
      ).toEqual(['甲-较早', '甲-分叉', '甲-最近'])
    } finally {
      store.dispose()
    }

    const managed = [
      {
        id: 'proj-existing',
        name: 'MyHoney',
        paths: ['/work/MyHoney-web', '/work/MyHoney-api'],
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]
    const dropWorkspaces = [
      {
        workspaceId: 'ws-web',
        path: '/work/MyHoney-web',
        title: 'MyHoney',
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        workspaceId: 'ws-api',
        path: '/work/MyHoney-api',
        title: 'MyHoney-api',
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        workspaceId: 'ws-work',
        path: '/work/builtin-work',
        title: 'Work',
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]
    const dropHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return { items: [] }
      if (operation === 'listWorkspaces') return { items: dropWorkspaces, archivedSessionIds: [] }
      if (operation === 'mydshWork.info') return { path: '/work/builtin-work' }
      if (operation === 'listManagedProjects') return [...managed]
      if (operation === 'createManagedProject') {
        const paths = payload.paths as string[]
        const created = {
          id: 'proj-dropped',
          name: 'NewApp',
          paths,
          sessionIds: [],
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        }
        managed.unshift(created)
        dropWorkspaces.unshift({
          workspaceId: 'ws-dropped',
          path: paths[0]!,
          title: 'NewApp',
          sessionIds: [],
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
        })
        return created
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const dropStore = new WorkspaceStore(dropHarness.bridge, dropHarness.storage)
    try {
      await dropStore.initialize()
      expect(await dropStore.openDroppedDirectories(['/work/NewApp'])).toBe(true)
      expect(dropStore.getSnapshot().selectedProjectId).toBe('proj-dropped')

      expect(await dropStore.openDroppedDirectories(['/work/MyHoney-api'])).toBe(true)
      expect(dropStore.getSnapshot().selectedProjectId).toBe('proj-existing')
      expect(dropStore.selectedProject()?.cwd).toBe('/work/MyHoney-api')
      expect(
        dropHarness.hostCall.mock.calls.filter(([op]) => op === 'createManagedProject'),
      ).toHaveLength(1)

      expect(await dropStore.openDroppedDirectories(['/work/builtin-work'])).toBe(true)
      expect(dropStore.getSnapshot().selectedProjectId).toBe('project:work')
    } finally {
      dropStore.dispose()
    }
  })
})
