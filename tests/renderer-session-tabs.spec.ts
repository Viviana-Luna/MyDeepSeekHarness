/**
 * 原生会话顶部标签持久化与刷新恢复测试：验证纯函数边界、运行态自动捞回、惰性加载性能、
 * 流式输出零多余存储写入、清理与异常降级路径。
 */
import { describe, expect, it, vi } from 'vitest'

import {
  MAX_PERSISTED_OPENED_SESSION_IDS,
  SESSION_TABS_STORAGE_KEY,
  persistSessionTabsRaw,
  readPersistedSessionTabs,
  resolveRestoredSessionTabs,
  serializePersistedSessionTabs,
  type SessionTabsStorage,
} from '../src/renderer/src/domain/session-tabs.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../src/renderer/src/platform/contracts.ts'
import type { DesktopSessionFrame } from '../src/shared/session-live.ts'

const baseSettings: DesktopSettings = {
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

const readyStatus: HostStatus = {
  kind: 'ready',
  ownership: 'external',
  identity: { reportedVersion: '测试版本' },
}

function makeSession(sessionId: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    updatedAt: 1_000,
    running: false,
    blank: false,
    cwd: '/work/project-a',
    title: `标题-${sessionId}`,
    ...patch,
  }
}

function createMemoryStorage(initial: Readonly<Record<string, string>> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  const getItem = vi.fn((key: string) => map.get(key) ?? null)
  const setItem = vi.fn((key: string, value: string) => {
    map.set(key, value)
  })
  return {
    map,
    storage: { getItem, setItem } satisfies SessionTabsStorage,
    getItem,
    setItem,
  }
}

function createStoreHarness(options: {
  readonly call: DesktopBridge['host']['call']
  readonly initialStorage?: Readonly<Record<string, string>>
  readonly throwingStorage?: boolean
}) {
  const hostCall = vi.fn<DesktopBridge['host']['call']>(options.call)
  const memory = createMemoryStorage(options.initialStorage)
  let sessionFrameListener: ((frame: DesktopSessionFrame) => void) | undefined
  const storage: SessionTabsStorage = options.throwingStorage
    ? {
        getItem: () => {
          throw new Error('storage read failed')
        },
        setItem: () => {
          throw new Error('storage write failed')
        },
      }
    : memory.storage

  const bridge: DesktopBridge = {
    version: 19,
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
    host: {
      status: async () => readyStatus,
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
      read: async () => baseSettings,
      update: async patch => ({ ...baseSettings, ...patch }),
      chooseBackground: async () => null,
      applyBackground: async () => baseSettings,
      cancelBackground: async () => undefined,
      clearBackground: async () => baseSettings,
      onChanged: () => () => undefined,
      onOpenRequested: () => () => undefined,
    },
  }

  return {
    bridge,
    hostCall,
    storage,
    stored: memory.map,
    setItemSpy: memory.setItem,
    emitSessionFrame(frame: DesktopSessionFrame) {
      sessionFrameListener?.(frame)
    },
  }
}

function createWorkspaceHostHandler(options: {
  readonly sessions: () => SessionSummary[]
  readonly workspaceSessionIds: () => string[]
  readonly archivedSessionIds?: () => string[]
}) {
  return async (operation: string, payload?: Record<string, unknown>) => {
    if (operation === 'listSessions') return { items: options.sessions() }
    if (operation === 'listWorkspaces') {
      return {
        items: [
          {
            workspaceId: 'ws-main',
            path: '/work/project-a',
            title: 'MyDeepSeekHarness',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-25T00:00:00.000Z',
            sessionIds: options.workspaceSessionIds(),
          },
        ],
        archivedSessionIds: options.archivedSessionIds?.() ?? [],
      }
    }
    if (operation === 'loadSessionPage') {
      return {
        events: [
          {
            type: 'user/message',
            seq: 1,
            time: 100,
            data: { content: [{ type: 'text', text: String(payload?.sessionId ?? '') }] },
          },
        ],
        hasMore: false,
      }
    }
    if (operation === 'listSessionCommands') return { commands: [], skills: [] }
    if (operation === 'listPermissionPresets') return { items: [] }
    if (operation === 'listModels') return { providers: [], current: null }
    return {}
  }
}

