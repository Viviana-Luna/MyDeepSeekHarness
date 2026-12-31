// @vitest-environment jsdom
/**
 * 左侧项目会话导航组件单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖空白会话隐藏、Durable Workspace 拖拽重排与空间操作菜单、项目切换隔离、
 * 空项目与 Work 空间引导、置顶/归档/重命名/分叉交互、原生与 ACP 混合置顶排序迁移，
 * 以及归档能力检查与进行中的禁用态说明。
 * 每次用例结束后清理渲染树与 `document.documentElement.dataset.platform`。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WORK_PROJECT_ID } from '../src/renderer/src/domain/project.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'
import { ProjectSessionNavigation } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'
import {
  createDurableSidebarProjects,
  createLegacySidebarFixtures,
  createMixedPinFixtures,
  createWorkSpaceFixture,
} from './renderer-project-sidebar-fixtures.ts'

function readPinnedTitles(group: HTMLElement): Array<string | null> {
  return [...group.querySelectorAll('.session-row strong')].map(node => node.textContent)
}

function attachRowRect(element: HTMLElement) {
  Object.defineProperty(element, 'getBoundingClientRect', {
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
}

afterEach(() => {
  cleanup()
  delete document.documentElement.dataset.platform
})

describe('单工作区会话导航与工作模式列表', () => {
  it('选中空白会话时不把它展示在历史会话列表中', async () => {
    const { projects, sessions } = createLegacySidebarFixtures()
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

  it('扁平列表支持新建聊天、Durable Workspace 会话拖拽排序与平台感知空间菜单', () => {
    const { sessions } = createLegacySidebarFixtures()
    const durableProjects = createDurableSidebarProjects()
    const onCreateSession = vi.fn()
    const onReorderSession = vi.fn()
    const onRevealProject = vi.fn()

    render(
      <ProjectSessionNavigation
        projects={durableProjects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        workspaceCapability="available"
        onSelectSession={() => {}}
        onCreateSessionForProject={onCreateSession}
        onReorderSession={onReorderSession}
        onRevealProject={onRevealProject}
      />,
    )

    expect(screen.queryByRole('button', { name: '添加项目' })).toBeNull()
    expect(document.querySelector('[data-project-toggle]')).toBeNull()
    expect(document.querySelector('.project-session-group')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '新建聊天' }))
    expect(onCreateSession).toHaveBeenCalledWith('project-a')

    const firstRow = document.querySelector<HTMLElement>(
      '.session-row-shell[data-session-id="a-1"]',
    )
    const secondRow = document.querySelector<HTMLElement>(
      '.session-row-shell[data-session-id="a-2"]',
    )
    if (!firstRow || !secondRow) {
      throw new Error('会话拖拽用例未找到对应的会话行')
    }
    attachRowRect(firstRow)

    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() }
    fireEvent.dragStart(secondRow, { dataTransfer })
    fireEvent.dragOver(firstRow, { dataTransfer, clientY: 4 })
    expect(firstRow.classList.contains('is-drop-before')).toBe(true)

    fireEvent.drop(firstRow, { dataTransfer, clientY: 4 })
    expect(onReorderSession).toHaveBeenCalledWith('project-a', 'a-2', 'a-1')
    expect(firstRow.classList.contains('is-drop-before')).toBe(false)

    document.documentElement.dataset.platform = 'win32'
    fireEvent.click(screen.getByRole('button', { name: '甲项目更多操作' }))
    expect(screen.getByRole('menuitem', { name: '编辑项目' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '删除项目' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: '在资源管理器中显示' }))
    expect(onRevealProject).toHaveBeenCalledWith('project-a')
  })

  it('严格按当前选中项目过滤会话列表并在切换后立即更新', () => {
    const { projects, sessions } = createLegacySidebarFixtures()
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

  it('空代码项目态提供打开目录与进入 Work 入口，Work 空间隐藏项目编辑/移除操作且不重复渲染模式切换条', () => {
    const { sessions } = createLegacySidebarFixtures()
    const workFixture = createWorkSpaceFixture()
    const onCreateWorkspace = vi.fn()
    const onEnterWorkMode = vi.fn()
    const onCreateSession = vi.fn()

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

    fireEvent.click(screen.getByRole('button', { name: '打开目录' }))
    expect(onCreateWorkspace).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Work 模式' }))
    expect(onEnterWorkMode).toHaveBeenCalledTimes(1)

    view.rerender(
      <ProjectSessionNavigation
        spaceKind="work"
        projects={[workFixture.project]}
        sessions={[workFixture.session, ...sessions]}
        selectedProjectId={WORK_PROJECT_ID}
        selectedSessionId="work-1"
        onSelectSession={() => {}}
        onCreateSessionForProject={onCreateSession}
      />,
    )

    expect(screen.queryByRole('tablist', { name: '对话模式切换' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Work 会话' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /整理周报/u })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /甲项目当前会话/u })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '新建 Work 对话' }))
    expect(onCreateSession).toHaveBeenCalledWith(WORK_PROJECT_ID)

    fireEvent.click(screen.getByRole('button', { name: 'Work更多操作' }))
    expect(screen.queryByRole('menuitem', { name: '编辑项目' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '移除项目' })).toBeNull()
  })

  it('会话列表始终直接展开，不渲染项目折叠开关', async () => {
    const { projects, sessions } = createLegacySidebarFixtures()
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

  it('会话行操作按钮支持置顶、归档、重命名与分叉且不误触发选中会话', async () => {
    const { projects, sessions } = createLegacySidebarFixtures()
    const onSelectSession = vi.fn()
    const onTogglePin = vi.fn()
    const onArchive = vi.fn()
    const onRename = vi.fn(async () => true)
    const onFork = vi.fn(async () => true)

    render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        pinnedSessionIds={[]}
        archiveCapability="available"
        archivingSessionIds={[]}
        onSelectSession={onSelectSession}
        onTogglePinnedSession={onTogglePin}
        onArchiveSession={onArchive}
        onRenameSession={onRename}
        onForkSession={onFork}
      />,
    )

    const actions = await screen.findByRole('group', { name: '甲项目当前会话的会话操作' })
    const pinButton = within(actions).getByRole('button', { name: '置顶聊天' }) as HTMLButtonElement
    expect(pinButton.disabled).toBe(false)
    expect(pinButton.getAttribute('title')).toBe('置顶聊天（仅在此设备显示）')

    fireEvent.click(pinButton)
    expect(onTogglePin).toHaveBeenCalledWith('a-1')
    expect(onSelectSession).not.toHaveBeenCalled()

    fireEvent.click(within(actions).getByRole('button', { name: '归档聊天' }))
    expect(onArchive).toHaveBeenCalledWith('a-1')
    expect(onSelectSession).not.toHaveBeenCalled()

    fireEvent.click(within(actions).getByRole('button', { name: '更多聊天操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '重命名聊天' }))
    fireEvent.change(screen.getByRole('textbox', { name: '聊天名称' }), {
      target: { value: '新的聊天标题' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(onRename).toHaveBeenCalledWith('a-1', '新的聊天标题')
    })

    fireEvent.click(within(actions).getByRole('button', { name: '更多聊天操作' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '分叉聊天' }))
    expect(onFork).toHaveBeenCalledWith('a-1')
    expect(onSelectSession).not.toHaveBeenCalled()
  })

  it('置顶会话移入顶部置顶分组且不在常规列表重复，取消置顶不误选会话', async () => {
    const { projects, sessions } = createLegacySidebarFixtures()
    const onSelectSession = vi.fn()
    const onTogglePin = vi.fn()

    render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={sessions}
        selectedProjectId="project-a"
        selectedSessionId="a-1"
        pinnedSessionIds={['a-1']}
        archiveCapability="available"
        onSelectSession={onSelectSession}
        onTogglePinnedSession={onTogglePin}
      />,
    )

    expect(screen.getByRole('heading', { name: '置顶' })).toBeTruthy()
    const pinnedGroup = screen.getByRole('group', { name: '置顶聊天' })
    expect(within(pinnedGroup).getByRole('button', { name: /甲项目当前会话/u })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /甲项目当前会话/u })).toHaveLength(1)

    const actions = within(pinnedGroup).getByRole('group', { name: '甲项目当前会话的会话操作' })
    const unpinButton = within(actions).getByRole('button', { name: '取消置顶聊天' })
    expect(unpinButton.getAttribute('title')).toBe('取消置顶')

    fireEvent.click(unpinButton)
    expect(onTogglePin).toHaveBeenCalledWith('a-1')
    expect(onSelectSession).not.toHaveBeenCalled()
  })

  it('专注单个项目时仅显示该项目的置顶会话并渲染图钉标识', async () => {
    const { projects, sessions } = createLegacySidebarFixtures()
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

  it('混合置顶组按活跃时间倒序展示原生与 ACP 会话，支持项目隔离、态迁移与键盘焦点衔接', async () => {
    window.localStorage.clear()
    const { projects } = createLegacySidebarFixtures()
    const { sessions: mixedSessions, acpHistory } = createMixedPinFixtures()
    const onTogglePin = vi.fn()

    try {
      const view = render(
        <ProjectSessionNavigation
          projects={projects}
          sessions={mixedSessions}
          selectedProjectId="project-a"
          selectedSessionId="a-new"
          pinnedSessionIds={['a-old', 'a-new', 'b-only']}
          acpEnabled
          acpLiveSessions={[]}
          acpHistory={acpHistory}
          onSelectSession={() => {}}
          onTogglePinnedSession={onTogglePin}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: '置顶 ACP 会话 甲 ACP 会话' }))
      const pinnedGroupA = await screen.findByRole('group', { name: '置顶聊天' })
      expect(readPinnedTitles(pinnedGroupA)).toEqual(['甲新置顶', '甲 ACP 会话', '甲旧置顶'])
      expect(pinnedGroupA.querySelectorAll('[data-pin-indicator="true"]')).toHaveLength(3)

      const actionsA = within(pinnedGroupA).getByRole('group', { name: '甲新置顶的会话操作' })
      fireEvent.click(within(actionsA).getByRole('button', { name: '更多聊天操作' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: '取消置顶' }))
      expect(onTogglePin).toHaveBeenCalledWith('a-new')

      view.rerender(
        <ProjectSessionNavigation
          projects={projects}
          sessions={mixedSessions}
          selectedProjectId="project-b"
          selectedSessionId="b-only"
          pinnedSessionIds={['a-old', 'a-new', 'b-only']}
          acpEnabled
          acpLiveSessions={[]}
          acpHistory={acpHistory}
          onSelectSession={() => {}}
          onTogglePinnedSession={onTogglePin}
        />,
      )
      expect(readPinnedTitles(await screen.findByRole('group', { name: '置顶聊天' }))).toEqual([
        '乙项目会话',
      ])

      view.rerender(
        <ProjectSessionNavigation
          projects={projects}
          sessions={mixedSessions}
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
          onTogglePinnedSession={onTogglePin}
        />,
      )
      expect(readPinnedTitles(await screen.findByRole('group', { name: '置顶聊天' }))).toEqual([
        '甲 ACP 会话',
        '甲新置顶',
        '甲旧置顶',
      ])

      fireEvent.click(screen.getByRole('button', { name: '取消置顶 ACP 会话 甲 ACP 会话' }))
      expect(readPinnedTitles(screen.getByRole('group', { name: '置顶聊天' }))).toEqual([
        '甲新置顶',
        '甲旧置顶',
      ])

      // 临时活动态 ACP 置顶后拿到远端 ID 平滑迁移，且不误吞不同 profileId 的同 ID 历史条目。
      const draftLiveSession = {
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
          sessions={mixedSessions}
          selectedProjectId="project-a"
          selectedSessionId="a-new"
          pinnedSessionIds={['a-old', 'a-new']}
          acpEnabled
          acpLiveSessions={[draftLiveSession]}
          acpHistory={crossProfileHistory}
          onSelectSession={() => {}}
          onTogglePinnedSession={onTogglePin}
        />,
      )

      const pinDraftButton = screen.getByRole('button', { name: '置顶 ACP 会话 新建 ACP 会话' })
      pinDraftButton.focus()
      fireEvent.keyDown(pinDraftButton, { key: 'Enter' })
      fireEvent.click(pinDraftButton)
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: '取消置顶 ACP 会话 新建 ACP 会话' }),
      )

      view.rerender(
        <ProjectSessionNavigation
          projects={projects}
          sessions={mixedSessions}
          selectedProjectId="project-a"
          selectedSessionId="a-new"
          pinnedSessionIds={['a-old', 'a-new']}
          acpEnabled
          acpLiveSessions={[{ ...draftLiveSession, remoteSessionId: 'acp-shared-id' }]}
          acpHistory={crossProfileHistory}
          onSelectSession={() => {}}
          onTogglePinnedSession={onTogglePin}
        />,
      )
      expect(
        within(screen.getByRole('group', { name: '置顶聊天' })).getByText('新建 ACP 会话'),
      ).toBeTruthy()
      expect(screen.getByText('另一代理同 ID 历史')).toBeTruthy()
    } finally {
      window.localStorage.clear()
    }
  })

  it('归档能力检查中或执行归档期间禁用按钮并提供原因提示', async () => {
    const { projects, sessions } = createLegacySidebarFixtures()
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
    const checkingButton = within(actions).getByRole('button', {
      name: '归档聊天',
    }) as HTMLButtonElement
    expect(checkingButton.disabled).toBe(true)
    expect(checkingButton.parentElement?.getAttribute('title')).toBe('正在确认归档能力')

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
    const archivingButton = within(actions).getByRole('button', {
      name: '正在归档聊天',
    }) as HTMLButtonElement
    expect(archivingButton.disabled).toBe(true)
    expect(archivingButton.parentElement?.getAttribute('title')).toBe('正在归档聊天')
  })
})
