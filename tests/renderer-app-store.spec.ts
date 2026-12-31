/**
 * WorkspaceStore 浮岛布局、计划预览、协作换位与导航视图单元测试（运行在 Vitest Node 环境）：
 * 校验计划全文预览生命周期、插件投影合并与远端刷新、模式临时折叠与偏好持久化、
 * 浮岛协同换位与过期意图拦截、宽度边界/异常存储兜底以及顶栏/侧栏导航解耦；
 * 项目选择、模型权限、实时流与归档分页测试见对应 sibling spec。
 */
import { describe, expect, it, vi } from 'vitest'

import { PANEL_LAYOUT_STORAGE_KEYS } from '../src/renderer/src/domain/panel-layout.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import { parseDesktopHostFrame } from '../src/shared/host-live.ts'
import {
  SESSION_MODEL_CATALOG_FIXTURE,
  buildEmptyHistory,
  buildInitialSessions,
  createStoreHarness,
  registerCollaborationModes,
} from './helpers/app-store-fixture.ts'

const StubLeftPanel = () => null

describe('WorkspaceStore 计划预览、插件投影与模式协作', () => {
  it('计划全文预览绑定会话并仅自动打开一次，临时展开右栏后在关闭或切换时恢复现场', async () => {
    const harness = createStoreHarness(async operation =>
      operation === 'listSessions' ? buildInitialSessions() : { events: [] },
    )
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      const sessionId = store.getSnapshot().selectedSessionId!
      store.selectRightIsland('files')

      store.openPlanPreview(sessionId, '调用-1', '# 计划', '请求-1')
      expect(store.getSnapshot()).toMatchObject({
        activeRightIslandId: 'plan-preview',
        planPreview: { sessionId, id: '调用-1' },
      })

      store.closePlanPreview()
      expect(store.getSnapshot()).toMatchObject({ activeRightIslandId: 'files', planPreview: null })

      store.openPlanPreview(sessionId, '调用-1', '# 计划', '请求-1')
      expect(store.getSnapshot().planPreview).toBeNull()
      store.openPlanPreview('过期会话', '调用-2', '# 错误计划')
      expect(store.getSnapshot().planPreview).toBeNull()

      store.openPlanPreview(sessionId, '调用-1', '# 计划')
      store.closePlanPreview(sessionId, '过期调用')
      expect(store.getSnapshot().planPreview?.id).toBe('调用-1')

      store.selectRightIsland('session-info')
      store.closePlanPreview()
      expect(store.getSnapshot().activeRightIslandId).toBe('session-info')

      // 折叠状态下临时打开计划预览，不覆写持久化折叠偏好，退出或切换会话/视图后恢复原态。
      store.selectRightIsland('files')
      store.toggleInformation()
      store.openPlanPreview(sessionId, '调用-1', '# 计划')
      expect(store.getSnapshot()).toMatchObject({
        activeRightIslandId: 'plan-preview',
        informationCollapsed: false,
      })
      expect(harness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed)).toBe('true')

      store.openPlanPreview(sessionId, '调用-2', '# 第二份计划')
      store.closePlanPreview()
      expect(store.getSnapshot()).toMatchObject({
        activeRightIslandId: 'files',
        informationCollapsed: true,
        planPreview: null,
      })

      store.openPlanPreview(sessionId, '调用-1', '# 计划')
      store.selectSession('乙-会话')
      expect(store.getSnapshot()).toMatchObject({ informationCollapsed: true, planPreview: null })

      store.selectSession(sessionId)
      expect(store.getSnapshot()).toMatchObject({ activeRightIslandId: 'files', planPreview: null })

      store.openPlanPreview(sessionId, '调用-1', '# 计划')
      store.setView('files')
      expect(store.getSnapshot()).toMatchObject({
        activeView: 'files',
        activeRightIslandId: 'files',
        planPreview: null,
      })
    } finally {
      store.dispose()
    }
    expect(store.getSnapshot().planPreview).toBeNull()
  })

  it('按 seq 合并未知插件投影并在重连时清空，转发远端事件刷新设置与模型目录且隔离迟到响应', async () => {
    const harness = createStoreHarness(async operation =>
      operation === 'listSessions' ? buildInitialSessions() : { events: [] },
    )
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      const sessionId = store.getSnapshot().selectedSessionId!
      const emitPluginPatch = (seq: number, progress: number) =>
        harness.emitSessionFrame({
          type: 'session/plugin-projections',
          sessionId,
          change: { kind: 'patch', asOfSeq: seq, values: { 自定义插件: { progress } }, omitted: 0 },
        })

      emitPluginPatch(20, 2)
      emitPluginPatch(19, 1)
      await store.refreshSessions()
      expect(store.selectedSession()?.projections?.values?.自定义插件).toEqual({ progress: 2 })

      const loadModelsSpy = vi.spyOn(store, 'loadSessionModels').mockResolvedValue(true)
      const remoteEvents = [
        ['settings/document-updated', ['shell', 3]],
        ['llm/adapters-updated', []],
        ['credentials/reference-updated', ['DSH_TEST_KEY']],
      ] as const
      for (const [event, args] of remoteEvents) {
        harness.emitHostFrame(parseDesktopHostFrame({ type: 'host/remote-event', event, args })!)
      }
      expect(store.getSnapshot()).toMatchObject({
        hostSettingsRevision: 1,
        hostModelsRevision: 1,
        hostCredentialsRevision: 1,
      })
      expect(loadModelsSpy).toHaveBeenCalledTimes(3)
      expect(
        parseDesktopHostFrame({ type: 'host/remote-event', event: '插件/未知', args: [] }),
      ).toBeNull()
      expect(
        parseDesktopHostFrame({
          type: 'host/remote-event',
          event: 'settings/document-updated',
          args: ['shell', -1],
        }),
      ).toBeNull()
      loadModelsSpy.mockRestore()

      const slowCatalog = Promise.withResolvers<unknown>()
      harness.hostCall
        .mockImplementationOnce(() => slowCatalog.promise)
        .mockResolvedValueOnce(SESSION_MODEL_CATALOG_FIXTURE)
      const staleLoad = store.loadSessionModels(true)
      harness.emitHostFrame({ type: 'host/model-adapters-updated' })
      await vi.waitFor(() => {
        expect(store.getSnapshot().sessionModels?.groups).toEqual(
          SESSION_MODEL_CATALOG_FIXTURE.groups,
        )
      })
      slowCatalog.resolve({ ...SESSION_MODEL_CATALOG_FIXTURE, groups: [] })
      await staleLoad
      expect(store.getSnapshot().sessionModels?.groups).toEqual(
        SESSION_MODEL_CATALOG_FIXTURE.groups,
      )

      harness.emitHostStatus({ kind: 'connecting', message: '正在重连' })
      expect(store.selectedSession()?.projections?.values?.自定义插件).toBeUndefined()
    } finally {
      store.dispose()
    }
  })

  it('轨迹与连接模式临时折叠规则互不破坏用户偏好，从轨迹切会话或插件模式声明均正确恢复', async () => {
    const modeHarness = createStoreHarness(async () => buildInitialSessions())
    const modeStore = new WorkspaceStore(modeHarness.bridge, modeHarness.storage)
    modeStore.configureModes([
      { id: 'conversation', mainIslandId: 'conversation', sessionHome: true },
      { id: 'trajectory', mainIslandId: 'trajectory', collapsePanelsOnEnter: true },
      { id: 'connections', mainIslandId: 'connections', collapsePanelsOnEnter: 'right' },
    ])

    modeStore.toggleInformation()
    expect(modeStore.getSnapshot()).toMatchObject({
      navigationCollapsed: false,
      informationCollapsed: true,
    })
    expect(modeHarness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.navigationCollapsed)).toBeUndefined()
    expect(modeHarness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed)).toBe('true')

    modeStore.setView('trajectory')
    expect(modeStore.getSnapshot()).toMatchObject({
      activeView: 'trajectory',
      navigationCollapsed: true,
      informationCollapsed: true,
    })

    modeStore.toggleNavigation()
    modeStore.toggleInformation()
    expect(modeStore.getSnapshot()).toMatchObject({
      navigationCollapsed: false,
      informationCollapsed: false,
    })
    expect(modeHarness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed)).toBe('false')

    modeStore.setView('files')
    expect(modeStore.getSnapshot()).toMatchObject({
      activeView: 'files',
      navigationCollapsed: false,
      informationCollapsed: false,
    })

    modeStore.setView('connections')
    expect(modeStore.getSnapshot()).toMatchObject({
      navigationCollapsed: false,
      informationCollapsed: true,
    })
    modeStore.setView('files')
    expect(modeStore.getSnapshot()).toMatchObject({
      navigationCollapsed: false,
      informationCollapsed: false,
    })

    modeStore.setView('connections')
    modeStore.toggleNavigation()
    modeStore.toggleInformation()
    modeStore.setView('files')
    expect(modeStore.getSnapshot()).toMatchObject({
      navigationCollapsed: true,
      informationCollapsed: false,
    })
    expect(modeHarness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.navigationCollapsed)).toBe('true')

    modeStore.setView('connections')
    modeStore.resizeNavigation(320)
    modeStore.setView('files')
    expect(modeStore.getSnapshot()).toMatchObject({
      navigationCollapsed: false,
      informationCollapsed: false,
    })

    const restoreHarness = createStoreHarness(
      async (operation, payload) => {
        if (operation === 'listSessions') return buildInitialSessions()
        if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
        throw new Error(`测试未处理 Host 操作：${operation}`)
      },
      {
        [PANEL_LAYOUT_STORAGE_KEYS.navigationCollapsed]: 'true',
        [PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed]: 'false',
      },
    )
    const restoreStore = new WorkspaceStore(restoreHarness.bridge, restoreHarness.storage)
    try {
      restoreStore.configureModes([
        { id: 'conversation', mainIslandId: 'conversation', sessionHome: true },
        { id: 'trajectory', mainIslandId: 'trajectory', collapsePanelsOnEnter: true },
      ])
      await restoreStore.initialize()
      restoreStore.setView('trajectory')
      restoreStore.toggleNavigation()
      restoreStore.toggleInformation()
      restoreStore.selectSession('乙-会话')
      expect(restoreStore.getSnapshot()).toMatchObject({
        activeView: 'conversation',
        navigationCollapsed: true,
        informationCollapsed: false,
        selectedSessionId: '乙-会话',
      })
      expect(restoreHarness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.navigationCollapsed)).toBe('true')
      expect(restoreHarness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed)).toBe(
        'false',
      )
    } finally {
      restoreStore.dispose()
    }

    const pluginHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const pluginStore = new WorkspaceStore(pluginHarness.bridge, pluginHarness.storage)
    try {
      pluginStore.configureModes(
        [
          { id: 'example.home', mainIslandId: 'example.conversation-island', sessionHome: true },
          {
            id: 'example.focus',
            mainIslandId: 'example.focus-island',
            collapsePanelsOnEnter: true,
          },
        ],
        [
          { id: 'example.conversation-island', placements: ['main', 'right'] },
          { id: 'example.focus-island', placements: ['main'] },
        ],
      )
      await pluginStore.initialize()
      expect(pluginStore.getSnapshot().activeView).toBe('example.home')

      pluginStore.setView('example.focus')
      expect(pluginStore.getSnapshot()).toMatchObject({
        navigationCollapsed: true,
        informationCollapsed: true,
      })
      pluginStore.selectSession('乙-会话')
      expect(pluginStore.getSnapshot()).toMatchObject({
        activeView: 'example.home',
        selectedSessionId: '乙-会话',
        navigationCollapsed: false,
        informationCollapsed: false,
      })

      const intent = pluginStore.captureIslandCollaborationIntent()
      expect(pluginStore.presentIslandCollaboration(intent!, 'example.missing', 'main')).toBe(false)
      expect(pluginStore.getSnapshot().activeView).toBe('example.home')
      expect(pluginStore.presentIslandCollaboration(intent!, 'example.focus', 'main')).toBe(true)
      expect(pluginStore.getSnapshot().activeRightIslandId).toBe('example.conversation-island')
    } finally {
      pluginStore.dispose()
    }
  })

  it('终端视图保留并持久化折叠偏好；文件与终端协同换位可原样返回且拦截过期意图', async () => {
    const termHarness = createStoreHarness(async () => buildInitialSessions())
    const termStore = new WorkspaceStore(termHarness.bridge, termHarness.storage)
    termStore.setView('terminal')
    expect(termStore.getSnapshot()).toMatchObject({
      activeView: 'terminal',
      navigationCollapsed: false,
      informationCollapsed: false,
    })
    expect(termHarness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed)).toBeUndefined()
    termStore.toggleInformation()
    expect(termHarness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed)).toBe('true')
    termStore.setView('files')
    expect(termStore.getSnapshot()).toMatchObject({
      activeView: 'files',
      informationCollapsed: true,
    })

    const collabHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const collabStore = new WorkspaceStore(collabHarness.bridge, collabHarness.storage)
    try {
      registerCollaborationModes(collabStore)
      await collabStore.initialize()
      collabStore.initializeRightIsland('session-info')
      collabStore.selectRightIsland('git-history')
      expect(collabStore.getSnapshot().rightIslandSelectionRequest).toEqual({
        islandId: 'git-history',
        revision: 1,
      })

      const rightIntent = collabStore.captureIslandCollaborationIntent()
      expect(collabStore.presentIslandCollaboration(rightIntent!, 'files', 'right')).toBe(true)
      expect(collabStore.getSnapshot()).toMatchObject({
        activeView: 'conversation',
        activeRightIslandId: 'files',
        rightIslandSelectionRequest: { islandId: 'git-history', revision: 1 },
      })

      const mainIntent = collabStore.captureIslandCollaborationIntent()
      expect(collabStore.presentIslandCollaboration(mainIntent!, 'files', 'main')).toBe(true)
      expect(collabStore.getSnapshot()).toMatchObject({
        activeView: 'files',
        activeRightIslandId: 'conversation',
      })
      collabStore.setView('conversation')
      expect(collabStore.getSnapshot().activeRightIslandId).toBe('files')

      const staleIntent = collabStore.captureIslandCollaborationIntent()
      collabStore.selectRightIsland('terminal')
      expect(collabStore.presentIslandCollaboration(staleIntent!, 'files', 'right')).toBe(false)
      expect(collabStore.getSnapshot().activeRightIslandId).toBe('terminal')

      const termMainIntent = collabStore.captureIslandCollaborationIntent()
      expect(collabStore.presentIslandCollaboration(termMainIntent!, 'terminal', 'main')).toBe(true)
      expect(collabStore.getSnapshot()).toMatchObject({
        activeView: 'terminal',
        activeRightIslandId: 'conversation',
      })
      collabStore.setView('conversation')
      expect(collabStore.getSnapshot().activeRightIslandId).toBe('terminal')
    } finally {
      collabStore.dispose()
    }
  })
})

