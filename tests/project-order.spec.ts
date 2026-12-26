/**
 * 项目选择器排序规则、最近操作活跃信号、桌面设置持久化与受管项目整表排序单测：
 * 验证 `DesktopSettingsStore` 排序模式校验、`ManagedProjectRegistry.setOrder` 原子落盘、
 * 全部 5 种排序规则（含“最近操作排前面、未操作排后面”）以及 `WorkspaceStore` 乐观手动调序与失败回滚。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopSettingsStore } from '../src/main/settings/desktop-settings.ts'
import { ManagedProjectRegistry } from '../src/runtime/workspace/project-registry.ts'
import { deriveWorkspaceSpaces, type ProjectSummary } from '../src/renderer/src/domain/project.ts'
import {
  buildProjectSortSignals,
  moveProjectIdByOffset,
  persistProjectActivityTimestamps,
  persistProjectManualOrder,
  readProjectActivityTimestamps,
  readProjectManualOrder,
  recordProjectActivityTimestamp,
  removeProjectActivityTimestamp,
  reorderProjectIds,
  sortProjects,
} from '../src/renderer/src/domain/project-order.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopBridge, DesktopSettings } from '../src/renderer/src/platform/contracts.ts'

const temporaryDirectories: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(dir)
  return dir
}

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

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('桌面设置 projectSortMode 持久化与校验', () => {
  it('默认使用 recent（最近操作优先），支持切换 5 种规则并拒绝非法值', () => {
    const root = makeTempDir('mydsh-sort-settings-')
    const store = new DesktopSettingsStore(root)
    expect(store.read().projectSortMode).toBe('recent')

    for (const mode of ['active', 'manual', 'name', 'created', 'recent'] as const) {
      expect(store.update({ projectSortMode: mode }).projectSortMode).toBe(mode)
    }

    store.update({ projectSortMode: 'manual' })
    expect(new DesktopSettingsStore(root).read().projectSortMode).toBe('manual')
    expect(() => store.update({ projectSortMode: 'invalid-mode' })).toThrow('项目排序规则必须是')
  })

  it('无损兼容不含 projectSortMode 字段的历史 v7 配置文件', () => {
    const root = makeTempDir('mydsh-sort-v7-')
    writeFileSync(
      join(root, 'desktop-settings.json'),
      JSON.stringify({
        version: 7,
        themeMode: 'classic',
        colorScheme: 'system',
        fontFamily: 'system',
        fontSize: 12,
        editorFontSize: 13,
        editorLineHeight: 'standard',
        editorLigatures: false,
        islandGap: 8,
        accentColor: '#4d6bfe',
        canvasTransparency: 0.32,
        islandChromeTransparency: 0.18,
        islandContentTransparency: 0.1,
        contentScrimOpacity: 0.82,
        backgroundLayers: [],
      }),
    )
    const loaded = new DesktopSettingsStore(root).read()
    expect(loaded.projectSortMode).toBe('recent')
    expect(loaded.warning).toBeUndefined()
  })
})

describe('ManagedProjectRegistry.setOrder 原子整表排序', () => {
  it('按完整 ID 序列持久化项目顺序，忽略无效重复 ID 并将未列出的既有项目保序追加在末尾', async () => {
    const root = makeTempDir('mydsh-registry-order-')
    const dirA = join(root, 'alpha')
    const dirB = join(root, 'beta')
    const dirC = join(root, 'gamma')
    mkdirSync(dirA)
    mkdirSync(dirB)
    mkdirSync(dirC)

    const workspaces: Array<{
      id: string
      path: string
      title: string
      sessionIds: string[]
      createdAt: string
      updatedAt: string
    }> = []
    const createRegistry = () =>
      new ManagedProjectRegistry({
        dataDirectory: root,
        workspaceHost: {
          archivedSessionIds: [],
          list: () => workspaces,
          create: async (path, title) => {
            const now = new Date().toISOString()
            const ws = {
              id: `ws-${workspaces.length + 1}`,
              path,
              title: title ?? path,
              sessionIds: [],
              createdAt: now,
              updatedAt: now,
            }
            workspaces.push(ws)
            return ws
          },
          delete: async () => true,
        },
        sessionHost: {
          listStoredHeaders: async () => [],
          deleteSession: async () => undefined,
          relocateSessionToWorkspace: async () => undefined,
        },
      })

    const registry = createRegistry()
    const a = await registry.create({ name: 'Alpha', paths: [dirA] })
    const b = await registry.create({ name: 'Beta', paths: [dirB] })
    const c = await registry.create({ name: 'Gamma', paths: [dirC] })

    // 创建后默认最新在最前：[C, B, A]
    expect((await registry.list()).map(item => item.name)).toEqual(['Gamma', 'Beta', 'Alpha'])

    // 传入包含重复与未知 ID 且省略 B 的序列，应落盘为 [A, C, B]
    const updated = await registry.setOrder([a.id, 'ghost-id', c.id, a.id])
    expect(updated.map(item => item.name)).toEqual(['Alpha', 'Gamma', 'Beta'])

    // 重新从磁盘加载验证顺序已原子持久化
    const reloaded = await createRegistry().list()
    expect(reloaded.map(item => item.name)).toEqual(['Alpha', 'Gamma', 'Beta'])

    // 确认未漏项：B 保留在末尾
    expect(reloaded.map(item => item.id)).toEqual([a.id, c.id, b.id])
  })
})

describe('项目排序纯函数与活跃信号聚合', () => {
  it('recent 模式将最近有操作的排在前面、未操作的排在后面，并综合原生/ACP/主动操作时间', () => {
    const untouchedNew = sampleProject('p-untouched', 'Untouched', {
      createdAt: 9_000,
      lastActivity: 9_000,
      latestSessionActivity: 0,
    })
    const oldNative = sampleProject('p-native', 'Native', {
      sessionIds: ['s1'],
      sessionCount: 1,
      latestSessionActivity: 2_000,
      lastActivity: 2_000,
    })
    const acpProject = sampleProject('p-acp', 'AcpProj', {
      latestSessionActivity: 0,
    })
    const touchedProject = sampleProject('p-touched', 'Touched', {
      latestSessionActivity: 0,
    })
    const untouchedSecond = sampleProject('p-untouched-2', 'Untouched2', {
      latestSessionActivity: 0,
    })

    const projects = [untouchedNew, oldNative, acpProject, touchedProject, untouchedSecond]
    const signals = buildProjectSortSignals({
      projects,
      sessions: [
        {
          sessionId: 's1',
          title: '历史聊天',
          cwd: '/workspace/p-native',
          running: false,
          blank: false,
          updatedAt: 2_000,
        },
        {
          sessionId: 's-blank',
          title: '新会话',
          cwd: '/workspace/p-untouched',
          running: false,
          blank: true,
          updatedAt: 9_999,
        },
      ],
      acpHistorySessions: [
        {
          projectId: 'p-acp',
          cwd: '/workspace/p-acp',
          updatedAt: 4_000,
        },
      ],
      projectActivityTimestamps: {
        'p-touched': 6_000,
      },
    })

    const ordered = sortProjects({
      projects,
      mode: 'recent',
      signalsByProjectId: signals,
    })
    expect(ordered.map(item => item.id)).toEqual([
      'p-touched',
      'p-acp',
      'p-native',
      'p-untouched',
      'p-untouched-2',
    ])
  })

  it('deriveWorkspaceSpaces 忽略空白会话的 updatedAt，不把仅有空欢迎会话的项目误判为已操作', () => {
    const derived = deriveWorkspaceSpaces({
      sessions: [
        {
          sessionId: 's-blank',
          title: '新会话',
          cwd: '/tmp/proj-empty',
          running: false,
          blank: true,
          updatedAt: 9_000,
        },
        {
          sessionId: 's-real',
          title: '真实会话',
          cwd: '/tmp/proj-used',
          running: false,
          blank: false,
          updatedAt: 3_000,
        },
      ],
      workspaces: [],
      managedProjects: [
        {
          id: 'p-empty',
          name: 'Empty',
          paths: ['/tmp/proj-empty'],
          sessionIds: ['s-blank'],
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-03T00:00:00.000Z',
        },
        {
          id: 'p-used',
          name: 'Used',
          paths: ['/tmp/proj-used'],
          sessionIds: ['s-real'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    const emptyProj = derived.projects.find(item => item.id === 'p-empty')!
    const usedProj = derived.projects.find(item => item.id === 'p-used')!
    expect(emptyProj.latestSessionActivity).toBe(0)
    expect(usedProj.latestSessionActivity).toBe(3_000)
    expect(emptyProj.createdAt).toBe(Date.parse('2026-01-02T00:00:00.000Z'))

    const ordered = sortProjects({ projects: derived.projects, mode: 'recent' })
    expect(ordered.map(item => item.id)).toEqual(['p-used', 'p-empty'])
  })

  it('支持 active / manual / name / created 四种排序规则', () => {
    const p1 = sampleProject('p1', '项目 10', { createdAt: 100 })
    const p2 = sampleProject('p2', '项目 2', { createdAt: 300 })
    const p3 = sampleProject('p3', 'Alpha', { createdAt: 200 })
    const projects = [p1, p2, p3]
    const signals = {
      p1: { operatedAt: 5_000, pendingCount: 0, runningCount: 0, errorCount: 0, unreadCount: 0 },
      p2: { operatedAt: 1_000, pendingCount: 0, runningCount: 1, errorCount: 0, unreadCount: 0 },
      p3: { operatedAt: 500, pendingCount: 1, runningCount: 0, errorCount: 0, unreadCount: 0 },
    }

    expect(
      sortProjects({ projects, mode: 'active', signalsByProjectId: signals }).map(p => p.id),
    ).toEqual(['p3', 'p2', 'p1'])
    expect(
      sortProjects({ projects, mode: 'manual', signalsByProjectId: signals }).map(p => p.id),
    ).toEqual(['p1', 'p2', 'p3'])
    // zh-Hans-CN 自然排序下中文按拼音与数字顺序排列（项目 2 < 项目 10），英文归组其后。
    expect(sortProjects({ projects, mode: 'name' }).map(p => p.id)).toEqual(['p2', 'p1', 'p3'])
    expect(
      sortProjects({
        projects: [
          sampleProject('e1', 'Zeta'),
          sampleProject('e2', 'Alpha'),
          sampleProject('e3', 'Beta'),
        ],
        mode: 'name',
      }).map(p => p.id),
    ).toEqual(['e2', 'e3', 'e1'])
    expect(sortProjects({ projects, mode: 'created' }).map(p => p.id)).toEqual(['p2', 'p3', 'p1'])
  })

  it('reorderProjectIds、moveProjectIdByOffset 与本地存储读写正确处理边界情况', () => {
    expect(
      reorderProjectIds({
        orderedIds: ['a', 'b', 'c'],
        draggedId: 'c',
        targetId: 'a',
        placement: 'before',
      }),
    ).toEqual(['c', 'a', 'b'])
    expect(
      reorderProjectIds({
        orderedIds: ['a', 'b', 'c'],
        draggedId: 'a',
        targetId: 'b',
        placement: 'after',
      }),
    ).toEqual(['b', 'a', 'c'])
    expect(
      reorderProjectIds({
        orderedIds: ['a', 'b', 'c'],
        draggedId: 'a',
        targetId: 'b',
        placement: 'before',
      }),
    ).toBeNull()

    expect(moveProjectIdByOffset(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c'])
    expect(moveProjectIdByOffset(['a', 'b', 'c'], 'a', -1)).toBeNull()
    expect(moveProjectIdByOffset(['a', 'b', 'c'], 'c', 1)).toBeNull()

    const storage = createMemoryStorage()
    const recorded = recordProjectActivityTimestamp({}, 'p1', 1_234)
    expect(recordProjectActivityTimestamp(recorded, 'p1', 1_000)).toBe(recorded)
    expect(recordProjectActivityTimestamp(recorded, 'project:work', 9_999)).toBe(recorded)
    persistProjectActivityTimestamps(storage, recorded)
    expect(readProjectActivityTimestamps(storage)).toEqual({ p1: 1_234 })
    expect(removeProjectActivityTimestamp(recorded, 'p1')).toEqual({})

    persistProjectManualOrder(storage, ['p2', 'p1'])
    expect(readProjectManualOrder(storage)).toEqual(['p2', 'p1'])
  })
})

function createDesktopSettingsFixture(overrides: Partial<DesktopSettings> = {}): DesktopSettings {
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
    ...overrides,
  }
}

describe('WorkspaceStore 项目活跃追踪与手动整表排序', () => {
  it('在非手动模式下拖拽项目会原子保存目标顺序并自动切到 manual；后端失败时回滚顺序', async () => {
    let settings = createDesktopSettingsFixture({ projectSortMode: 'recent' })
    let managed = [
      {
        id: 'p1',
        name: 'Alpha',
        paths: ['/tmp/a'],
        sessionIds: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'p2',
        name: 'Beta',
        paths: ['/tmp/b'],
        sessionIds: [],
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'p3',
        name: 'Gamma',
        paths: ['/tmp/c'],
        sessionIds: [],
        createdAt: '2026-01-03T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
      },
    ]
    let failSetOrder = false
    const hostCall = vi.fn(async (operation: string, payload: Record<string, unknown>) => {
      if (operation === 'listSessions') return { sessions: [] }
      if (operation === 'listWorkspaces') return { items: [], archivedSessionIds: [] }
      if (operation === 'listManagedProjects') return managed
      if (operation === 'setManagedProjectOrder') {
        if (failSetOrder) throw new Error('写入 projects.json 受阻')
        const ids = payload.projectIds as string[]
        managed = ids.map(id => managed.find(item => item.id === id)!).filter(Boolean)
        return managed
      }
      return {}
    })
    const updateSettings = vi.fn(async (patch: Partial<DesktopSettings>) => {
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
        onChanged: () => () => undefined,
        onOpenRequested: () => () => undefined,
      },
      host: {
        status: async () => ({
          kind: 'ready',
          ownership: 'spawned-by-desktop',
          identity: { reportedVersion: '0.1.0' },
        }),
        call: hostCall,
        onStatusChanged: () => () => undefined,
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

    const storage = createMemoryStorage()
    const store = new WorkspaceStore(bridge, storage)
    await store.initialize()

    // 显式切项目会记录操作时间戳
    store.selectProject('p2')
    expect(store.getSnapshot().projectActivityTimestamps.p2).toBeGreaterThan(0)

    // 拖拽重排为 [p3, p1, p2]：自动切换为 manual 并调用 setManagedProjectOrder
    const ok = await store.reorderProjectsByIds(['p3', 'p1', 'p2'])
    expect(ok).toBe(true)
    expect(updateSettings).toHaveBeenCalledWith({ projectSortMode: 'manual' })
    expect(hostCall).toHaveBeenCalledWith('setManagedProjectOrder', {
      projectIds: ['p3', 'p1', 'p2'],
    })
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p3', 'p1', 'p2'])
    expect(store.getSnapshot().settings?.projectSortMode).toBe('manual')

    // 后端失败时恢复原项目顺序并上报错误
    failSetOrder = true
    const failed = await store.reorderProjectsByIds(['p2', 'p3', 'p1'])
    expect(failed).toBe(false)
    expect(store.getSnapshot().projects.map(item => item.id)).toEqual(['p3', 'p1', 'p2'])
    expect(store.getSnapshot().error).toContain('写入 projects.json 受阻')
    store.dispose()
  })
})
