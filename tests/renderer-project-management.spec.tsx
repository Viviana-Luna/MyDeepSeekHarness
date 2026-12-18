/**
 * 前端项目管理与按项目分组归档会话交互测试：
 * 覆盖多路径项目分组归档投影、ProjectsSettings 编辑/删除弹窗（迁入 Work vs 删除会话）、
 * ArchivedSessionsSettings 先项目后归档会话列表呈现，以及 ProjectPathSwitcher 活动路径切换。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { groupArchivedSessionsByProject } from '../src/renderer/src/domain/archived-sessions.ts'
import type { ProjectSummary } from '../src/renderer/src/domain/project.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'
import { ProjectEditorModal } from '../src/renderer/src/features/projects/ProjectEditorModal.tsx'
import { ArchivedSessionsSettings } from '../src/renderer/src/features/settings/ArchivedSessionsSettings.tsx'
import { ProjectsSettings } from '../src/renderer/src/features/settings/ProjectsSettings.tsx'
import { ProjectPathSwitcher } from '../src/renderer/src/shared/ui/ProjectPathSwitcher.tsx'

const mockState = vi.hoisted(() => ({
  snapshot: {
    projects: [] as ProjectSummary[],
    workProject: null as ProjectSummary | null,
    workspaces: [] as Array<{
      workspaceId: string
      path: string
      title: string
      sessionIds: string[]
      createdAt: string
      updatedAt: string
    }>,
    archivedSessionIds: [] as string[],
    archivedSessions: [] as SessionSummary[],
    orphanSessions: [] as SessionSummary[],
    archivingSessionIds: [] as string[],
    sessionArchiveCapability: 'available' as const,
    workspaceCapability: 'available' as const,
    selectedProjectId: null as string | null,
    loadingSessions: false,
    error: null as string | null,
    settingsFocusProjectId: null as string | null,
  },
  store: {
    refreshSessions: vi.fn(async () => undefined),
    selectProject: vi.fn(),
    selectProjectPath: vi.fn(),
    selectSession: vi.fn(),
    closeSettings: vi.fn(),
    clearSettingsTarget: vi.fn(),
    clearError: vi.fn(),
    pickProjectDirectory: vi.fn(async () => null as string | null),
    createManagedProject: vi.fn(async () => null),
    updateManagedProject: vi.fn(async () => null),
    deleteManagedProject: vi.fn(async () => null),
    reorderWorkspace: vi.fn(async () => true),
    unarchiveSession: vi.fn(async () => true),
    deleteArchivedSession: vi.fn(async () => true),
    archiveSession: vi.fn(async () => true),
    callHost: vi.fn(async () => ({})),
    subscribe: vi.fn(() => () => undefined),
    getSnapshot: vi.fn(() => mockState.snapshot),
  },
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => mockState.snapshot,
  useWorkspaceStore: () => mockState.store,
}))

const MULTI_PATH_PROJECT: ProjectSummary = {
  source: 'workspace',
  id: 'proj-myhoney',
  managedProjectId: 'proj-myhoney',
  workspaceId: 'ws-web',
  projectAccessId: 'acc-web',
  name: 'MyHoney',
  cwd: '/Users/luna/project/MyHoney-web',
  activeCwd: '/Users/luna/project/MyHoney-web',
  displayPath: '~/project/MyHoney-web 等 2 个路径',
  paths: [
    {
      cwd: '/Users/luna/project/MyHoney-web',
      displayPath: '~/project/MyHoney-web',
      name: 'MyHoney-web',
      projectAccessId: 'acc-web',
      workspaceId: 'ws-web',
      isPrimary: true,
    },
    {
      cwd: '/Users/luna/project/MyHoney-api',
      displayPath: '~/project/MyHoney-api',
      name: 'MyHoney-api',
      projectAccessId: 'acc-api',
      workspaceId: 'ws-api',
      isPrimary: false,
    },
  ],
  sessionIds: ['sess-1', 'sess-2'],
  sessionCount: 1,
  lastActivity: 1_700_000_000_000,
}

const WORK_SPACE: ProjectSummary = {
  source: 'workspace',
  isWork: true,
  id: 'project:work',
  workspaceId: 'ws-work',
  projectAccessId: 'acc-work',
  name: 'Work',
  cwd: '/Users/luna/.mydsh/work',
  displayPath: '~/.mydsh/work',
  sessionIds: ['sess-work-1'],
  sessionCount: 0,
  lastActivity: 1_700_000_000_000,
}

beforeEach(() => {
  vi.clearAllMocks()
  mockState.snapshot.projects = [MULTI_PATH_PROJECT]
  mockState.snapshot.workProject = WORK_SPACE
  mockState.snapshot.workspaces = []
  mockState.snapshot.archivedSessionIds = ['sess-work-1', 'sess-2', 'sess-orphan']
  mockState.snapshot.archivedSessions = [
    {
      sessionId: 'sess-2',
      title: '后端接口联调',
      cwd: '/Users/luna/project/MyHoney-api',
      updatedAt: 1_700_000_002_000,
      running: false,
      blank: false,
    },
    {
      sessionId: 'sess-work-1',
      title: '周报整理',
      cwd: '/Users/luna/.mydsh/work',
      updatedAt: 1_700_000_001_000,
      running: false,
      blank: false,
    },
    {
      sessionId: 'sess-orphan',
      title: '旧项目遗留对话',
      cwd: '/Users/luna/removed/old',
      updatedAt: 1_700_000_000_000,
      running: false,
      blank: false,
    },
  ]
  mockState.snapshot.orphanSessions = []
  mockState.snapshot.selectedProjectId = MULTI_PATH_PROJECT.id
  mockState.snapshot.error = null
  mockState.snapshot.settingsFocusProjectId = null
})

afterEach(() => {
  cleanup()
})

describe('项目管理与按项目分组归档界面', () => {
  it('归档会话按「代码项目 → Work → 未归属或已移除项目」分组投影，多路径会话准确归入同一项目', () => {
    const groups = groupArchivedSessionsByProject({
      archivedSessionIds: mockState.snapshot.archivedSessionIds,
      archivedSessions: mockState.snapshot.archivedSessions,
      projects: mockState.snapshot.projects,
      workProject: mockState.snapshot.workProject,
      workspaces: [],
    })
    expect(groups.map(group => group.name)).toEqual(['MyHoney', 'Work', '未归属或已移除项目'])
    expect(groups[0]?.sessions.map(item => item.sessionId)).toEqual(['sess-2'])
    expect(groups[1]?.sessions.map(item => item.sessionId)).toEqual(['sess-work-1'])
    expect(groups[2]?.sessions.map(item => item.sessionId)).toEqual(['sess-orphan'])
  })

  it('已归档会话页先显示项目分组头再呈现该项目下的归档会话，并支持按项目筛选与组级勾选', () => {
    render(<ArchivedSessionsSettings />)
    const list = screen.getByRole('list', { name: '已归档会话列表' })
    expect(list.textContent).toContain('MyHoney')
    expect(list.textContent).toContain('后端接口联调')
    expect(list.textContent).toContain('Work')
    expect(list.textContent).toContain('周报整理')
    expect(list.textContent).toContain('未归属或已移除项目')

    const groupCheckbox = screen.getByLabelText('选择项目 MyHoney 的全部归档会话')
    fireEvent.click(groupCheckbox)
    expect(screen.getByText('已选 1 项')).toBeTruthy()

    const search = screen.getByRole('searchbox', { name: '搜索已归档会话' })
    fireEvent.change(search, { target: { value: 'Work' } })
    expect(screen.getByText('周报整理')).toBeTruthy()
    expect(screen.queryByText('后端接口联调')).toBeNull()
  })

  it('项目管理页展示多路径项目并支持在删除项目时选择归入 Work 或永久删除全部会话', async () => {
    render(<ProjectsSettings />)
    expect(screen.getByText('MyHoney')).toBeTruthy()
    expect(screen.getByText('2 个路径')).toBeTruthy()
    expect(screen.getByText('MyHoney-web')).toBeTruthy()
    expect(screen.getByText('MyHoney-api')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '删除项目: MyHoney' }))
    expect(await screen.findByText(/删除项目「MyHoney」/)).toBeTruthy()

    // 默认选中「归入 Work」，切换为「同时删除项目内全部会话」并确认提交。
    const deleteSessionsRadio = screen.getByRole('radio', { name: /同时删除项目内全部会话/ })
    fireEvent.click(deleteSessionsRadio)
    fireEvent.click(screen.getByRole('button', { name: '删除项目并永久删除会话' }))
    await waitFor(() => {
      expect(mockState.store.deleteManagedProject).toHaveBeenCalledWith(
        'proj-myhoney',
        'delete-sessions',
      )
    })
  })

  it('多路径切换器在单路径项目自动隐藏，多路径项目可切换活动路径', () => {
    const singlePath: ProjectSummary = {
      ...MULTI_PATH_PROJECT,
      paths: [MULTI_PATH_PROJECT.paths![0]!],
    }
    const { rerender } = render(<ProjectPathSwitcher project={singlePath} />)
    expect(screen.queryByRole('button')).toBeNull()

    rerender(<ProjectPathSwitcher project={MULTI_PATH_PROJECT} />)
    const trigger = screen.getByRole('button', { name: /切换项目路径/ })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: /MyHoney-api/ }))
    expect(mockState.store.selectProjectPath).toHaveBeenCalledWith(
      'proj-myhoney',
      '/Users/luna/project/MyHoney-api',
    )
  })

  it('编辑项目弹窗在后台刷新产生同 ID 新对象引用时保留用户未保存修改', () => {
    const onPickDirectory = vi.fn(async () => null)
    const onCancel = vi.fn()
    const onSubmit = vi.fn(async () => undefined)
    const { rerender } = render(
      <ProjectEditorModal
        mode="edit"
        project={MULTI_PATH_PROJECT}
        onPickDirectory={onPickDirectory}
        onCancel={onCancel}
        onSubmit={onSubmit}
      />,
    )
    const input = screen.getByLabelText('项目名称') as HTMLInputElement
    expect(input.value).toBe('MyHoney')
    fireEvent.change(input, { target: { value: 'MyHoney 编辑中' } })
    expect(input.value).toBe('MyHoney 编辑中')

    // 模拟后台 refreshSessions 生成同 ID 的全新 ProjectSummary 对象。
    rerender(
      <ProjectEditorModal
        mode="edit"
        project={{ ...MULTI_PATH_PROJECT, lastActivity: MULTI_PATH_PROJECT.lastActivity + 5_000 }}
        onPickDirectory={onPickDirectory}
        onCancel={onCancel}
        onSubmit={onSubmit}
      />,
    )
    expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('MyHoney 编辑中')
  })
})
