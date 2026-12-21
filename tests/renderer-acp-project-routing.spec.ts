// @vitest-environment jsdom

/** 验证 ACP 模式下切换顶部项目筛选时留在 ACP 视图，不会跳回原生对话或误触发原生会话恢复。 */
import { describe, expect, it, vi } from 'vitest'
import {
  WORK_PROJECT_ID,
  projectIdForCwd,
  type ProjectSummary,
} from '../src/renderer/src/domain/project.ts'
import type { AcpLiveSessionState } from '../src/renderer/src/features/acp/acp-types.ts'
import { resolveAcpSessionForProjectScope } from '../src/renderer/src/features/acp/useAcpProjectScope.ts'
import { resolveWorkspaceProject } from '../src/renderer/src/features/project-workspace/workspace-project.ts'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'

function createLiveAcpEntry(id: string, projectId: string, cwd: string): AcpLiveSessionState {
  return {
    summary: {
      id,
      profileId: 'builtin-antigravity',
      profileName: 'Antigravity',
      projectId,
      workspaceId: null,
      cwd,
      title: id,
      status: 'idle',
      remoteSessionId: `remote-${id}`,
      enabledDomains: [],
      availableModels: [],
      availableModes: [],
      availableThoughtLevels: [],
      currentModelId: null,
      currentModeId: null,
      currentThoughtLevelId: null,
      error: null,
      updatedAt: 100,
    },
    timeline: [],
    pendingPermissions: [],
    pendingInteractions: [],
    queuedPrompts: [],
    unread: false,
  }
}

function createProjectSpace(id: string, cwd: string, name: string): ProjectSummary {
  return {
    source: 'workspace',
    id,
    name,
    cwd,
    displayPath: cwd,
    workspaceId: `ws-${id}`,
    sessionIds: [],
    sessionCount: 0,
    lastActivity: 0,
    ...(id === WORK_PROJECT_ID ? { isWork: true } : {}),
  }
}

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
        if (operation === 'mydshWork.info') {
          return { path: '/work/.mydsh-work' }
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
              {
                sessionId: 'native-work-1',
                updatedAt: 180,
                running: false,
                blank: false,
                cwd: '/work/.mydsh-work',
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

  it('从 ACP 或 Work 会话切到 Git / 文件 / 插件再点回对话时，恢复切走前的会话与空间，不退回新会话', async () => {
    const { store } = createAcpStoreFixture()
    try {
      await store.initialize()
      const rainyProjectId = projectIdForCwd('/work/RainyView')

      // 1. Code 项目的 ACP 会话 -> Git / 文件 / 插件 -> 点回对话，应恢复 ACP 视图且保持左侧导航高亮对话。
      store.selectProject(rainyProjectId)
      store.setView('acp')
      store.setView('changes', { syncNavigation: true })
      expect(store.getSnapshot().activeView).toBe('changes')
      store.setView('conversation', { syncNavigation: true })
      expect(store.getSnapshot().activeView).toBe('acp')
      expect(store.getSnapshot().navigationView).toBe('conversation')
      expect(store.getSnapshot().selectedProjectId).toBe(rainyProjectId)

      store.setView('plugins', { syncNavigation: true })
      store.setView('conversation', { syncNavigation: true })
      expect(store.getSnapshot().activeView).toBe('acp')

      // 2. Work 空间的原生会话 -> 切 Git（临时切到代码项目） -> 点回对话，应恢复 Work 空间与原会话。
      store.selectSession('native-work-1')
      expect(store.getSnapshot().selectedProjectId).toBe(WORK_PROJECT_ID)
      expect(store.getSnapshot().selectedSessionId).toBe('native-work-1')
      store.setView('changes', { syncNavigation: true })
      expect(store.getSnapshot().selectedProjectId).toBe(rainyProjectId)
      store.setView('conversation', { syncNavigation: true })
      expect(store.getSnapshot().selectedProjectId).toBe(WORK_PROJECT_ID)
      expect(store.getSnapshot().selectedSessionId).toBe('native-work-1')
      expect(store.getSnapshot().activeView).toBe('conversation')

      // 3. Code (ACP) <-> Work (原生) 往返切换时，各自恢复切走前的会话形态。
      store.selectProject(rainyProjectId)
      expect(store.getSnapshot().activeView).toBe('acp')
      store.enterWorkMode()
      expect(store.getSnapshot().activeView).toBe('conversation')
      expect(store.getSnapshot().selectedSessionId).toBe('native-work-1')
      store.selectProject(null)
      expect(store.getSnapshot().selectedProjectId).toBe(rainyProjectId)
      expect(store.getSnapshot().activeView).toBe('acp')
    } finally {
      store.dispose()
    }
  })

  it('resolveAcpSessionForProjectScope 在经由无活跃 ACP 会话的 Work 切回 Code 时恢复原 ACP 会话', () => {
    const codeSpace = createProjectSpace('proj-code', '/work/MyHoney', 'MyHoney')
    const workSpace = createProjectSpace(WORK_PROJECT_ID, '/work/.mydsh-work', 'Work')
    const allSessions: Record<string, AcpLiveSessionState> = {
      'acp-1': createLiveAcpEntry('acp-1', 'proj-code', '/work/MyHoney'),
      'acp-2': createLiveAcpEntry('acp-2', 'proj-code', '/work/MyHoney'),
    }

    // 从 Code 的 acp-2 切到空 Work：没有 Work 的 ACP 会话时落到草稿 null。
    expect(
      resolveAcpSessionForProjectScope({
        focusedProject: workSpace,
        currentSessionId: 'acp-2',
        rememberedSessionId: null,
        allSessions,
        sessionOrder: ['acp-1', 'acp-2'],
      }),
    ).toBeNull()

    // 从空 Work（currentSessionId = null）切回 Code：按记忆精确恢复 acp-2，而不是停在草稿。
    expect(
      resolveAcpSessionForProjectScope({
        focusedProject: codeSpace,
        currentSessionId: null,
        rememberedSessionId: 'acp-2',
        allSessions,
        sessionOrder: ['acp-1', 'acp-2'],
      }),
    ).toBe('acp-2')

    // 显式清空记忆后新建草稿时保持 null，不强行拉回旧会话。
    expect(
      resolveAcpSessionForProjectScope({
        focusedProject: codeSpace,
        currentSessionId: null,
        rememberedSessionId: null,
        allSessions,
        sessionOrder: ['acp-1', 'acp-2'],
      }),
    ).toBeNull()
  })
})
