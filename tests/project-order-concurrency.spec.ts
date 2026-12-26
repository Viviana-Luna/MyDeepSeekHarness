/**
 * 项目手动调序并发回滚、断连作废、设置失败重试以及 Legacy/ACP 活跃时间边界单测。
 */
import { describe, expect, it, vi } from 'vitest'
import { deriveProjects, type ProjectSummary } from '../src/renderer/src/domain/project.ts'
import { buildProjectSortSignals, sortProjects } from '../src/renderer/src/domain/project-order.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopBridge, DesktopSettings } from '../src/renderer/src/platform/contracts.ts'

function createMemoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

function sampleProject(
  id: string,
  name: string,
  extra: Partial<ProjectSummary> = {},
): ProjectSummary {
  return {
    id,
    managedProjectId: id,
    source: 'workspace',
    workspaceId: `ws-${id}`,
    name,
    cwd: `/workspace/${id}`,
    displayPath: `/workspace/${id}`,
    sessionIds: [],
    sessionCount: 0,
    lastActivity: 0,
    latestSessionActivity: 0,
    createdAt: 0,
    ...extra,
  }
}

function createSettingsFixture(): DesktopSettings {
  return {
    version: 7,
    revision: 1,
    colorScheme: 'system',
    canvasColorScheme: 'follow-interface',
    canvasPreset: 'contour',
    fontFamily: 'system',
    fontSize: 12,
    editorFontSize: 13,
    editorLineHeight: 'standard',
    editorLigatures: false,
    projectSortMode: 'recent',
    islandGap: 8,
    accentColor: '#4d6bfe',
    canvasTransparency: 0.32,
    contentScrimOpacity: 0.82,
    backgrounds: { canvas: null, sidebar: null, content: null },
  }
}

function createReorderConcurrencyFixture() {
  let settings = createSettingsFixture()
  let managed = ['p1', 'p2', 'p3'].map((id, idx) => ({
    id,
    name: id.toUpperCase(),
    paths: [`/repo/${id}`],
    sessionIds: [] as string[],
    createdAt: `2026-01-0${String(idx + 1)}T00:00:00.000Z`,
    updatedAt: `2026-01-0${String(idx + 1)}T00:00:00.000Z`,
  }))
  const control = {
    failSettings: true,
    deferSettings: false,
    deferListManagedProjects: false,
    pendingSetOrders: [] as Array<{
      projectIds: readonly string[]
      resolve: (value: unknown) => void
      reject: (err: Error) => void
    }>,
    pendingListManaged: [] as Array<() => void>,
    pendingSettings: [] as Array<{
      resolve: (value: DesktopSettings) => void
      reject: (err: Error) => void
    }>,
    hostStatusListeners: new Set<(status: unknown) => void>(),
    settingsChangedListeners: new Set<(next: DesktopSettings) => void>(),
  }
  const hostCall = vi.fn((operation: string, payload: Record<string, unknown>) => {
    if (operation === 'listSessions') return Promise.resolve({ sessions: [] })
    if (operation === 'listWorkspaces')
      return Promise.resolve({ items: [], archivedSessionIds: [] })
    if (operation === 'listManagedProjects') {
      if (control.deferListManagedProjects) {
        const snapshot = [...managed]
        return new Promise(resolve => {
          control.pendingListManaged.push(() => {
            resolve(snapshot)
          })
        })
      }
      return Promise.resolve(managed)
    }
    if (operation === 'setManagedProjectOrder') {
      const projectIds = (payload.projectIds as readonly string[]) ?? []
      return new Promise((resolve, reject) => {
        control.pendingSetOrders.push({
          projectIds,
          resolve: () => {
            managed = projectIds.map(id => managed.find(item => item.id === id)!).filter(Boolean)
            resolve(managed)
          },
          reject,
        })
      })
    }
    if (operation === 'deleteManagedProject') {
      managed = managed.filter(item => item.id !== payload.projectId)
      return Promise.resolve({ affectedSessionIds: [], archivedSessionIds: [] })
    }
    return Promise.resolve({})
  })
  const updateSettings = vi.fn(async (patch: Partial<DesktopSettings>) => {
    if (control.deferSettings) {
      return new Promise<DesktopSettings>((resolve, reject) => {
        control.pendingSettings.push({ resolve, reject })
      })
    }
    if (control.failSettings) throw new Error('设置磁盘忙碌')
    settings = { ...settings, ...patch, revision: settings.revision + 1 }
    return settings
  })
  const bridge = {
    version: 24,
    settings: {
      read: async () => settings,
      update: updateSettings,
      chooseBackground: async () => null,
      applyBackground: async () => settings,
      cancelBackground: async () => undefined,
      clearBackground: async () => settings,
      onChanged: (listener: (next: DesktopSettings) => void) => {
        control.settingsChangedListeners.add(listener)
        return () => control.settingsChangedListeners.delete(listener)
      },
      onOpenRequested: () => () => undefined,
    },
    host: {
      status: async () => ({
        kind: 'ready',
        ownership: 'spawned-by-desktop',
        identity: { reportedVersion: '0.1.0' },
      }),
      call: hostCall,
      onStatusChanged: (listener: (status: unknown) => void) => {
        control.hostStatusListeners.add(listener)
        return () => control.hostStatusListeners.delete(listener)
      },
    },
    remote: {
      call: async () => ({}),
      cancelCall: async () => undefined,
      follow: () => () => undefined,
    },
    setPluginBusyReasons: async () => undefined,
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: () => () => undefined,
  } as unknown as DesktopBridge
  return { bridge, control }
}