describe('session-tabs 纯函数持久化与恢复规则', () => {
  it('安全解析缺失、损坏或非法存储内容，并对有效数据去重截断', () => {
    const empty = createMemoryStorage()
    expect(readPersistedSessionTabs(empty.storage)).toBeNull()

    const corrupt = createMemoryStorage({ [SESSION_TABS_STORAGE_KEY]: '{not-json' })
    expect(readPersistedSessionTabs(corrupt.storage)).toBeNull()

    const invalidSelected = createMemoryStorage({
      [SESSION_TABS_STORAGE_KEY]: JSON.stringify({
        openedSessionIds: ['s1'],
        selectedSessionId: 123,
      }),
    })
    expect(readPersistedSessionTabs(invalidSelected.storage)).toBeNull()

    const oversizedIds = Array.from(
      { length: MAX_PERSISTED_OPENED_SESSION_IDS + 10 },
      (_, index) => `session-${String(index)}`,
    )
    const valid = createMemoryStorage({
      [SESSION_TABS_STORAGE_KEY]: JSON.stringify({
        openedSessionIds: ['session-0', ...oversizedIds],
        selectedSessionId: 'session-1',
      }),
    })
    const parsed = readPersistedSessionTabs(valid.storage)
    expect(parsed?.state.openedSessionIds).toHaveLength(MAX_PERSISTED_OPENED_SESSION_IDS)
    expect(parsed?.state.openedSessionIds[0]).toBe('session-0')
    expect(parsed?.state.selectedSessionId).toBe('session-1')
  })

  it('序列化时过滤未命名空白新会话、保留运行中与选中会话并遵守上限', () => {
    const sessions: SessionSummary[] = [
      makeSession('blank-idle', { blank: true, title: '新会话', running: false }),
      makeSession('blank-running', { blank: true, title: '新会话', running: true }),
      ...Array.from({ length: MAX_PERSISTED_OPENED_SESSION_IDS + 5 }, (_, index) =>
        makeSession(`s-${String(index)}`, {
          running: index === MAX_PERSISTED_OPENED_SESSION_IDS + 3,
        }),
      ),
    ]
    const openedIds = sessions.map(item => item.sessionId)
    const selectedId = `s-${String(MAX_PERSISTED_OPENED_SESSION_IDS + 4)}`
    const runningTailId = `s-${String(MAX_PERSISTED_OPENED_SESSION_IDS + 3)}`

    const serialized = serializePersistedSessionTabs({
      openedSessionIds: openedIds,
      selectedSessionId: selectedId,
      sessions,
    })
    const parsed = JSON.parse(serialized) as {
      openedSessionIds: string[]
      selectedSessionId: string | null
    }
    expect(parsed.openedSessionIds).not.toContain('blank-idle')
    expect(parsed.openedSessionIds).toContain('blank-running')
    expect(parsed.openedSessionIds).toContain(selectedId)
    expect(parsed.openedSessionIds).toContain(runningTailId)
    expect(parsed.openedSessionIds).toHaveLength(MAX_PERSISTED_OPENED_SESSION_IDS)
    expect(parsed.selectedSessionId).toBe(selectedId)
  })

  it('写前比对去重在内容未变时跳过 storage.setItem', () => {
    const memory = createMemoryStorage()
    const payload = JSON.stringify({ openedSessionIds: ['s1'], selectedSessionId: 's1' })
    const first = persistSessionTabsRaw(memory.storage, payload, null)
    const second = persistSessionTabsRaw(memory.storage, payload, first)
    expect(second).toBe(payload)
    expect(memory.setItem).toHaveBeenCalledTimes(1)
  })

  it('首轮恢复自动合并持久化标签、运行中会话并裁剪失效项', () => {
    const s1 = makeSession('s1')
    const s2 = makeSession('s2', { running: true })
    const s3 = makeSession('s3')
    const result = resolveRestoredSessionTabs({
      persisted: {
        openedSessionIds: ['deleted-id', 's3', 's1'],
        selectedSessionId: 'deleted-id',
      },
      sessions: [s1, s2, s3],
      focusedSessions: [s1, s2, s3],
      orphanSessions: [],
      selectedProjectId: 'proj-1',
      currentSelectedSessionId: null,
      currentOpenedSessionIds: [],
      newSessionProjectId: null,
      sessionTabsInitialized: false,
    })
    expect(result.openedSessionIds).toEqual(['s3', 's1', 's2'])
    expect(result.selectedSessionId).toBe('s1')
    expect(result.newSessionProjectId).toBeNull()
  })
})

