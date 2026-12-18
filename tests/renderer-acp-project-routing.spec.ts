// @vitest-environment jsdom

/** 验证 ACP 模式下切换顶部项目筛选时留在 ACP 视图，不会跳回原生对话或误触发原生会话恢复。 */
import { describe, expect, it, vi } from 'vitest'
import { WORK_PROJECT_ID, projectIdForCwd } from '../src/renderer/src/domain/project.ts'
import { resolveWorkspaceProject } from '../src/renderer/src/features/project-workspace/workspace-project.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'

function createAcpStoreFixture() {
  const hostCalls: string[] = []
  const bridge = {
    host: {
      status: vi.fn(async () => ({ kind: 'ready' as const })),
      onStatusChanged: vi.fn(() => () => undefined),
      call: vi.fn(async (operation: string) => {
        hostCalls.push(operation)
        if (operation === 'listWorkspaces') {
          return {
            items: [
              {
                workspaceId: 'ws-dsh',
                path: '/work/MyDSH',
                title: 'MyDSH',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
                sessionIds: [],
              },
              {
                workspaceId: 'ws-rainy',
                path: '/work/RainyView',
                title: 'RainyView',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
                sessionIds: ['native-rainy-broken'],
              },
            ],
            archivedSessionIds: [],
          }
        }
        if (operation === 'listSessions') {
          return {
            items: [
              {
                sessionId: 'native-rainy-broken',
                updatedAt: 200,
                running: false,
                blank: false,
                cwd: '/work/RainyView',
              },
            ],
          }
        }
        if (operation === 'loadSessionPage') {
          return { events: [], hasMore: false, nextBeforeSeq: null }
        }
        return {}
      }),
    },
    settings: {
      read: vi.fn(async () => ({ theme: 'dark', reducedMotion: false, transparency: true })),
      onChanged: vi.fn(() => () => undefined),
      onOpenRequested: vi.fn(() => () => undefined),
    },
  } as unknown as DesktopBridge
  const stored = new Map<string, string>()
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      stored.set(key, value)
    },
    removeItem: (key: string) => {
      stored.delete(key)
    },
  } as Storage
  return { store: new WorkspaceStore(bridge, storage), hostCalls }
}

describe('ACP 模式顶部项目切换隔离', () => {
  it('在 ACP 视图下切换顶部项目只更新筛选项目并留在 ACP 模式，不触发原生会话加载', async () => {
    const { store, hostCalls } = createAcpStoreFixture()
    try {
      await store.initialize()
      store.setView('acp', { syncNavigation: true })
      const callsBefore = hostCalls.length

      const rainyProjectId = projectIdForCwd('/work/RainyView')
      store.selectProject(rainyProjectId)

      const snap = store.getSnapshot()
      expect(snap.selectedProjectId).toBe(rainyProjectId)
      expect(snap.activeView).toBe('acp')
      expect(snap.navigationView).toBe('acp')
      expect(hostCalls.slice(callsBefore)).toEqual([])
    } finally {
      store.dispose()
    }
  })

  it('单工作区模式下处于 ACP 视图且选中其他项目时，selectedProject 与 resolveWorkspaceProject 保持选中项目并在切回对话时恢复当前项目', async () => {
    const { store } = createAcpStoreFixture()
    try {
      await store.initialize()
      const dshProjectId = projectIdForCwd('/work/MyDSH')
      const rainyProjectId = projectIdForCwd('/work/RainyView')

      store.selectProject(rainyProjectId)
      expect(store.selectedProject()?.id).toBe(rainyProjectId)

      // 切到 ACP 视图并将工作区切换为 MyDSH 后，主状态与文件工作区项目归属同步切至 MyDSH。
      store.setView('acp')
      store.selectProject(dshProjectId)
      store.setActiveAcpProjectId(dshProjectId)
      expect(store.selectedProject()?.id).toBe(dshProjectId)
      expect(resolveWorkspaceProject(store.getSnapshot())?.id).toBe(dshProjectId)

      // 切回原生对话视图时保留已选工作区 MyDSH。
      store.setView('conversation')
      expect(store.selectedProject()?.id).toBe(dshProjectId)
      expect(resolveWorkspaceProject(store.getSnapshot())?.id).toBe(dshProjectId)

      // 处于 ACP 视图时进入 Work 空间也保留在 ACP 视图，并同步切换到 project:work。
      store.setView('acp')
      store.enterWorkMode()
      expect(store.getSnapshot().activeView).toBe('acp')
      expect(store.getSnapshot().selectedProjectId).toBe(WORK_PROJECT_ID)
    } finally {
      store.dispose()
    }
  })
})