describe('WorkspaceStore 项目调序并发与边界保障', () => {
  it('串行排队并发调序：双失败回滚至最初顺序、中间过期调序跳过且回滚不复活已删除项目', async () => {
    const { bridge, control } = createReorderConcurrencyFixture()
    const store = new WorkspaceStore(bridge, createMemoryStorage())
    await store.initialize()

    const req1 = store.reorderProjectsByIds(['p2', 'p1', 'p3'])
    await vi.waitFor(() => {
      expect(control.pendingSetOrders).toHaveLength(1)
    })
    const req2 = store.reorderProjectsByIds(['p2', 'p3', 'p1'])
    control.pendingSetOrders[0]!.reject(new Error('首次失败'))
    await req1
    await vi.waitFor(() => {
      expect(control.pendingSetOrders).toHaveLength(2)
    })
    control.pendingSetOrders[1]!.reject(new Error('二次失败'))
    expect(await req2).toBe(false)
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p1', 'p2', 'p3'])
    expect(store.getSnapshot().settings?.projectSortMode).toBe('recent')

    control.failSettings = false
    control.pendingSetOrders.length = 0
    const req3 = store.reorderProjectsByIds(['p3', 'p1', 'p2'])
    await vi.waitFor(() => {
      expect(control.pendingSetOrders).toHaveLength(1)
    })
    await store.deleteManagedProject('p2', 'delete-sessions')
    control.pendingSetOrders[0]!.reject(new Error('并发删除后失败'))
    expect(await req3).toBe(false)
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p1', 'p3'])
    expect(store.getSnapshot().settings?.projectSortMode).toBe('manual')
    store.dispose()
  })

  it('断连后仅本地调序会作废早先在途 Host 请求，防止旧失败覆盖新顺序', async () => {
    const { bridge, control } = createReorderConcurrencyFixture()
    control.failSettings = false
    const store = new WorkspaceStore(bridge, createMemoryStorage())
    await store.initialize()

    const staleHostReq = store.reorderProjectsByIds(['p2', 'p1', 'p3'])
    await vi.waitFor(() => {
      expect(control.pendingSetOrders).toHaveLength(1)
    })
    for (const listener of control.hostStatusListeners) {
      listener({ kind: 'stopped' })
    }
    const localOk = await store.reorderProjectsByIds(['p3', 'p2', 'p1'])
    expect(localOk).toBe(true)
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p3', 'p2', 'p1'])

    control.pendingSetOrders[0]!.reject(new Error('旧 Host 请求断连失败'))
    expect(await staleHostReq).toBe(false)
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p3', 'p2', 'p1'])
    store.dispose()
  })

  it('不完整手动顺序回滚保留原位、外部确认 manual 防误回滚、三次快拖跳过过期 RPC 且旧刷新不倒推新顺序', async () => {
    const { bridge, control } = createReorderConcurrencyFixture()
    control.deferSettings = true
    const storage = createMemoryStorage()
    storage.setItem('mydsh:project-manual-order', JSON.stringify(['p1']))
    const store = new WorkspaceStore(bridge, storage)
    await store.initialize()

    // 1. 仅含 ['p1'] 的旧手动顺序在 ['p3','p2','p1'] 失败后应完整回滚为 ['p1','p2','p3']
    const partialReq = store.reorderProjectsByIds(['p3', 'p2', 'p1'])
    await vi.waitFor(() => {
      expect(control.pendingSetOrders).toHaveLength(1)
    })
    for (const listener of control.settingsChangedListeners) {
      listener({ ...createSettingsFixture(), projectSortMode: 'manual', revision: 2 })
    }
    control.pendingSettings[0]!.reject(new Error('旧设置写入晚到失败'))
    control.pendingSetOrders[0]!.reject(new Error('写入失败'))
    expect(await partialReq).toBe(false)
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p1', 'p2', 'p3'])
    expect(store.getSnapshot().settings?.projectSortMode).toBe('manual')

    // 2. 连续三次快速调序：r1 落盘后跳过过期 r2，直接串行提交 r3，期间早先发起的旧 refreshSessions 不倒推新顺序
    control.deferSettings = false
    control.failSettings = false
    control.pendingSetOrders.length = 0
    control.deferListManagedProjects = true
    const staleRefresh = store.refreshSessions()
    await vi.waitFor(() => {
      expect(control.pendingListManaged).toHaveLength(1)
    })

    const r1 = store.reorderProjectsByIds(['p2', 'p1', 'p3'])
    await vi.waitFor(() => {
      expect(control.pendingSetOrders).toHaveLength(1)
    })
    const r2 = store.reorderProjectsByIds(['p2', 'p3', 'p1'])
    const r3 = store.reorderProjectsByIds(['p3', 'p1', 'p2'])
    // 旧刷新带着 ['p1','p2','p3'] 晚到，不得把正在进行的 r3 顺序弹回旧顺序
    control.pendingListManaged.shift()!()
    await staleRefresh
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p3', 'p1', 'p2'])

    control.deferListManagedProjects = false
    control.pendingSetOrders[0]!.resolve(undefined)
    await r1
    await r2
    await vi.waitFor(() => {
      expect(control.pendingSetOrders).toHaveLength(2)
    })
    expect(control.pendingSetOrders[1]!.projectIds).toEqual(['p3', 'p1', 'p2'])
    control.pendingSetOrders[1]!.resolve(undefined)
    expect(await r3).toBe(true)
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p3', 'p1', 'p2'])
    expect(store.getSnapshot().projectManualOrder).toEqual(['p3', 'p1', 'p2'])
    store.dispose()
  })

  it('Legacy 注册项目排除空白会话活动时间，ACP 历史缺失 projectId 时按 cwd 匹配项目活跃时间', () => {
    const legacyProjects = deriveProjects(
      [
        { sessionId: 's-real', cwd: '/repo/a', updatedAt: 100, running: false, blank: false },
        { sessionId: 's-blank', cwd: '/repo/a', updatedAt: 500, running: false, blank: true },
      ],
      [
        {
          id: 'proj-a',
          name: 'A',
          cwd: '/repo/a',
          displayPath: '/repo/a',
          sessionCount: 2,
          lastActivity: 500,
        },
      ],
    )
    expect(legacyProjects[0]?.latestSessionActivity).toBe(100)

    const projA = sampleProject('proj-a', 'A', { cwd: '/repo/a' })
    const projB = sampleProject('proj-b', 'B', { cwd: '/repo/b' })
    const signals = buildProjectSortSignals({
      projects: [projA, projB],
      acpHistorySessions: [{ projectId: 'unassigned', cwd: '/repo/a', updatedAt: 900 }],
      projectActivityTimestamps: { 'proj-b': 300 },
    })
    expect(signals['proj-a']?.operatedAt).toBe(900)
    expect(
      sortProjects({ projects: [projB, projA], mode: 'recent', signalsByProjectId: signals }).map(
        item => item.id,
      ),
    ).toEqual(['proj-a', 'proj-b'])
  })
})
