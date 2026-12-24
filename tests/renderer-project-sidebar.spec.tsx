// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProjectSessionNavigation } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'
import { WORK_PROJECT_ID, type ProjectSummary } from '../src/renderer/src/domain/project.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'

const projects: readonly ProjectSummary[] = [
  {
    source: 'legacy',
    id: 'project-a',
    name: '甲项目',
    cwd: '/work/a',
    displayPath: '/work/a',
    sessionCount: 2,
    lastActivity: 300,
  },
  {
    source: 'legacy',
    id: 'project-b',
    name: '乙项目',
    cwd: '/work/b',
    displayPath: '/work/b',
    sessionCount: 1,
    lastActivity: 200,
  },
]

const sessions: readonly SessionSummary[] = [
  {
    sessionId: 'a-1',
    title: '甲项目当前会话',
    cwd: '/work/a',
    updatedAt: 300,
    running: false,
    blank: false,
  },
  {
    sessionId: 'a-2',
    title: '甲项目历史会话',
    cwd: '/work/a',
    updatedAt: 250,
    running: false,
    blank: false,
  },
  {
    sessionId: 'b-1',
    title: '乙项目会话',
    cwd: '/work/b',
    updatedAt: 200,
    running: false,
    blank: false,
  },
]

const durableProjects: readonly ProjectSummary[] = [
  {
    source: 'workspace',
    projectAccessId: 'trusted-a',
    workspaceId: 'workspace-a',
    sessionIds: ['a-1', 'a-2'],
    id: 'project-a',
    name: '甲项目',
    cwd: '/work/a',
    displayPath: '/work/a',
    sessionCount: 2,
    lastActivity: 300,
  },
  {
    source: 'workspace',
    projectAccessId: 'trusted-b',
    workspaceId: 'workspace-b',
    sessionIds: ['b-1'],
    id: 'project-b',
    name: '乙项目',
    cwd: '/work/b',
    displayPath: '/work/b',
    sessionCount: 1,
    lastActivity: 200,
  },
]

afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.platform
})

