// @vitest-environment jsdom

/**
 * 回归验证会话模型与权限控制投影的水位隔离，以及右侧「会话概览」标题读取逻辑：
 * - 插件投影推进 `session.projections.asOfSeq` 后，切项目/切会话回来不得用旧列表摘要反冲模型和权限；
 * - 实时权威帧（`session/follow` / `session/control`）可在相同序号覆盖摘要缓存；
 * - 较早发出的 `listSessions` 晚于本地 `selectSessionModel` 返回时不得覆盖新选模型；
 * - `session/stream-reset` 清理控制投影时不得把旧模型或权限残留在 `session.projections` 上；
 * - 右侧「会话详情」优先显示 `projections.values.title` 而非「未命名会话」。
 */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import { projectIdForCwd } from '../src/renderer/src/domain/project.ts'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../src/renderer/src/platform/contracts.ts'
import type { IslandContribution } from '../src/renderer/src/plugins/registry.ts'
import type { DesktopSessionFrame } from '../src/shared/session-live.ts'

const mockedStoreRef = vi.hoisted(() => ({ current: null as WorkspaceStore | null }))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => {
    if (mockedStoreRef.current === null) throw new Error('测试未绑定 WorkspaceStore')
    return mockedStoreRef.current
  },
  useWorkspaceSnapshot: () => {
    if (mockedStoreRef.current === null) throw new Error('测试未绑定 WorkspaceStore')
    return mockedStoreRef.current.getSnapshot()
  },
}))

vi.mock('../src/renderer/src/plugins/react.tsx', () => ({
  PluginActions: () => null,
}))

import { sessionUi } from '../src/renderer/src/plugins/builtin/session.tsx'

const settings: DesktopSettings = {
  version: 7,
  revision: 0,
  colorScheme: 'system',
  canvasColorScheme: 'follow-interface',
  fontFamily: 'system',
  fontSize: 13,
  editorFontSize: 13,
  editorLineHeight: 'standard',
  editorLigatures: false,
  islandGap: 10,
  accentColor: '#5b6cff',
  canvasTransparency: 0,
  contentScrimOpacity: 0,
  backgrounds: { canvas: null, sidebar: null, content: null },
}

const ready: HostStatus = {
  kind: 'ready',
  ownership: 'external',
  identity: { reportedVersion: '测试版本' },
}

const modelCatalog = {
  default: { provider: 'opencode-go', model: 'glm-5.3', reasoningEffort: 'max' },
  routableProviders: ['deepseek-official', 'opencode-go'],
  groups: [
    {
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek-V4.1-Flash',
          reasoning: {
            defaultEffort: 'high',
            efforts: [
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max' },
            ],
          },
        },
      ],
    },
    {
      id: 'opencode-go',
      name: 'OpenCode Go',
      models: [
        {
          id: 'glm-5.3',
          name: 'GLM-5.3',
          reasoning: {
            defaultEffort: 'high',
            efforts: [
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max' },
            ],
          },
        },
      ],
    },
  ],
  failures: [],
}

const permissionCatalog = {
  options: [
    { value: 'workspace-write', name: 'workspace-write', description: '工作区写入' },
    { value: 'danger-full-access', name: 'danger-full-access', description: '完全访问' },
  ],
}

function createHarness(call: DesktopBridge['host']['call']) {
  const hostCall = vi.fn<DesktopBridge['host']['call']>(call)
  let sessionFrameListener: ((frame: DesktopSessionFrame) => void) | undefined
  const stored = new Map<string, string>()
  const storage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: key => stored.get(key) ?? null,
    setItem: (key, value) => {
      stored.set(key, value)
    },
  }
  const bridge: DesktopBridge = {
    remote: {
      call: async () => {
        throw new Error('测试未声明扩展 Remote')
      },
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: () => () => undefined,
    version: 11,
    host: {
      status: async () => ready,
      call: hostCall,
      onStatusChanged: () => () => undefined,
      onSessionFrame: listener => {
        sessionFrameListener = listener
        return () => {
          if (sessionFrameListener === listener) sessionFrameListener = undefined
        }
      },
      onHostFrame: () => () => undefined,
    },
    settings: {
      read: async () => settings,
      update: async patch => ({ ...settings, ...patch }),
      chooseBackground: async () => null,
      applyBackground: async () => settings,
      cancelBackground: async () => undefined,
      clearBackground: async () => settings,
      onChanged: () => () => undefined,
      onOpenRequested: () => () => undefined,
    },
  }
  return {
    bridge,
    hostCall,
    storage,
    emitSessionFrame: (frame: DesktopSessionFrame) => {
      sessionFrameListener?.(frame)
    },
  }
}

function twoProjectSessions(projections?: Record<string, unknown>) {
  return {
    items: [
      {
        sessionId: 'session-honey',
        cwd: '/projects/my-honey',
        updatedAt: 200,
        running: true,
        blank: false,
        ...(projections === undefined ? {} : { projections }),
      },
      {
        sessionId: 'session-dsh',
        cwd: '/projects/my-dsh',
        updatedAt: 100,
        running: false,
        blank: false,
      },
    ],
  }
}