describe('WorkspaceStore 面板尺寸、持久化与顶栏/侧栏导航解耦', () => {
  it('执行宽度上下界夹紧、拖宽自动展开、持久化恢复与默认重置，并安全兜底非法或拒访存储', () => {
    const harness = createStoreHarness(async () => buildInitialSessions())
    const store = new WorkspaceStore(harness.bridge, harness.storage)

    expect(store.getSnapshot()).toMatchObject({
      navigationWidth: 260,
      informationWidth: 260,
      composerHeight: 112,
      panelCapsulesPersistent: false,
      navigationCollapsed: false,
      informationCollapsed: false,
    })

    store.resizeNavigation(120)
    store.resizeInformation(500)
    expect(store.getSnapshot()).toMatchObject({ navigationWidth: 190, informationWidth: 500 })
    expect(harness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.navigationWidth)).toBe('190')
    expect(harness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.informationWidth)).toBe('500')

    store.resizeNavigation(500)
    store.resizeInformation(120)
    expect(store.getSnapshot()).toMatchObject({ navigationWidth: 340, informationWidth: 260 })

    store.toggleNavigation()
    store.toggleInformation()
    store.resizeNavigation(300.5)
    store.resizeInformation(360)
    expect(store.getSnapshot()).toMatchObject({
      navigationWidth: 300.5,
      informationWidth: 360,
      navigationCollapsed: false,
      informationCollapsed: false,
    })
    expect(harness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.navigationCollapsed)).toBe('false')
    expect(harness.stored.get(PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed)).toBe('false')

    store.resizeNavigation(288)
    store.resizeInformation(396)
    store.resizeComposer(244)
    store.setConversationWidth(1040)
    store.setPanelCapsulesPersistent(true)
    store.toggleNavigation()
    store.toggleInformation()

    const restored = new WorkspaceStore(harness.bridge, harness.storage)
    expect(restored.getSnapshot()).toMatchObject({
      navigationWidth: 288,
      informationWidth: 396,
      composerHeight: 244,
      conversationWidth: 1040,
      panelCapsulesPersistent: false,
      navigationCollapsed: true,
      informationCollapsed: true,
    })
    restored.setConversationWidth(null)
    expect(
      new WorkspaceStore(harness.bridge, harness.storage).getSnapshot().conversationWidth,
    ).toBeNull()

    restored.resetPanelWidth('navigation')
    restored.resetPanelWidth('information')
    restored.resetComposerHeight()
    expect(restored.getSnapshot()).toMatchObject({
      navigationWidth: 260,
      informationWidth: 260,
      composerHeight: 112,
      navigationCollapsed: true,
    })

    const boundedHarness = createStoreHarness(async () => buildInitialSessions(), {
      [PANEL_LAYOUT_STORAGE_KEYS.navigationWidth]: '100',
      [PANEL_LAYOUT_STORAGE_KEYS.informationWidth]: '900',
      [PANEL_LAYOUT_STORAGE_KEYS.composerHeight]: '900',
      [PANEL_LAYOUT_STORAGE_KEYS.panelCapsulesPersistent]: 'yes',
      [PANEL_LAYOUT_STORAGE_KEYS.navigationCollapsed]: 'true',
      [PANEL_LAYOUT_STORAGE_KEYS.informationCollapsed]: 'yes',
    })
    expect(
      new WorkspaceStore(boundedHarness.bridge, boundedHarness.storage).getSnapshot(),
    ).toMatchObject({
      navigationWidth: 190,
      informationWidth: 900,
      composerHeight: 360,
      navigationCollapsed: true,
      informationCollapsed: false,
    })

    const invalidHarness = createStoreHarness(async () => buildInitialSessions(), {
      [PANEL_LAYOUT_STORAGE_KEYS.navigationWidth]: 'NaN',
      [PANEL_LAYOUT_STORAGE_KEYS.informationWidth]: '   ',
    })
    expect(
      new WorkspaceStore(invalidHarness.bridge, invalidHarness.storage).getSnapshot(),
    ).toMatchObject({
      navigationWidth: 260,
      informationWidth: 260,
      composerHeight: 112,
    })

    const deniedStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: () => {
        throw new Error('禁止读取')
      },
      setItem: () => {
        throw new Error('禁止写入')
      },
    }
    const deniedStore = new WorkspaceStore(harness.bridge, deniedStorage)
    expect(() => {
      deniedStore.toggleNavigation()
      deniedStore.resizeNavigation(280)
      deniedStore.resizeInformation(320)
      deniedStore.resizeComposer(220)
    }).not.toThrow()
    expect(deniedStore.getSnapshot()).toMatchObject({
      navigationWidth: 280,
      informationWidth: 320,
      composerHeight: 220,
      navigationCollapsed: false,
    })
  })

  it('非对话视图关闭后台会话标签不抢占主区，复用空白会话重新打开标签，顶栏切换不覆写 navigationView', async () => {
    const harness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listSessions') return buildInitialSessions()
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    try {
      await store.initialize()
      store.configureModes([
        {
          id: 'conversation',
          mainIslandId: 'conversation',
          sessionHome: true,
          left: StubLeftPanel,
        },
        { id: 'files', mainIslandId: 'files', left: StubLeftPanel },
        { id: 'changes', mainIslandId: 'changes', left: StubLeftPanel },
        {
          id: 'connections',
          mainIslandId: 'connections',
          left: StubLeftPanel,
          collapsePanelsOnEnter: 'right',
        },
        {
          id: 'database',
          mainIslandId: 'connections',
          left: StubLeftPanel,
          collapsePanelsOnEnter: 'right',
        },
        { id: 'terminal', mainIslandId: 'terminal' },
        { id: 'browser', mainIslandId: 'browser' },
        {
          id: 'plugins',
          mainIslandId: 'plugins',
          left: StubLeftPanel,
          collapsePanelsOnEnter: true,
        },
      ])

      const id = store.getSnapshot().selectedSessionId!
      store.setView('files')
      store.closeSessionTab(id)
      expect(store.getSnapshot()).toMatchObject({ activeView: 'files', selectedSessionId: id })
      expect(store.getSnapshot().openedSessionIds).not.toContain(id)

      store.setView('conversation')
      expect(store.getSnapshot().openedSessionIds).toContain(id)
      store.setView('terminal')
      store.selectSessionTab(id)
      expect(store.getSnapshot().activeView).toBe('conversation')

      store.setView('connections')
      store.closeSessionTab(id)
      expect(store.getSnapshot()).toMatchObject({
        activeView: 'connections',
        selectedSessionId: id,
      })
      expect(store.getSnapshot().openedSessionIds).not.toContain(id)

      store.selectSession(id)
      expect(store.getSnapshot().navigationView).toBe('conversation')
      for (const view of ['browser', 'terminal', 'files', 'changes', 'connections'] as const) {
        store.setView(view)
        expect(store.getSnapshot().activeView).toBe(view)
        expect(store.getSnapshot().navigationView).toBe('conversation')
      }

      store.setView('files', { syncNavigation: true })
      expect(store.getSnapshot()).toMatchObject({ activeView: 'files', navigationView: 'files' })
      store.setView('browser')
      expect(store.getSnapshot()).toMatchObject({ activeView: 'browser', navigationView: 'files' })
      store.setView('terminal', { syncNavigation: true })
      expect(store.getSnapshot()).toMatchObject({ activeView: 'terminal', navigationView: 'files' })

      store.setView('plugins', { syncNavigation: true })
      expect(store.getSnapshot()).toMatchObject({
        activeView: 'plugins',
        navigationView: 'files',
        navigationCollapsed: true,
      })
      store.selectSessionTab(id)
      expect(store.getSnapshot()).toMatchObject({
        activeView: 'conversation',
        navigationView: 'files',
        navigationCollapsed: false,
      })
      store.setNavigationView('conversation')
      expect(store.getSnapshot().navigationView).toBe('conversation')
    } finally {
      store.dispose()
    }

    const blankSession = {
      sessionId: '甲-空会话',
      cwd: '/Users/tester/alpha',
      blank: true,
      running: false,
      title: '新会话',
    }
    const blankHarness = createStoreHarness(async (operation, payload) => {
      if (operation === 'listWorkspaces') {
        return {
          items: [
            {
              workspaceId: 'ws-alpha',
              title: 'alpha',
              path: '/Users/tester/alpha',
              createdAt: '2026-11-27T00:00:00.000Z',
              updatedAt: '2026-11-27T00:00:00.000Z',
              sessionIds: [blankSession.sessionId],
            },
          ],
          archivedSessionIds: [],
        }
      }
      if (operation === 'listSessions') return { items: [blankSession], archivedSessionIds: [] }
      if (operation === 'loadSessionPage') return buildEmptyHistory(payload.sessionId)
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const blankStore = new WorkspaceStore(blankHarness.bridge, blankHarness.storage)
    try {
      await blankStore.initialize()
      blankStore.setView('files')
      blankStore.closeSessionTab(blankSession.sessionId)
      expect(blankStore.getSnapshot().openedSessionIds).toEqual([])

      await expect(blankStore.createSession()).resolves.toBe(true)
      expect(blankStore.getSnapshot()).toMatchObject({
        activeView: 'conversation',
        selectedSessionId: blankSession.sessionId,
        openedSessionIds: [blankSession.sessionId],
      })
    } finally {
      blankStore.dispose()
    }
  })
})