describe('单工作区会话导航与工作模式列表', () => {
  it('选中空白会话时进入项目但不把它显示为历史项', async () => {
    const blankSession: SessionSummary = {
      sessionId: 'a-blank',
      title: '新会话',
      cwd: '/work/a',
      updatedAt: 400,
      running: false,
      blank: true,
    }
    render(
      <ProjectSessionNavigation
        projects={[{ ...projects[0]!, sessionCount: 3 }]}
        sessions={[blankSession, ...sessions.slice(0, 2)]}
        selectedProjectId="project-a"
        selectedSessionId="a-blank"
        onSelectSession={() => {}}
      />,
    )

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '会话' })).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: /新会话/u })).toBeNull()
    expect(
      screen.getByRole('group', { name: '甲项目的会话' }).querySelectorAll('.session-row'),
    ).toHaveLength(2)
    expect(screen.getByRole('button', { name: /甲项目当前会话/u })).toBeTruthy()
  })

  it('扁平列表提供新建聊天、空间操作菜单与 Durable Workspace 会话拖拽排序', () => {
    const createSession = vi.fn()
    const reorderSession = vi.fn()
    const revealProject = vi.fn()
    render(
      <ProjectSessionNavigation
        projects={durableProjects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        workspaceCapability="available"
        onSelectSession={() => {}}
        onCreateSessionForProject={createSession}
        onReorderSession={reorderSession}
        onRevealProject={revealProject}
      />,
    )

    expect(screen.queryByRole('button', { name: '添加项目' })).toBeNull()
    expect(document.querySelector('[data-project-toggle]')).toBeNull()
    expect(document.querySelector('.project-session-group')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '新建聊天' }))
    expect(createSession).toHaveBeenCalledWith('project-a')

    const firstSession = document.querySelector('.session-row-shell[data-session-id="a-1"]')
    const secondSession = document.querySelector('.session-row-shell[data-session-id="a-2"]')
    if (!(firstSession instanceof HTMLElement) || !(secondSession instanceof HTMLElement)) {
      throw new Error('会话拖动测试缺少会话行')
    }
    Object.defineProperty(firstSession, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        top: 0,
        bottom: 34,
        left: 0,
        right: 220,
        width: 220,
        height: 34,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    })
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() }
    fireEvent.dragStart(secondSession, { dataTransfer })
    fireEvent.dragOver(firstSession, { dataTransfer, clientY: 4 })
    expect(firstSession.classList.contains('is-drop-before')).toBe(true)
    fireEvent.drop(firstSession, { dataTransfer, clientY: 4 })
    expect(reorderSession).toHaveBeenCalledWith('project-a', 'a-2', 'a-1')
    expect(firstSession.classList.contains('is-drop-before')).toBe(false)

    document.documentElement.dataset.platform = 'win32'
    fireEvent.click(screen.getByRole('button', { name: '甲项目更多操作' }))
    expect(screen.getByRole('menuitem', { name: '编辑项目' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '删除项目' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: '在资源管理器中显示' }))
    expect(revealProject).toHaveBeenCalledWith('project-a')
  })

  it('仅展示当前选定项目的会话并在切换工作区后立即切表，不混入其他项目', () => {
    const view = render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId={null}
        onSelectSession={() => {}}
      />,
    )

    expect(screen.getByRole('button', { name: /甲项目当前会话/u })).toBeTruthy()
    expect(screen.getByRole('button', { name: /甲项目历史会话/u })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /乙项目会话/u })).toBeNull()

    view.rerender(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-b"
        selectedSessionId="b-1"
        onSelectSession={() => {}}
      />,
    )

    expect(screen.queryByRole('button', { name: /甲项目当前会话/u })).toBeNull()
    expect(screen.getByRole('button', { name: /乙项目会话/u })).toBeTruthy()
  })

  it('无代码项目时展示打开项目目录或进入 Work 对话的引导，且侧栏内不再重复渲染 Code / Work 切换条', () => {
    const onCreateWorkspace = vi.fn()
    const onEnterWorkMode = vi.fn()
    const onCreateSessionForProject = vi.fn()
    const view = render(
      <ProjectSessionNavigation
        projects={[]}
        sessions={sessions}
        selectedProjectId={null}
        selectedSessionId={null}
        workspaceCapability="available"
        onSelectSession={() => {}}
        onCreateWorkspace={onCreateWorkspace}
        onEnterWorkMode={onEnterWorkMode}
      />,
    )

    expect(screen.queryByRole('tablist', { name: '对话模式切换' })).toBeNull()

    expect(screen.getByText('还没有打开项目')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '打开项目目录' }))
    expect(onCreateWorkspace).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '进入 Work 对话' }))
    expect(onEnterWorkMode).toHaveBeenCalledTimes(1)

    const workProject: ProjectSummary = {
      source: 'legacy',
      isWork: true,
      id: WORK_PROJECT_ID,
      name: 'Work',
      cwd: '/Users/luna/.mydsh/work',
      displayPath: '~/.mydsh/work',
      sessionCount: 1,
      lastActivity: 500,
    }
    const workSessions: readonly SessionSummary[] = [
      {
        sessionId: 'work-1',
        title: '整理周报',
        cwd: '/Users/luna/.mydsh/work',
        updatedAt: 500,
        running: false,
        blank: false,
      },
      ...sessions,
    ]
    view.rerender(
      <ProjectSessionNavigation
        spaceKind="work"
        projects={[workProject]}
        sessions={workSessions}
        selectedProjectId={WORK_PROJECT_ID}
        selectedSessionId="work-1"
        onSelectSession={() => {}}
        onCreateSessionForProject={onCreateSessionForProject}
      />,
    )

    expect(screen.queryByRole('tablist', { name: '对话模式切换' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Work 会话' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /整理周报/u })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /甲项目当前会话/u })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '新建 Work 对话' }))
    expect(onCreateSessionForProject).toHaveBeenCalledWith(WORK_PROJECT_ID)

    fireEvent.click(screen.getByRole('button', { name: 'Work更多操作' }))
    expect(screen.queryByRole('menuitem', { name: '编辑项目' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '移除项目' })).toBeNull()
  })

  it('会话列表与操作菜单可直接渲染，不再使用项目折叠开关', async () => {
    const view = render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        onSelectSession={() => {}}
      />,
    )

    view.rerender(
      <ProjectSessionNavigation
        projects={projects.slice(0, 1)}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        onSelectSession={() => {}}
      />,
    )

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '会话' })).toBeTruthy()
    })
    expect(document.querySelector('[data-project-toggle="project-a"]')).toBeNull()
    expect(screen.getByRole('button', { name: /甲项目当前会话/u })).toBeTruthy()
    expect(screen.getByRole('group', { name: '甲项目的会话' }).hasAttribute('hidden')).toBe(false)
  })

  it('会话动作区支持本地置顶和真实归档，点击动作不会误选会话', async () => {
    const selectSession = vi.fn()
    const togglePinnedSession = vi.fn()
    const archiveSession = vi.fn()
    const renameSession = vi.fn(async () => true)
    const forkSession = vi.fn(async () => true)
    render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        pinnedSessionIds={[]}
        archiveCapability="available"
        archivingSessionIds={[]}
        onSelectSession={selectSession}
        onTogglePinnedSession={togglePinnedSession}
        onArchiveSession={archiveSession}
        onRenameSession={renameSession}
        onForkSession={forkSession}
      />,
    )

    const actions = await screen.findByRole('group', { name: '甲项目当前会话的会话操作' })
    const pin = within(actions).getByRole('button', { name: '置顶聊天' })
    expect((pin as HTMLButtonElement).disabled).toBe(false)
    expect(pin.getAttribute('title')).toBe('置顶聊天（仅在此设备显示）')

    fireEvent.click(pin)
    expect(togglePinnedSession).toHaveBeenCalledWith('a-1')
    expect(selectSession).not.toHaveBeenCalled()

    fireEvent.click(within(actions).getByRole('button', { name: '归档聊天' }))
    expect(archiveSession).toHaveBeenCalledWith('a-1')
    expect(selectSession).not.toHaveBeenCalled()

    fireEvent.click(within(actions).getByRole('button', { name: '更多聊天操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '重命名聊天' }))
    const titleInput = screen.getByRole('textbox', { name: '聊天名称' })
    fireEvent.change(titleInput, { target: { value: '新的聊天标题' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(renameSession).toHaveBeenCalledWith('a-1', '新的聊天标题')
    })

    fireEvent.click(within(actions).getByRole('button', { name: '更多聊天操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '分叉聊天' }))
    expect(forkSession).toHaveBeenCalledWith('a-1')
    expect(selectSession).not.toHaveBeenCalled()
  })

  it('置顶聊天移入顶部独立分区且不在原 Project 重复，取消后交还本地状态', async () => {
    const selectSession = vi.fn()
    const togglePinnedSession = vi.fn()
    render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        pinnedSessionIds={['a-1']}
        archiveCapability="available"
        onSelectSession={selectSession}
        onTogglePinnedSession={togglePinnedSession}
      />,
    )

    expect(screen.getByRole('heading', { name: '置顶' })).toBeTruthy()
    const pinnedGroup = screen.getByRole('group', { name: '置顶聊天' })
    expect(within(pinnedGroup).getByRole('button', { name: /甲项目当前会话/u })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /甲项目当前会话/u })).toHaveLength(1)

    const actions = within(pinnedGroup).getByRole('group', { name: '甲项目当前会话的会话操作' })
    const unpin = within(actions).getByRole('button', { name: '取消置顶聊天' })
    expect(unpin.getAttribute('title')).toBe('取消置顶')
    fireEvent.click(unpin)
    expect(togglePinnedSession).toHaveBeenCalledWith('a-1')
    expect(selectSession).not.toHaveBeenCalled()
  })

  it('专注 Project 时只显示该 Project 的置顶聊天', async () => {
    render(
      <ProjectSessionNavigation
        projects={projects.slice(1)}
        sessions={sessions}
        selectedProjectId="project-b"
        selectedSessionId="b-1"
        pinnedSessionIds={['a-1', 'b-1']}
        onSelectSession={() => {}}
      />,
    )

    const pinnedGroup = await screen.findByRole('group', { name: '置顶聊天' })
    expect(within(pinnedGroup).queryByRole('button', { name: /甲项目当前会话/u })).toBeNull()
    expect(within(pinnedGroup).getByRole('button', { name: /乙项目会话/u })).toBeTruthy()
    expect(pinnedGroup.querySelector('[data-pin-indicator="true"]')).toBeTruthy()
  })

  it('置顶组按所属项目最近活跃时间倒序展示图钉标识，支持原生与 ACP 置顶及切换项目隔离', async () => {
    window.localStorage.clear()
    const multiSessions = [
      {
        sessionId: 'a-old',
        title: '甲旧置顶',
        cwd: '/work/a',
        updatedAt: 100,
        running: false,
        blank: false,
      },
      {
        sessionId: 'a-new',
        title: '甲新置顶',
        cwd: '/work/a',
        updatedAt: 500,
        running: false,
        blank: false,
      },
      {
        sessionId: 'b-only',
        title: '乙项目会话',
        cwd: '/work/b',
        updatedAt: 900,
        running: false,
        blank: false,
      },
    ]
    const acpHistory = [
      {
        profileId: 'builtin-antigravity',
        remoteSessionId: 'acp-r-mid',
        projectId: 'project-a',
        workspaceId: 'project-a',
        cwd: '/work/a',
        title: '甲 ACP 会话',
        source: 'local' as const,
        updatedAt: 300,
      },
      {
        profileId: 'builtin-antigravity',
        remoteSessionId: 'acp-r-b',
        projectId: 'project-b',
        workspaceId: 'project-b',
        cwd: '/work/b',
        title: '乙 ACP 会话',
        source: 'local' as const,
        updatedAt: 600,
      },
    ]
    const togglePinnedSession = vi.fn()
    const view = render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={multiSessions}
        selectedProjectId="project-a"
        selectedSessionId="a-new"
        pinnedSessionIds={['a-old', 'a-new', 'b-only']}
        acpEnabled
        acpLiveSessions={[]}
        acpHistory={acpHistory}
        onSelectSession={() => {}}
        onTogglePinnedSession={togglePinnedSession}
      />,
    )

    // 先在甲项目中置顶 ACP 会话，确认置顶组按最近活跃时间倒序（500 > 300 > 100）且全员展示图钉图标。
    fireEvent.click(screen.getByRole('button', { name: '置顶 ACP 会话 甲 ACP 会话' }))
    const pinnedGroupA = await screen.findByRole('group', { name: '置顶聊天' })
    const pinnedTitlesA = [...pinnedGroupA.querySelectorAll('.session-row strong')].map(
      node => node.textContent,
    )
    expect(pinnedTitlesA).toEqual(['甲新置顶', '甲 ACP 会话', '甲旧置顶'])
    expect(pinnedGroupA.querySelectorAll('[data-pin-indicator="true"]')).toHaveLength(3)

    // 原生会话「更多聊天操作」菜单中也提供取消置顶入口。
    const actionsA = within(pinnedGroupA).getByRole('group', { name: '甲新置顶的会话操作' })
    fireEvent.click(within(actionsA).getByRole('button', { name: '更多聊天操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '取消置顶' }))
    expect(togglePinnedSession).toHaveBeenCalledWith('a-new')

    // 切换到乙项目后，只展示乙项目的置顶会话，不混入甲项目原生或 ACP 置顶。
    view.rerender(
      <ProjectSessionNavigation
        projects={projects}
        sessions={multiSessions}
        selectedProjectId="project-b"
        selectedSessionId="b-only"
        pinnedSessionIds={['a-old', 'a-new', 'b-only']}
        acpEnabled
        acpLiveSessions={[]}
        acpHistory={acpHistory}
        onSelectSession={() => {}}
        onTogglePinnedSession={togglePinnedSession}
      />,
    )
    const pinnedGroupB = await screen.findByRole('group', { name: '置顶聊天' })
    const pinnedTitlesB = [...pinnedGroupB.querySelectorAll('.session-row strong')].map(
      node => node.textContent,
    )
    expect(pinnedTitlesB).toEqual(['乙项目会话'])

    // 切回甲项目并把该 ACP 会话从历史态切换为活动态时，仍保持置顶且可取消置顶。
    view.rerender(
      <ProjectSessionNavigation
        projects={projects}
        sessions={multiSessions}
        selectedProjectId="project-a"
        selectedSessionId="a-new"
        pinnedSessionIds={['a-old', 'a-new', 'b-only']}
        acpEnabled
        acpLiveSessions={[
          {
            id: 'live-acp-1',
            remoteSessionId: 'acp-r-mid',
            profileId: 'builtin-antigravity',
            profileName: 'Antigravity',
            projectId: 'project-a',
            cwd: '/work/a',
            title: '甲 ACP 会话',
            status: 'idle',
            running: false,
            unread: false,
            updatedAt: 700,
          },
        ]}
        acpHistory={acpHistory}
        onSelectSession={() => {}}
        onTogglePinnedSession={togglePinnedSession}
      />,
    )
    const pinnedGroupBack = await screen.findByRole('group', { name: '置顶聊天' })
    const backTitles = [...pinnedGroupBack.querySelectorAll('.session-row strong')].map(
      node => node.textContent,
    )
    expect(backTitles).toEqual(['甲 ACP 会话', '甲新置顶', '甲旧置顶'])

    fireEvent.click(screen.getByRole('button', { name: '取消置顶 ACP 会话 甲 ACP 会话' }))
    const afterUnpinTitles = [
      ...screen.getByRole('group', { name: '置顶聊天' }).querySelectorAll('.session-row strong'),
    ].map(node => node.textContent)
    expect(afterUnpinTitles).toEqual(['甲新置顶', '甲旧置顶'])

    // 临时活动态（remoteSessionId 尚为 null）置顶后，拿到稳定 remoteSessionId 自动迁移并保持置顶；
    // 不同 profileId 下相同 remoteSessionId 的历史条目互不误去重，且键盘置顶切换后焦点衔接回同一会话按钮。
    const draftLive = {
      id: 'live-temp-1',
      remoteSessionId: null as string | null,
      profileId: 'builtin-antigravity',
      profileName: 'Antigravity',
      projectId: 'project-a',
      cwd: '/work/a',
      title: '新建 ACP 会话',
      status: 'idle' as const,
      running: false,
      unread: false,
      updatedAt: 800,
    }
    const crossProfileHistory = [
      ...acpHistory,
      {
        profileId: 'custom-profile-2',
        remoteSessionId: 'acp-shared-id',
        projectId: 'project-a',
        workspaceId: 'project-a',
        cwd: '/work/a',
        title: '另一代理同 ID 历史',
        source: 'local' as const,
        updatedAt: 200,
      },
    ]
    view.rerender(
      <ProjectSessionNavigation
        projects={projects}
        sessions={multiSessions}
        selectedProjectId="project-a"
        selectedSessionId="a-new"
        pinnedSessionIds={['a-old', 'a-new']}
        acpEnabled
        acpLiveSessions={[draftLive]}
        acpHistory={crossProfileHistory}
        onSelectSession={() => {}}
        onTogglePinnedSession={togglePinnedSession}
      />,
    )
    const pinDraftBtn = screen.getByRole('button', { name: '置顶 ACP 会话 新建 ACP 会话' })
    pinDraftBtn.focus()
    fireEvent.keyDown(pinDraftBtn, { key: 'Enter' })
    fireEvent.click(pinDraftBtn)

    // 键盘置顶移动行后，焦点衔接回置顶区内的取消置顶按钮。
    const unpinDraftBtn = screen.getByRole('button', { name: '取消置顶 ACP 会话 新建 ACP 会话' })
    expect(document.activeElement).toBe(unpinDraftBtn)

    // 远端 ID 就绪后置顶键平滑迁移，仍保留在置顶组中，且另一 profileId 同 remoteSessionId 历史不被吞掉。
    view.rerender(
      <ProjectSessionNavigation
        projects={projects}
        sessions={multiSessions}
        selectedProjectId="project-a"
        selectedSessionId="a-new"
        pinnedSessionIds={['a-old', 'a-new']}
        acpEnabled
        acpLiveSessions={[{ ...draftLive, remoteSessionId: 'acp-shared-id' }]}
        acpHistory={crossProfileHistory}
        onSelectSession={() => {}}
        onTogglePinnedSession={togglePinnedSession}
      />,
    )
    expect(
      within(screen.getByRole('group', { name: '置顶聊天' })).getByText('新建 ACP 会话'),
    ).toBeTruthy()
    expect(screen.getByText('另一代理同 ID 历史')).toBeTruthy()
    window.localStorage.clear()
  })

  it('归档能力未确认或正在执行时禁用动作并说明原因', async () => {
    const view = render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        archiveCapability="checking"
        onSelectSession={() => {}}
      />,
    )
    const actions = await screen.findByRole('group', { name: '甲项目当前会话的会话操作' })
    const checking = within(actions).getByRole('button', { name: '归档聊天' })
    expect((checking as HTMLButtonElement).disabled).toBe(true)
    expect(checking.parentElement?.getAttribute('title')).toBe('正在确认归档能力')

    view.rerender(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        archiveCapability="available"
        archivingSessionIds={['a-1']}
        onSelectSession={() => {}}
      />,
    )
    const archiving = within(actions).getByRole('button', { name: '正在归档聊天' })
    expect((archiving as HTMLButtonElement).disabled).toBe(true)
    expect(archiving.parentElement?.getAttribute('title')).toBe('正在归档聊天')
  })
})