afterEach(() => {
  cleanup()
  mockedStoreRef.current = null
})

describe('WorkspaceStore 控制投影水位隔离', () => {
  it('插件投影抬高 asOfSeq 后，切项目再切回不会用旧列表摘要反冲模型与权限', async () => {
    const initialProjections = {
      asOfSeq: 11,
      values: {
        modelSelection: {
          lastUsed: null,
          next: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' },
        },
        permissions: { currentValue: 'workspace-write' },
      },
    }
    const harness = createHarness(async operation => {
      if (operation === 'listSessions') return twoProjectSessions(initialProjections)
      if (operation === 'loadSessionPage') return { events: [], hasMore: false }
      if (operation === 'getSessionModels') return modelCatalog
      if (operation === 'listPermissionPresets') return permissionCatalog
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()
    await store.loadSessionModels()
    await store.loadPermissionCatalog()

    expect(store.getSnapshot().sessionModels?.current).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'max',
    })
    expect(store.getSnapshot().sessionPermission?.currentValue).toBe('workspace-write')

    // 实时帧切换为 glm-5.3 与完全权限，随后插件投影持续推进到 seq=147。
    harness.emitSessionFrame({
      type: 'session/model-selection',
      sessionId: 'session-honey',
      seq: 12,
      value: { next: { provider: 'opencode-go', model: 'glm-5.3', reasoningEffort: 'max' } },
    })
    harness.emitSessionFrame({
      type: 'session/permissions',
      sessionId: 'session-honey',
      seq: 66,
      value: { currentValue: 'danger-full-access' },
    })
    harness.emitSessionFrame({
      type: 'session/title',
      sessionId: 'session-honey',
      seq: 28,
      title: '启动软件查看运行效果',
    })
    harness.emitSessionFrame({
      type: 'session/plugin-projections',
      sessionId: 'session-honey',
      change: {
        kind: 'patch',
        asOfSeq: 147,
        values: {
          tokenUsage: {
            totals: {
              uncachedInputTokens: 31934,
              outputTokens: 23341,
              cacheReadTokens: 307776,
              cacheWriteTokens: 0,
            },
          },
        },
        omitted: 0,
      },
    })

    const updatedValues = store.selectedSession()?.projections?.values
    expect(updatedValues?.title).toBe('启动软件查看运行效果')
    expect(updatedValues?.modelSelection).toBeUndefined()
    expect(updatedValues?.permissions).toBeUndefined()

    // 切换到另一个项目再切回原项目，并模拟 session/follow 发回 seq=147 的权威快照。
    store.selectProject(projectIdForCwd('/projects/my-dsh'))
    expect(store.getSnapshot().selectedSessionId).toBe('session-dsh')

    store.selectProject(projectIdForCwd('/projects/my-honey'))
    expect(store.getSnapshot().selectedSessionId).toBe('session-honey')
    expect(store.getSnapshot().sessionPermission?.currentValue).toBe('danger-full-access')
    await store.loadSessionModels()
    expect(store.getSnapshot().sessionModels?.current).toEqual({
      provider: 'opencode-go',
      model: 'glm-5.3',
      reasoningEffort: 'max',
    })

    harness.emitSessionFrame({
      type: 'session/permissions',
      sessionId: 'session-honey',
      seq: 147,
      value: { currentValue: 'danger-full-access' },
    })
    harness.emitSessionFrame({
      type: 'session/model-selection',
      sessionId: 'session-honey',
      seq: 147,
      value: { next: { provider: 'opencode-go', model: 'glm-5.3', reasoningEffort: 'max' } },
    })
    expect(store.getSnapshot().sessionModels?.current).toEqual({
      provider: 'opencode-go',
      model: 'glm-5.3',
      reasoningEffort: 'max',
    })
    expect(store.getSnapshot().sessionPermission?.currentValue).toBe('danger-full-access')
    store.dispose()
  })

  it('相同序号的权威实时帧可覆盖列表缓存，且重连清理后不残留旧控制投影', async () => {
    const initialProjections = {
      asOfSeq: 11,
      values: {
        title: '启动软件查看运行效果',
        modelSelection: {
          lastUsed: null,
          next: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' },
        },
        permissions: { currentValue: 'workspace-write' },
      },
    }
    const harness = createHarness(async operation => {
      if (operation === 'listSessions') return twoProjectSessions(initialProjections)
      if (operation === 'loadSessionPage') return { events: [], hasMore: false }
      if (operation === 'getSessionModels') return modelCatalog
      if (operation === 'listPermissionPresets') return permissionCatalog
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()
    await store.loadSessionModels()
    await store.loadPermissionCatalog()

    // 同一 seq=11 的实时权威帧覆盖 listSessions 的摘要缓存。
    harness.emitSessionFrame({
      type: 'session/model-selection',
      sessionId: 'session-honey',
      seq: 11,
      value: { next: { provider: 'opencode-go', model: 'glm-5.3', reasoningEffort: 'max' } },
    })
    harness.emitSessionFrame({
      type: 'session/permissions',
      sessionId: 'session-honey',
      seq: 11,
      value: { currentValue: 'danger-full-access' },
    })
    expect(store.getSnapshot().sessionModels?.current).toEqual({
      provider: 'opencode-go',
      model: 'glm-5.3',
      reasoningEffort: 'max',
    })
    expect(store.getSnapshot().sessionPermission?.currentValue).toBe('danger-full-access')

    // 后续重复的同序号帧或更低序号帧不得覆盖已经确立的实时值。
    harness.emitSessionFrame({
      type: 'session/model-selection',
      sessionId: 'session-honey',
      seq: 11,
      value: {
        next: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
      },
    })
    harness.emitSessionFrame({
      type: 'session/permissions',
      sessionId: 'session-honey',
      seq: 11,
      value: { currentValue: 'workspace-write' },
    })
    expect(store.getSnapshot().sessionModels?.current.model).toBe('glm-5.3')
    expect(store.getSnapshot().sessionPermission?.currentValue).toBe('danger-full-access')

    // 流重置后清除控制状态，同时 sessions.projections 仅保留标题避免侧栏闪烁。
    harness.emitSessionFrame({ type: 'session/stream-reset' })
    expect(store.getSnapshot().sessionModels).toBeNull()
    expect(store.getSnapshot().sessionPermission).toBeNull()
    const resetValues = store.selectedSession()?.projections?.values
    expect(resetValues?.title).toBe('启动软件查看运行效果')
    expect(resetValues?.modelSelection).toBeUndefined()
    expect(resetValues?.permissions).toBeUndefined()
    store.dispose()
  })

  it('在途的旧 listSessions 晚于本地 selectSessionModel 返回时，不会覆盖新选模型', async () => {
    let listCallCount = 0
    const slowRefresh = Promise.withResolvers<unknown>()
    const harness = createHarness(async (operation, payload) => {
      if (operation === 'listSessions') {
        listCallCount += 1
        if (listCallCount === 1) {
          return twoProjectSessions({
            asOfSeq: 11,
            values: {
              modelSelection: {
                lastUsed: null,
                next: {
                  provider: 'deepseek-official',
                  model: 'deepseek-flash',
                  reasoningEffort: 'max',
                },
              },
            },
          })
        }
        return slowRefresh.promise
      }
      if (operation === 'loadSessionPage') return { events: [], hasMore: false }
      if (operation === 'getSessionModels') return modelCatalog
      if (operation === 'selectSessionModel') {
        return {
          selected: {
            provider: payload.provider,
            model: payload.model,
            reasoningEffort: payload.reasoningEffort,
          },
        }
      }
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()
    await store.loadSessionModels()

    const pendingList = store.refreshSessions()
    await expect(
      store.selectSessionModel({
        provider: 'opencode-go',
        model: 'glm-5.3',
        reasoningEffort: 'max',
      }),
    ).resolves.toBe(true)
    expect(store.getSnapshot().sessionModels?.current.model).toBe('glm-5.3')

    // 早于 selectSessionModel 发出的列表请求带着更高序号的旧摘要晚到，必须被忽略。
    slowRefresh.resolve(
      twoProjectSessions({
        asOfSeq: 20,
        values: {
          modelSelection: {
            lastUsed: null,
            next: {
              provider: 'deepseek-official',
              model: 'deepseek-flash',
              reasoningEffort: 'max',
            },
          },
        },
      }),
    )
    await pendingList
    expect(store.getSnapshot().sessionModels?.current).toEqual({
      provider: 'opencode-go',
      model: 'glm-5.3',
      reasoningEffort: 'max',
    })
    store.dispose()
  })
})

describe('右侧「会话概览」详情标题投影', () => {
  it('标题仅存在于 projections.values.title 时仍正确显示会话名称而非未命名会话', async () => {
    const harness = createHarness(async operation => {
      if (operation === 'listSessions') {
        return twoProjectSessions({
          asOfSeq: 28,
          values: { title: '启动软件查看运行效果' },
        })
      }
      if (operation === 'loadSessionPage') return { events: [], hasMore: false }
      if (operation === 'getSessionModels') return modelCatalog
      throw new Error(`测试未处理 Host 操作：${operation}`)
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()

    const islands: IslandContribution[] = []
    if (
      typeof sessionUi !== 'object' ||
      sessionUi === null ||
      typeof sessionUi.apply !== 'function'
    ) {
      throw new Error('sessionUi 未声明 apply 入口')
    }
    sessionUi.apply(
      {
        mydshSlots: {
          registerIsland: (island: IslandContribution) => {
            islands.push(island)
          },
          registerMode: () => {},
        },
      } as unknown as Context,
      undefined,
    )
    const sessionInfo = islands.find(island => island.id === 'session-info')
    expect(sessionInfo).toBeDefined()
    const SessionInfoComponent = sessionInfo!.component

    mockedStoreRef.current = store
    render(<SessionInfoComponent placement="right" visibility="foreground" />)

    expect(screen.getByText('启动软件查看运行效果')).toBeTruthy()
    expect(screen.queryByText('未命名会话')).toBeNull()
    store.dispose()
  })
})
