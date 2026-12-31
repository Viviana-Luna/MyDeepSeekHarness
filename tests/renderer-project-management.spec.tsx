/**
 * 前端项目管理与按项目分组归档会话交互测试：
 * 覆盖多路径项目分组归档投影、ProjectsSettings 编辑/删除弹窗（迁入 Work vs 删除会话）、
 * ArchivedSessionsSettings 先项目后归档会话列表呈现，以及 ProjectPathSwitcher 活动路径切换。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { groupArchivedSessionsByProject } from '../src/renderer/src/domain/archived-sessions.ts'
import { deriveWorkspaceSpaces, type ProjectSummary } from '../src/renderer/src/domain/project.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'
import { ProjectEditorModal } from '../src/renderer/src/features/projects/ProjectEditorModal.tsx'
import { ProjectFolderDropZone } from '../src/renderer/src/features/projects/ProjectFolderDropZone.tsx'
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
    selectedSessionId: null as string | null,
    newSessionProjectId: null as string | null,
    navigationCollapsed: false,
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
    resolveDroppedDirectories: vi.fn(
      async () =>
        null as { readonly directories: readonly string[]; readonly skippedCount: number } | null,
    ),
    openDroppedDirectories: vi.fn(async () => true),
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

const mockWorkspace = vi.hoisted(() => ({
  openDroppedDirectories: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => mockState.snapshot,
  useWorkspaceStore: () => mockState.store,
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => mockWorkspace,
  useOptionalProjectWorkspace: () => null,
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
  mockState.snapshot.selectedProjectId = null
  mockState.snapshot.selectedSessionId = null
  mockState.snapshot.newSessionProjectId = null
  mockState.snapshot.navigationCollapsed = false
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

  it('项目管理页第一级仅显示项目名与编辑按钮，点击编辑后在弹窗中查看路径并触发删除确认', async () => {
    render(<ProjectsSettings />)
    expect(screen.getByText('MyHoney')).toBeTruthy()
    // 第一级列表克制简洁，不直接平铺路径明细或放多个操作按钮。
    expect(screen.queryByText('MyHoney-web')).toBeNull()
    expect(screen.queryByRole('button', { name: '删除项目: MyHoney' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '编辑项目: MyHoney' }))
    expect(await screen.findByText('MyHoney-web')).toBeTruthy()
    expect(screen.getByText('MyHoney-api')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '删除项目' }))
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

  it('deriveWorkspaceSpaces 对受管项目严格按项目级 sessionIds 投影，不吸收同路径下未归属会话', () => {
    const derived = deriveWorkspaceSpaces({
      sessions: [
        {
          sessionId: 'sess-owned',
          title: '本项目会话',
          cwd: '/Users/luna/project/MyHoney-web',
          updatedAt: 2_000,
          running: false,
          blank: false,
        },
        {
          sessionId: 'sess-foreign',
          title: '目录里其他旧会话',
          cwd: '/Users/luna/project/MyHoney-api',
          updatedAt: 1_000,
          running: false,
          blank: false,
        },
      ],
      workspaces: [
        {
          workspaceId: 'ws-web',
          path: '/Users/luna/project/MyHoney-web',
          title: 'MyHoney',
          sessionIds: ['sess-owned'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          workspaceId: 'ws-api',
          path: '/Users/luna/project/MyHoney-api',
          title: 'MyHoney-api',
          sessionIds: ['sess-foreign'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      managedProjects: [
        {
          id: 'proj-myhoney',
          name: 'MyHoney',
          paths: ['/Users/luna/project/MyHoney-web', '/Users/luna/project/MyHoney-api'],
          sessionIds: ['sess-owned'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    expect(derived.projects).toHaveLength(1)
    expect(derived.projects[0]?.source).toBe('workspace')
    expect(derived.projects[0]?.sessionIds).toEqual(['sess-owned'])
    expect(derived.orphanSessions.map(item => item.sessionId)).toEqual(['sess-foreign'])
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

  it('仅在左侧项目栏拖入文件夹时局部高亮并打开项目，拖入普通文件或拖到对话区/右侧栏绝不误建项目', async () => {
    mockState.snapshot.selectedProjectId = 'proj-myhoney'
    mockState.snapshot.selectedSessionId = 'sess-1'
    mockState.snapshot.newSessionProjectId = null
    mockState.snapshot.navigationCollapsed = false
    mockState.store.resolveDroppedDirectories.mockResolvedValueOnce({
      directories: ['/Users/luna/project/NewRepo'],
      skippedCount: 0,
    })
    render(
      <div>
        <aside className="navigation-island" data-testid="sidebar-area" />
        <section id="session-workspace" className="main-island">
          <div data-conversation-frame="true" data-testid="conversation-area">
            <section
              className="composer-card"
              data-session-id="sess-1"
              data-composer-ready="true"
              data-can-attach="true"
              data-testid="composer-area"
            />
          </div>
        </section>
        <section className="info-island" data-testid="right-panel" />
        <ProjectFolderDropZone />
      </div>,
    )

    // 1. 拖入带 MIME 类型的 PDF 文件，无论停在侧栏、对话区还是右侧栏都不出现项目浮层、也不触发创建。
    const pdfFile = new File(['%PDF'], 'xss.pdf', { type: 'application/pdf' })
    const pdfTransfer = {
      types: ['Files'],
      files: [pdfFile],
      items: [
        {
          kind: 'file',
          type: 'application/pdf',
          webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }),
        },
      ],
      dropEffect: 'none',
    }
    fireEvent.dragOver(screen.getByTestId('sidebar-area'), { dataTransfer: pdfTransfer })
    expect(document.querySelector('.project-drop-overlay')).toBeNull()
    fireEvent.dragOver(screen.getByTestId('conversation-area'), { dataTransfer: pdfTransfer })
    expect(document.querySelector('.project-drop-overlay')).toBeNull()
    fireEvent.drop(screen.getByTestId('sidebar-area'), { dataTransfer: pdfTransfer })
    expect(mockState.store.resolveDroppedDirectories).not.toHaveBeenCalled()

    // 2. 拖入无 MIME 类型的普通文件（如 .sql）到对话区时不出现项目浮层；落到侧栏时也会被条目校验拒绝。
    const sqlFile = new File(['SELECT 1;'], 'rs.sql', { type: '' })
    const sqlTransfer = {
      types: ['Files'],
      files: [sqlFile],
      items: [
        {
          kind: 'file',
          type: '',
          webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }),
        },
      ],
      dropEffect: 'none',
    }
    fireEvent.dragOver(screen.getByTestId('conversation-area'), { dataTransfer: sqlTransfer })
    expect(document.querySelector('.project-drop-overlay')).toBeNull()
    fireEvent.drop(screen.getByTestId('sidebar-area'), { dataTransfer: sqlTransfer })
    expect(mockState.store.resolveDroppedDirectories).not.toHaveBeenCalled()
    expect(screen.getByText(/仅支持拖入文件夹/)).toBeTruthy()

    // 3. 拖入纯文件夹到右侧栏或对话区时不弹项目创建浮层，也不拦截报错（对话区由输入区承接附加文件夹）。
    const fakeFolder = new File([], 'NewRepo', { type: '' })
    const dirTransfer = {
      types: ['Files'],
      files: [fakeFolder],
      items: [
        {
          kind: 'file',
          type: '',
          webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }),
        },
      ],
      dropEffect: 'none',
    }
    fireEvent.dragOver(screen.getByTestId('right-panel'), { dataTransfer: dirTransfer })
    expect(document.querySelector('.project-drop-overlay')).toBeNull()
    fireEvent.dragOver(screen.getByTestId('conversation-area'), { dataTransfer: dirTransfer })
    expect(document.querySelector('.project-drop-overlay')).toBeNull()
    fireEvent.drop(screen.getByTestId('conversation-area'), { dataTransfer: dirTransfer })
    expect(mockState.store.resolveDroppedDirectories).not.toHaveBeenCalled()
    expect(screen.queryByText(/请将文件夹拖到左侧项目栏/)).toBeNull()

    // 4. 拖入纯文件夹到左侧项目栏时仅局部高亮侧栏，松手后自动解析并打开项目。
    fireEvent.dragOver(screen.getByTestId('sidebar-area'), { dataTransfer: dirTransfer })
    const overlay = document.querySelector<HTMLElement>('.project-drop-overlay')
    expect(overlay?.dataset.dropZone).toBe('sidebar')
    expect(screen.getByText('松开以添加并打开项目')).toBeTruthy()
    fireEvent.drop(screen.getByTestId('sidebar-area'), { dataTransfer: dirTransfer })

    await waitFor(() => {
      expect(mockWorkspace.openDroppedDirectories).toHaveBeenCalledWith([
        '/Users/luna/project/NewRepo',
      ])
    })
  })

  it('在新建项目弹窗中拖入普通文件不触发高亮，拖入文件夹会自动追加路径并填入默认项目名', async () => {
    const onResolveDroppedDirectories = vi.fn(async () => ({
      directories: ['/Users/luna/project/DroppedApp'],
      skippedCount: 0,
    }))
    render(
      <ProjectEditorModal
        mode="create"
        project={null}
        onPickDirectory={vi.fn(async () => null)}
        onResolveDroppedDirectories={onResolveDroppedDirectories}
        onCancel={vi.fn()}
        onSubmit={vi.fn(async () => undefined)}
      />,
    )
    const modalBody = document.querySelector<HTMLElement>('.project-editor-modal')
    expect(modalBody).not.toBeNull()

    const pdfFile = new File(['%PDF'], 'xss.pdf', { type: 'application/pdf' })
    fireEvent.dragOver(modalBody!, {
      dataTransfer: {
        types: ['Files'],
        files: [pdfFile],
        items: [{ kind: 'file', type: 'application/pdf' }],
        dropEffect: 'none',
      },
    })
    expect(modalBody?.dataset.dragging).toBeUndefined()

    const fakeFolder = new File([], 'DroppedApp', { type: '' })
    fireEvent.drop(modalBody!, {
      dataTransfer: { types: ['Files'], files: [fakeFolder], dropEffect: 'none' },
    })

    expect(await screen.findByText('DroppedApp')).toBeTruthy()
    expect((screen.getByLabelText('项目名称') as HTMLInputElement).value).toBe('DroppedApp')
  })

  it('无项目空欢迎页与侧栏收起态顶栏允许拖入文件夹建项目，ACP 对话区不误抢占普通图片拖放', async () => {
    mockState.snapshot.selectedProjectId = null
    mockState.snapshot.selectedSessionId = null
    mockState.snapshot.newSessionProjectId = null
    mockState.snapshot.navigationCollapsed = true
    mockState.store.resolveDroppedDirectories.mockResolvedValueOnce({
      directories: ['/Users/luna/project/WelcomeRepo'],
      skippedCount: 0,
    })

    render(
      <div>
        <header className="window-topbar" data-testid="topbar-area" />
        <section id="session-workspace" className="main-island" data-testid="empty-main" />
        <div className="acp-pane" data-testid="acp-area">
          <section
            className="composer-card"
            data-acp-composer="acp-1"
            data-composer-ready="true"
            data-can-attach="true"
          />
        </div>
        <ProjectFolderDropZone />
      </div>,
    )

    const fakeImage = new File(['png'], 'shot.png', { type: 'image/png' })
    const imageTransfer = {
      types: ['Files'],
      files: [fakeImage],
      items: [
        {
          kind: 'file',
          type: 'image/png',
          webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }),
        },
      ],
      dropEffect: 'none',
    }
    fireEvent.dragOver(screen.getByTestId('acp-area'), { dataTransfer: imageTransfer })
    expect(document.querySelector('.project-drop-overlay')).toBeNull()
    fireEvent.drop(screen.getByTestId('acp-area'), { dataTransfer: imageTransfer })
    expect(mockState.store.resolveDroppedDirectories).not.toHaveBeenCalled()

    const fakeFolder = new File([], 'WelcomeRepo', { type: '' })
    const dirTransfer = {
      types: ['Files'],
      files: [fakeFolder],
      items: [
        {
          kind: 'file',
          type: '',
          webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }),
        },
      ],
      dropEffect: 'none',
    }
    fireEvent.dragOver(screen.getByTestId('topbar-area'), { dataTransfer: dirTransfer })
    expect(document.querySelector<HTMLElement>('.project-drop-overlay')?.dataset.dropZone).toBe(
      'topbar',
    )

    fireEvent.dragOver(screen.getByTestId('empty-main'), { dataTransfer: dirTransfer })
    expect(document.querySelector<HTMLElement>('.project-drop-overlay')?.dataset.dropZone).toBe(
      'empty-workspace',
    )
    fireEvent.drop(screen.getByTestId('empty-main'), { dataTransfer: dirTransfer })
    await waitFor(() => {
      expect(mockWorkspace.openDroppedDirectories).toHaveBeenCalledWith([
        '/Users/luna/project/WelcomeRepo',
      ])
    })
  })
})
