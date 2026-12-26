// @vitest-environment jsdom
/**
 * 项目选择器会话预览模型、微徽标与工作区悬停右侧浮层回归测试：
 * - 验证 `buildProjectPreviewModel` 聚合 Work 空间与代码项目的原生/ACP 会话、按优先级排序并计算全局徽标与出错计数；
 * - 验证 `isViewingNotificationTarget` 与 `shouldSendOsNotification` 免打扰与系统通知路由策略；
 * - 验证 `ProjectSelectorBadge` 与 `ProjectFocusPreviewMenu` 主菜单仅显示工作区及运行汇总，悬停或按右方向键在右侧浮层展示活跃会话详情与就地审批。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSummary } from '../src/renderer/src/domain/project.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'
import type { AcpLiveSessionMeta } from '../src/renderer/src/features/acp/acp-session-store.ts'
import {
  buildProjectPreviewModel,
  isViewingNotificationTarget,
  pickAcpQuickPermissionOptions,
  shouldSendOsNotification,
} from '../src/renderer/src/features/notifications/notification-model.ts'
import {
  ProjectFocusPreviewMenu,
  ProjectSelectorBadge,
} from '../src/renderer/src/pages/workspace/components/leftpanel/ProjectFocusPreviewMenu.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('会话预览聚合模型与双通道通知路由纯函数', () => {
  it('按待审批 > 待确认 > 运行中 > 出错 > 未读汇总原生与 ACP 会话，并生成全局徽标', () => {
    const workProject: ProjectSummary = {
      id: 'project:work',
      isWork: true,
      name: 'Work',
      source: 'legacy',
      cwd: 'E:/Work',
      displayPath: 'E:/Work',
      sessionCount: 1,
      lastActivity: 1000,
    }
    const alphaProject: ProjectSummary = {
      id: 'proj-alpha',
      name: 'Alpha',
      source: 'legacy',
      cwd: 'E:/Projects/Alpha',
      displayPath: 'E:/Projects/Alpha',
      sessionCount: 2,
      lastActivity: 3000,
    }
    const sessions: SessionSummary[] = [
      {
        sessionId: 'sess-work-idle',
        title: '日常记录',
        cwd: 'E:/Work',
        running: false,
        blank: false,
        updatedAt: 1000,
      },
      {
        sessionId: 'sess-alpha-run',
        title: '重构后端接口',
        cwd: 'E:/Projects/Alpha',
        running: true,
        blank: false,
        updatedAt: 2500,
      },
      {
        sessionId: 'sess-alpha-approval',
        title: '数据库迁移',
        cwd: 'E:/Projects/Alpha',
        running: true,
        blank: false,
        updatedAt: 2000,
      },
    ]
    const acpLiveSessions: AcpLiveSessionMeta[] = [
      {
        id: 'acp-1',
        remoteSessionId: 'remote-1',
        profileId: 'claude',
        profileName: 'Claude Code',
        projectId: 'proj-alpha',
        cwd: 'E:/Projects/Alpha',
        title: '前端样式调优',
        status: 'idle',
        running: false,
        unread: true,
        updatedAt: 2600,
        pendingPermissionCount: 1,
        pendingInteractionCount: 1,
        phaseLabel: '待审批：运行测试命令',
        firstPendingPermission: {
          requestId: 'req-1',
          toolCallId: 'tc-1',
          title: '运行测试命令',
          toolKind: 'execute',
          inputPreview: 'pnpm test',
          createdAt: 2500,
          options: [
            { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
          ],
        },
      },
    ]

    const model = buildProjectPreviewModel({
      workProject,
      projects: [alphaProject],
      selectedProjectId: 'proj-alpha',
      sessions,
      unreadSessionIds: [],
      awaitingResponseSessionIds: [],
      pendingInteractionsBySession: {
        'sess-alpha-approval': [
          {
            kind: 'approval',
            key: 'k-1',
            approvalId: 'app-1',
            toolName: 'bash',
            reason: '执行迁移脚本',
            callId: 'c-1',
          },
        ],
      },
      nativeActivities: {
        'sess-alpha-run': {
          sessionId: 'sess-alpha-run',
          phase: 'tool',
          toolName: 'edit_file',
          detail: '执行 edit_file',
          updatedAt: 2800,
        },
      },
      acpLiveSessions,
    })

    expect(model.badge).toEqual({ pendingCount: 2, runningCount: 1, unreadCount: 0 })
    expect(model.groups).toHaveLength(2)
    // 无活跃/待处理/出错/未读会话的空间保持紧凑，不强行捞出空闲历史会话占位。
    expect(model.groups[0]?.sessions).toEqual([])
    expect(model.groups[0]?.errorCount).toBe(0)
    expect(model.groups[1]?.errorCount).toBe(0)

    const alphaSessions = model.groups[1]!.sessions
    expect(alphaSessions.map(item => item.key)).toEqual([
      'acp:acp-1',
      'session:sess-alpha-approval',
      'session:sess-alpha-run',
    ])
    expect(alphaSessions[0]?.quickApproval).toMatchObject({
      kind: 'acp',
      allowOnceOptionId: 'opt-allow',
      rejectOptionId: 'opt-reject',
    })
    expect(alphaSessions[2]?.phaseSummary).toBe('执行 edit_file')
  })

  it('仅保留待审批、待确认、运行中、出错与未读会话，空闲会话不会出现在项目预览中', () => {
    const project: ProjectSummary = {
      id: 'proj-quiet',
      name: 'Quiet',
      source: 'legacy',
      cwd: 'E:/Projects/Quiet',
      displayPath: 'E:/Projects/Quiet',
      sessionCount: 2,
      lastActivity: 2000,
    }
    const sessions: SessionSummary[] = [
      {
        sessionId: 'sess-blank',
        title: '新会话',
        cwd: 'E:/Projects/Quiet',
        running: false,
        blank: true,
        updatedAt: 2000,
      },
      {
        sessionId: 'sess-done-unread',
        title: '后台已答复',
        cwd: 'E:/Projects/Quiet',
        running: false,
        blank: false,
        updatedAt: 1500,
      },
    ]

    const quietModel = buildProjectPreviewModel({
      workProject: null,
      projects: [project],
      selectedProjectId: 'proj-quiet',
      sessions: [sessions[0]!],
      unreadSessionIds: [],
      awaitingResponseSessionIds: [],
      pendingInteractionsBySession: {},
      nativeActivities: {},
      acpLiveSessions: [],
    })
    expect(quietModel.badge).toEqual({ pendingCount: 0, runningCount: 0, unreadCount: 0 })
    expect(quietModel.groups[0]?.sessions).toEqual([])

    const unreadModel = buildProjectPreviewModel({
      workProject: null,
      projects: [project],
      selectedProjectId: 'proj-quiet',
      sessions,
      unreadSessionIds: ['sess-done-unread'],
      awaitingResponseSessionIds: [],
      pendingInteractionsBySession: {},
      nativeActivities: {
        'sess-done-unread': {
          sessionId: 'sess-done-unread',
          phase: 'idle',
          updatedAt: 1800,
        },
      },
      acpLiveSessions: [],
    })
    expect(unreadModel.badge).toEqual({ pendingCount: 0, runningCount: 0, unreadCount: 1 })
    expect(
      unreadModel.groups[0]?.sessions.map(item => [item.sessionId, item.phaseSummary]),
    ).toEqual([['sess-done-unread', '刚完成回复']])

    const errorModel = buildProjectPreviewModel({
      workProject: null,
      projects: [project],
      selectedProjectId: 'proj-quiet',
      sessions: [sessions[1]!],
      unreadSessionIds: [],
      awaitingResponseSessionIds: [],
      pendingInteractionsBySession: {},
      nativeActivities: {
        'sess-done-unread': {
          sessionId: 'sess-done-unread',
          phase: 'error',
          detail: '模型连接超时',
          updatedAt: 2200,
        },
      },
      acpLiveSessions: [],
    })
    expect(errorModel.groups[0]?.errorCount).toBe(1)
    expect(errorModel.groups[0]?.sessions[0]?.statusKind).toBe('error')
    expect(errorModel.groups[0]?.sessions[0]?.phaseSummary).toBe('模型连接超时')
  })

  it('正确判定前台免打扰、ACP 快捷审批选项与系统原生通知策略', () => {
    expect(
      pickAcpQuickPermissionOptions([
        { optionId: 'a1', name: 'Always', kind: 'allow_always' },
        { optionId: 'r1', name: 'Reject', kind: 'reject_always' },
      ]),
    ).toEqual({ allowOnceOptionId: 'a1', rejectOptionId: 'r1' })

    expect(
      isViewingNotificationTarget({
        windowFocused: true,
        activeView: 'conversation',
        selectedSessionId: 's1',
        activeAcpSessionId: null,
        targetKind: 'session',
        targetSessionId: 's1',
      }),
    ).toBe(true)
    expect(
      isViewingNotificationTarget({
        windowFocused: false,
        activeView: 'conversation',
        selectedSessionId: 's1',
        activeAcpSessionId: null,
        targetKind: 'session',
        targetSessionId: 's1',
      }),
    ).toBe(false)
    expect(
      isViewingNotificationTarget({
        windowFocused: true,
        activeView: 'acp',
        selectedSessionId: 's1',
        activeAcpSessionId: 'acp-1',
        targetKind: 'acp',
        targetSessionId: 'acp-1',
      }),
    ).toBe(true)

    expect(shouldSendOsNotification('background', true)).toBe(false)
    expect(shouldSendOsNotification('background', false)).toBe(true)
    expect(shouldSendOsNotification('always', true)).toBe(true)
    expect(shouldSendOsNotification('off', false)).toBe(false)
  })
})

describe('ProjectFocusPreviewMenu 交互行为', () => {
  it('项目选择器主菜单仅展示工作区与运行汇总，悬停或按右方向键时从右侧浮层展示活跃会话与就地审批', async () => {
    const anchorRef = createRef<HTMLButtonElement>()
    const onSelectProject = vi.fn()
    const onSelectSession = vi.fn()
    const onQuickApproval = vi.fn(async () => undefined)
    const onDismiss = vi.fn()
    const groupsWithActive = [
      {
        projectId: 'proj-alpha',
        name: 'Alpha',
        subtitle: 'E:/Projects/Alpha',
        isWork: false,
        active: true,
        pendingCount: 1,
        runningCount: 1,
        errorCount: 1,
        unreadCount: 0,
        sessions: [
          {
            key: 'session:s1',
            kind: 'session' as const,
            sessionId: 's1',
            projectId: 'proj-alpha',
            title: '数据库迁移',
            statusKind: 'approval' as const,
            phaseSummary: '待审批：bash',
            updatedAt: 2000,
            quickApproval: {
              kind: 'native' as const,
              sessionId: 's1',
              interactionKey: 'k1',
              toolName: 'bash',
            },
          },
        ],
      },
      {
        projectId: 'proj-quiet',
        name: 'Quiet',
        subtitle: 'E:/Projects/Quiet',
        isWork: false,
        active: false,
        pendingCount: 0,
        runningCount: 0,
        errorCount: 0,
        unreadCount: 0,
        sessions: [],
      },
    ]

    const view = render(
      <div>
        <button ref={anchorRef} type="button">
          Alpha
          <ProjectSelectorBadge summary={{ pendingCount: 12, runningCount: 2, unreadCount: 0 }} />
        </button>
        <ProjectFocusPreviewMenu
          open
          anchorRef={anchorRef}
          workspaceCapability="available"
          groups={groupsWithActive}
          onSelectProject={onSelectProject}
          onSelectSession={onSelectSession}
          onQuickApproval={onQuickApproval}
          onCreateProject={vi.fn()}
          onOpenProjectManagement={vi.fn()}
          onDismiss={onDismiss}
        />
      </div>,
    )

    expect(screen.getByText('9+')).toBeTruthy()
    // 主菜单仅展示工作区与运行汇总，不直接内嵌具体会话卡片。
    expect(screen.getByText('1 待确认')).toBeTruthy()
    expect(screen.getByText('1 运行中')).toBeTruthy()
    expect(screen.getByText('1 出错')).toBeTruthy()
    expect(screen.queryByText('数据库迁移')).toBeNull()

    // 悬停无活跃会话的工作区不会弹出右侧浮层。
    const quietRow = screen.getByRole('menuitemradio', { name: /Quiet/ })
    fireEvent.mouseEnter(quietRow)
    expect(screen.queryByRole('menu', { name: /活跃会话详情/ })).toBeNull()

    // 悬停包含活跃会话的工作区时，在右侧展开次级详情浮层。
    const alphaRow = screen.getByRole('menuitemradio', { name: /Alpha/ })
    fireEvent.mouseEnter(alphaRow)
    const flyout = screen.getByRole('menu', { name: 'Alpha 活跃会话详情' })
    expect(flyout).toBeTruthy()
    expect(alphaRow.getAttribute('data-flyout-open')).toBe('true')
    expect(screen.getByText('数据库迁移')).toBeTruthy()
    expect(screen.getByText('待审批：bash')).toBeTruthy()

    // 就地审批支持键盘 menuitem 遍历且不关闭主菜单或右侧浮层，也不误触发会话跳转。
    const sessionRow = screen.getByRole('menuitem', { name: /数据库迁移/ })
    const rejectItem = screen.getByRole('menuitem', { name: '拒绝' })
    const allowItem = screen.getByRole('menuitem', { name: '允许本次' })
    sessionRow.focus()
    fireEvent.keyDown(flyout, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rejectItem)
    fireEvent.keyDown(flyout, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(allowItem)

    fireEvent.click(allowItem)
    await waitFor(() => {
      expect(onQuickApproval).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'native', sessionId: 's1', interactionKey: 'k1' }),
        'allow-once',
      )
    })
    expect(onDismiss).not.toHaveBeenCalled()
    expect(onSelectSession).not.toHaveBeenCalled()
    expect(screen.getByRole('menu', { name: 'Alpha 活跃会话详情' })).toBeTruthy()

    // 在右侧浮层内按左方向键可收起浮层并把焦点还回对应工作区行，按右方向键再次打开。
    fireEvent.keyDown(flyout, { key: 'ArrowLeft' })
    expect(screen.queryByRole('menu', { name: 'Alpha 活跃会话详情' })).toBeNull()
    expect(document.activeElement).toBe(alphaRow)

    fireEvent.keyDown(alphaRow, { key: 'ArrowRight' })
    expect(screen.getByRole('menu', { name: 'Alpha 活跃会话详情' })).toBeTruthy()

    // 点击右侧浮层里的会话行直达对应会话并关闭菜单。
    fireEvent.click(screen.getByText('数据库迁移'))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(onSelectSession).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'session', sessionId: 's1' }),
    )

    // 当活跃会话全部结束后，右侧浮层自动收起、清除陈旧状态并将焦点归还工作区行，且后续会话重新活跃时不会凭旧状态突然抢焦。
    const reopenedFlyout = screen.getByRole('menu', { name: 'Alpha 活跃会话详情' })
    screen.getByRole('menuitem', { name: '拒绝' }).focus()
    expect(reopenedFlyout.contains(document.activeElement)).toBe(true)
    view.rerender(
      <div>
        <button ref={anchorRef} type="button">
          Alpha
          <ProjectSelectorBadge summary={{ pendingCount: 0, runningCount: 0, unreadCount: 0 }} />
        </button>
        <ProjectFocusPreviewMenu
          open
          anchorRef={anchorRef}
          workspaceCapability="available"
          groups={[
            {
              ...groupsWithActive[0]!,
              pendingCount: 0,
              runningCount: 0,
              errorCount: 0,
              sessions: [],
            },
            groupsWithActive[1]!,
          ]}
          onSelectProject={onSelectProject}
          onSelectSession={onSelectSession}
          onQuickApproval={onQuickApproval}
          onCreateProject={vi.fn()}
          onOpenProjectManagement={vi.fn()}
          onDismiss={onDismiss}
        />
      </div>,
    )
    expect(screen.queryByRole('menu', { name: 'Alpha 活跃会话详情' })).toBeNull()
    expect(document.activeElement).toBe(alphaRow)
    view.rerender(
      <div>
        <button ref={anchorRef} type="button">
          Alpha
          <ProjectSelectorBadge summary={{ pendingCount: 1, runningCount: 1, unreadCount: 0 }} />
        </button>
        <ProjectFocusPreviewMenu
          open
          anchorRef={anchorRef}
          workspaceCapability="available"
          groups={groupsWithActive}
          onSelectProject={onSelectProject}
          onSelectSession={onSelectSession}
          onQuickApproval={onQuickApproval}
          onCreateProject={vi.fn()}
          onOpenProjectManagement={vi.fn()}
          onDismiss={onDismiss}
        />
      </div>,
    )
    expect(screen.queryByRole('menu', { name: 'Alpha 活跃会话详情' })).toBeNull()
  })

  it('在项目选择器内支持按排序规则展示、拖拽与 Alt+方向键手动调序且不关闭菜单', () => {
    const anchorRef = createRef<HTMLButtonElement>()
    const onReorderProjects = vi.fn()
    const onOpenProjectManagement = vi.fn()
    const onDismiss = vi.fn()
    const groups = [
      {
        projectId: 'project:work',
        name: 'Work',
        subtitle: '工作空间',
        isWork: true,
        active: false,
        pendingCount: 0,
        runningCount: 0,
        errorCount: 0,
        unreadCount: 0,
        sessions: [],
      },
      {
        projectId: 'proj-a',
        name: 'Alpha',
        subtitle: '/work/alpha',
        isWork: false,
        active: true,
        pendingCount: 0,
        runningCount: 0,
        errorCount: 0,
        unreadCount: 0,
        sessions: [],
      },
      {
        projectId: 'proj-b',
        name: 'Beta',
        subtitle: '/work/beta',
        isWork: false,
        active: false,
        pendingCount: 0,
        runningCount: 0,
        errorCount: 0,
        unreadCount: 0,
        sessions: [],
      },
      {
        projectId: 'proj-c',
        name: 'Gamma',
        subtitle: '/work/gamma',
        isWork: false,
        active: false,
        pendingCount: 0,
        runningCount: 0,
        errorCount: 0,
        unreadCount: 0,
        sessions: [],
      },
    ]

    render(
      <div>
        <button ref={anchorRef} type="button">
          Alpha
        </button>
        <ProjectFocusPreviewMenu
          open
          anchorRef={anchorRef}
          workspaceCapability="available"
          sortMode="recent"
          groups={groups}
          onSelectProject={vi.fn()}
          onSelectSession={vi.fn()}
          onQuickApproval={vi.fn(async () => undefined)}
          onReorderProjects={onReorderProjects}
          onCreateProject={vi.fn()}
          onOpenProjectManagement={onOpenProjectManagement}
          onDismiss={onDismiss}
        />
      </div>,
    )

    const alphaRow = screen.getByRole('menuitemradio', { name: /Alpha/ })
    const gammaRow = screen.getByRole('menuitemradio', { name: /Gamma/ })
    expect(gammaRow.getAttribute('draggable')).toBe('true')
    expect(screen.getByRole('menuitem', { name: /Work/ }).getAttribute('draggable')).toBe('false')

    vi.spyOn(alphaRow, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 140,
      left: 0,
      right: 200,
      width: 200,
      height: 40,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    })

    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() }
    fireEvent.dragStart(gammaRow, { dataTransfer })
    fireEvent.dragOver(alphaRow, { clientY: 105, dataTransfer })
    fireEvent.drop(alphaRow, { clientY: 105, dataTransfer })

    expect(onReorderProjects).toHaveBeenCalledWith(['proj-c', 'proj-a', 'proj-b'])
    expect(onDismiss).not.toHaveBeenCalled()

    // Alt + 上方向键可将当前聚焦项目上移一位
    onReorderProjects.mockClear()
    gammaRow.focus()
    fireEvent.keyDown(gammaRow, { key: 'ArrowUp', altKey: true })
    expect(onReorderProjects).toHaveBeenCalledWith(['proj-a', 'proj-c', 'proj-b'])

    // 点击标题栏排序规则按钮可直达项目管理设置页
    const sortButton = screen.getByRole('button', { name: /当前排序规则：最近操作/ })
    fireEvent.click(sortButton)
    expect(onOpenProjectManagement).toHaveBeenCalledTimes(1)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})