describe('WorkspaceStore 原生会话标签刷新恢复与性能约束', () => {
  it('首条为空白新会话且第二条正在后台运行时，即便首次无持久化缓存也自动将运行中会话恢复进顶栏', async () => {
    const blankSession = makeSession('session-blank', {
      blank: true,
      title: '新会话',
      running: false,
      updatedAt: 2_000,
    })
    const runningSession = makeSession('session-07c30834', {
      blank: false,
      title: '点击后变黑的显示问题',
      running: true,
      updatedAt: 1_500,
    })
    const idleSession = makeSession('session-idle', {
      blank: false,
      title: '旧会话',
      running: false,
      updatedAt: 1_000,
    })
    const harness = createStoreHarness({
      call: createWorkspaceHostHandler({
        sessions: () => [blankSession, runningSession, idleSession],
        workspaceSessionIds: () => ['session-blank', 'session-07c30834', 'session-idle'],
      }),
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()

    expect(store.getSnapshot().openedSessionIds).toContain('session-07c30834')
    expect(store.getSnapshot().openedSessionIds).not.toContain('session-idle')
    // 仅拉取当前选中会话的历史页，未激活的恢复标签保持惰性。
    const pageCalls = harness.hostCall.mock.calls.filter(([op]) => op === 'loadSessionPage')
    expect(pageCalls).toHaveLength(1)
    store.dispose()
  })

  it('刷新后按原顺序恢复多个已开原生标签与选中会话，且只对当前选中会话发起一次历史加载', async () => {
    const sessions = [
      makeSession('s-1', { title: '会话一', updatedAt: 3_000 }),
      makeSession('s-2', { title: '会话二', updatedAt: 2_000, running: true }),
      makeSession('s-3', { title: '会话三', updatedAt: 1_000 }),
    ]
    const call = createWorkspaceHostHandler({
      sessions: () => sessions,
      workspaceSessionIds: () => ['s-1', 's-2', 's-3'],
    })

    const firstHarness = createStoreHarness({ call })
    const firstStore = new WorkspaceStore(firstHarness.bridge, firstHarness.storage)
    await firstStore.initialize()
    firstStore.selectSession('s-2')
    firstStore.selectSession('s-3')
    firstStore.moveSessionTab('s-3', 0)
    firstStore.selectSessionTab('s-2')
    expect(firstStore.getSnapshot().openedSessionIds).toEqual(['s-3', 's-1', 's-2'])
    expect(firstStore.getSnapshot().selectedSessionId).toBe('s-2')
    firstStore.dispose()

    const initialStorage = Object.fromEntries(firstHarness.stored.entries())
    const secondHarness = createStoreHarness({ call, initialStorage })
    const secondStore = new WorkspaceStore(secondHarness.bridge, secondHarness.storage)
    await secondStore.initialize()

    expect(secondStore.getSnapshot().openedSessionIds).toEqual(['s-3', 's-1', 's-2'])
    expect(secondStore.getSnapshot().selectedSessionId).toBe('s-2')
    const pageCalls = secondHarness.hostCall.mock.calls.filter(([op]) => op === 'loadSessionPage')
    expect(pageCalls).toHaveLength(1)
    expect(pageCalls[0]?.[1]).toEqual(expect.objectContaining({ sessionId: 's-2' }))
    // 持久化数据已规范且无变化时，首轮恢复不再触发多余的标签持久化写入。
    const tabWrites = secondHarness.setItemSpy.mock.calls.filter(
      ([key]) => key === SESSION_TABS_STORAGE_KEY,
    )
    expect(tabWrites).toHaveLength(0)
    secondStore.dispose()
  })

  it('流式分片高频到达时不触发任何标签持久化写入，且当前窗口手动关闭运行中标签后刷新列表不复活', async () => {
    const sessions = [
      makeSession('s-run', { title: '运行中会话', running: true, updatedAt: 2_000 }),
      makeSession('s-other', { title: '另一个会话', running: false, updatedAt: 1_000 }),
    ]
    const harness = createStoreHarness({
      call: createWorkspaceHostHandler({
        sessions: () => sessions,
        workspaceSessionIds: () => ['s-run', 's-other'],
      }),
    })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()
    harness.setItemSpy.mockClear()

    for (let index = 0; index < 30; index += 1) {
      harness.emitSessionFrame({
        type: 'session/event',
        sessionId: 's-run',
        event: {
          type: 'assistant/chunk',
          seq: 10 + index,
          time: 2_000 + index * 20,
          data: { turn: 1, step: 1, content: [{ type: 'text', text: 'chunk' }] },
        },
      })
    }
    const streamingTabWrites = harness.setItemSpy.mock.calls.filter(
      ([key]) => key === SESSION_TABS_STORAGE_KEY,
    )
    expect(streamingTabWrites).toHaveLength(0)

    // 当前窗口内主动关闭该运行中会话标签，后续 refreshSessions 不应把它强行塞回顶栏。
    store.closeSessionTab('s-run')
    expect(store.getSnapshot().openedSessionIds).toEqual([])
    await store.refreshSessions()
    expect(store.getSnapshot().openedSessionIds).toEqual([])
    store.dispose()
  })

  it('关闭全部空闲标签后刷新停留在欢迎草稿态，归档或失效的持久化标签自动清理，且存储异常安全降级', async () => {
    const sessions = [
      makeSession('s-a', { title: '会话甲', updatedAt: 2_000 }),
      makeSession('s-b', { title: '会话乙', updatedAt: 1_000 }),
    ]
    let archived: string[] = []
    const call = createWorkspaceHostHandler({
      sessions: () => sessions,
      workspaceSessionIds: () => ['s-a', 's-b'],
      archivedSessionIds: () => archived,
    })

    // 1. 关闭全部标签后刷新应保持空欢迎态，不擅自复活已关会话。
    const closeHarness = createStoreHarness({ call })
    const closeStore = new WorkspaceStore(closeHarness.bridge, closeHarness.storage)
    await closeStore.initialize()
    closeStore.closeSessionTab('s-a')
    expect(closeStore.getSnapshot().selectedSessionId).toBeNull()
    expect(closeStore.getSnapshot().openedSessionIds).toEqual([])
    closeStore.dispose()

    const reloadEmptyHarness = createStoreHarness({
      call,
      initialStorage: Object.fromEntries(closeHarness.stored.entries()),
    })
    const reloadEmptyStore = new WorkspaceStore(
      reloadEmptyHarness.bridge,
      reloadEmptyHarness.storage,
    )
    await reloadEmptyStore.initialize()
    expect(reloadEmptyStore.getSnapshot().selectedSessionId).toBeNull()
    expect(reloadEmptyStore.getSnapshot().openedSessionIds).toEqual([])
    expect(reloadEmptyStore.getSnapshot().newSessionProjectId).not.toBeNull()
    reloadEmptyStore.dispose()

    // 2. 已归档的持久化标签在刷新时被裁剪并同步写回精简状态。
    archived = ['s-a']
    const prunedHarness = createStoreHarness({
      call,
      initialStorage: {
        [SESSION_TABS_STORAGE_KEY]: JSON.stringify({
          openedSessionIds: ['s-a', 's-b'],
          selectedSessionId: 's-a',
        }),
      },
    })
    const prunedStore = new WorkspaceStore(prunedHarness.bridge, prunedHarness.storage)
    await prunedStore.initialize()
    expect(prunedStore.getSnapshot().openedSessionIds).toEqual(['s-b'])
    expect(prunedStore.getSnapshot().selectedSessionId).toBe('s-b')
    expect(JSON.parse(prunedHarness.stored.get(SESSION_TABS_STORAGE_KEY) ?? '{}')).toEqual({
      openedSessionIds: ['s-b'],
      selectedSessionId: 's-b',
    })
    prunedStore.dispose()

    // 3. 存储不可读写时优雅降级，不阻塞初始化与切标签。
    archived = []
    const throwingHarness = createStoreHarness({ call, throwingStorage: true })
    const throwingStore = new WorkspaceStore(throwingHarness.bridge, throwingHarness.storage)
    await expect(throwingStore.initialize()).resolves.toBeUndefined()
    expect(throwingStore.getSnapshot().openedSessionIds).toEqual(['s-a'])
    throwingStore.selectSession('s-b')
    expect(throwingStore.getSnapshot().openedSessionIds).toEqual(['s-a', 's-b'])
    throwingStore.dispose()
  })
})
