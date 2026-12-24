// @vitest-environment jsdom
/**
 * 项目选择器会话预览模型、微徽标、展开预览菜单与应用内双通道通知栈回归测试：
 * - 验证 `buildProjectPreviewModel` 聚合 Work 空间与代码项目的原生/ACP 会话、按优先级排序并计算全局徽标；
 * - 验证 `isViewingNotificationTarget` 与 `shouldSendOsNotification` 免打扰与系统通知路由策略；
 * - 验证 `InAppNotificationStack` 渲染、跳转导航与就地「允许本次 / 拒绝」审批动作；
 * - 验证 `ProjectSelectorBadge` 与 `ProjectFocusPreviewMenu` 渲染内嵌会话、点击跳转与快捷审批。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSummary } from '../src/renderer/src/domain/project.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'
import type { AcpLiveSessionMeta } from '../src/renderer/src/features/acp/acp-session-store.ts'
import {
  InAppNotificationStack,
  type InAppNotificationItem,
} from '../src/renderer/src/features/notifications/InAppNotificationStack.tsx'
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

describe('InAppNotificationStack 与 ProjectFocusPreviewMenu 交互行为', () => {
  it('应用内通知浮层支持点击直达、关闭与就地「允许本次 / 拒绝」审批', () => {
    const onNavigate = vi.fn()
    const onDismiss = vi.fn()
    const onQuickApproval = vi.fn()
    const items: InAppNotificationItem[] = [
      {
        id: 'approval:s1:k1',
        tone: 'approval',
        title: '待提权审批：bash',
        body: '重构任务 · 执行脚本',
        spaceName: 'Alpha',
        target: { kind: 'session', sessionId: 's1', projectId: 'proj-alpha' },
        quickApproval: {
          kind: 'native',
          sessionId: 's1',
          interactionKey: 'k1',
          toolName: 'bash',
        },
        createdAt: 1000,
      },
    ]

    render(
      <InAppNotificationStack
        items={items}
        busyApprovalId={null}
        onNavigate={onNavigate}
        onDismiss={onDismiss}
        onQuickApproval={onQuickApproval}
      />,
    )

    expect(screen.getByText('待提权审批：bash')).toBeTruthy()
    expect(screen.getByText('Alpha')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '允许本次' }))
    expect(onQuickApproval).toHaveBeenCalledWith(items[0], 'allow-once')

    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
    expect(onQuickApproval).toHaveBeenCalledWith(items[0], 'reject')

    fireEvent.click(screen.getByRole('button', { name: '前往查看' }))
    expect(onNavigate).toHaveBeenCalledWith(items[0]!.target, items[0]!.id)

    fireEvent.click(screen.getByRole('button', { name: '关闭通知' }))
    expect(onDismiss).toHaveBeenCalledWith(items[0]!.id)
  })

  it('项目选择器微徽标显示计数与点态，展开面板支持内嵌会话直达与就地审批', async () => {
    const anchorRef = createRef<HTMLButtonElement>()
    const onSelectProject = vi.fn()
    const onSelectSession = vi.fn()
    const onQuickApproval = vi.fn(async () => undefined)
    const onDismiss = vi.fn()

    render(
      <div>
        <button ref={anchorRef} type="button">
          Alpha
          <ProjectSelectorBadge summary={{ pendingCount: 12, runningCount: 2, unreadCount: 0 }} />
        </button>
        <ProjectFocusPreviewMenu
          open
          anchorRef={anchorRef}
          workspaceCapability="available"
          groups={[
            {
              projectId: 'proj-alpha',
              name: 'Alpha',
              subtitle: 'E:/Projects/Alpha',
              isWork: false,
              active: true,
              pendingCount: 1,
              runningCount: 0,
              unreadCount: 0,
              sessions: [
                {
                  key: 'session:s1',
                  kind: 'session',
                  sessionId: 's1',
                  projectId: 'proj-alpha',
                  title: '数据库迁移',
                  statusKind: 'approval',
                  phaseSummary: '待审批：bash',
                  updatedAt: 2000,
                  quickApproval: {
                    kind: 'native',
                    sessionId: 's1',
                    interactionKey: 'k1',
                    toolName: 'bash',
                  },
                },
              ],
            },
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

    expect(screen.getByText('9+')).toBeTruthy()
    expect(screen.getByText('数据库迁移')).toBeTruthy()
    expect(screen.getByText('待审批：bash')).toBeTruthy()

    // 就地审批不关闭预览菜单，也不误触发会话跳转。
    fireEvent.click(screen.getByRole('button', { name: '允许本次' }))
    await waitFor(() => {
      expect(onQuickApproval).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'native', sessionId: 's1', interactionKey: 'k1' }),
        'allow-once',
      )
    })
    expect(onDismiss).not.toHaveBeenCalled()
    expect(onSelectSession).not.toHaveBeenCalled()

    // 点击会话行直达对应会话并关闭菜单。
    fireEvent.click(screen.getByText('数据库迁移'))
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(onSelectSession).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'session', sessionId: 's1' }),
    )
  })
})
