// @vitest-environment jsdom

/**
 * 会话运行态环形加载指示器单测：验证侧栏原生/置顶/ACP 会话行在运行与空闲态之间的图标切换、
 * 静态绿点移除以及多实例并发渲染时的 SVG 渐变标识隔离。
 * 运行在 Vitest jsdom 环境；无外部副作用。
 */

import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectSummary } from '../src/renderer/src/domain/project.ts'
import type { SessionSummary } from '../src/renderer/src/domain/session.ts'
import { ProjectSessionNavigation } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'
import { SessionRunningIndicator } from '../src/renderer/src/shared/ui/SessionRunningIndicator.tsx'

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
]

const idleSessions: readonly SessionSummary[] = [
  {
    sessionId: 'a-1',
    title: '甲项目置顶会话',
    cwd: '/work/a',
    updatedAt: 300,
    running: false,
    blank: false,
  },
  {
    sessionId: 'a-2',
    title: '甲项目普通会话',
    cwd: '/work/a',
    updatedAt: 250,
    running: false,
    blank: false,
  },
]

afterEach(cleanup)

describe('会话运行态环形加载指示器', () => {
  it('独立组件支持自定义尺寸与无障碍标签，且渐变 ID 不包含非法字符', () => {
    render(<SessionRunningIndicator size={12} label="其他工作区进行中" />)
    const svg = screen.getByRole('img', { name: '其他工作区进行中' })
    expect(svg.getAttribute('width')).toBe('12')
    expect(svg.getAttribute('height')).toBe('12')
    expect(svg.getAttribute('data-running-indicator')).toBe('true')
    const gradient = svg.querySelector('linearGradient')
    expect(gradient?.id).toMatch(/^session-running-arc-[a-zA-Z0-9_-]+$/u)
    const arc = svg.querySelector('path')
    expect(arc?.getAttribute('stroke')).toBe(`url(#${gradient?.id ?? ''})`)
  })

  it('侧栏原生、置顶与 ACP 运行中会话统一展示旋转环且渐变标识互不冲突，结束后恢复原状', async () => {
    const runningSessions: readonly SessionSummary[] = [
      { ...idleSessions[0]!, running: true },
      { ...idleSessions[1]!, running: true },
    ]
    const view = render(
      <ProjectSessionNavigation
        projects={projects}
        sessions={runningSessions}
        selectedProjectId={null}
        selectedSessionId="a-1"
        initialized
        loadingSessions={false}
        pinnedSessionIds={['a-1']}
        acpEnabled
        acpLiveSessions={[
          {
            id: 'acp-live-1',
            remoteSessionId: 'remote-1',
            profileId: 'builtin-antigravity',
            profileName: 'Antigravity',
            projectId: 'project-a',
            cwd: '/work/a',
            title: 'ACP 运行中会话',
            status: 'running',
            running: true,
            unread: false,
            updatedAt: 350,
          },
          {
            id: 'acp-live-2',
            remoteSessionId: 'remote-2',
            profileId: 'builtin-antigravity',
            profileName: 'Antigravity',
            projectId: 'project-a',
            cwd: '/work/a',
            title: 'ACP 未读空闲会话',
            status: 'idle',
            running: false,
            unread: true,
            updatedAt: 280,
          },
        ]}
        onSelectSession={() => {}}
      />,
    )

    await waitFor(() => {
      const toggle = document.querySelector('[data-project-toggle="project-a"]')
      expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    })

    // 侧栏不再渲染静态绿点。
    expect(document.querySelector('.session-running-dot')).toBeNull()

    const pinnedRow = within(screen.getByRole('group', { name: '置顶聊天' })).getByRole('button', {
      name: /甲项目置顶会话/u,
    })
    expect(within(pinnedRow).getByRole('img', { name: '进行中' })).toBeTruthy()
    expect(pinnedRow.querySelector('.session-row__leading-icon')).toBeNull()

    const projectGroup = screen.getByRole('group', { name: '甲项目的会话' })
    const nativeRow = within(projectGroup).getByRole('button', { name: /甲项目普通会话/u })
    expect(within(nativeRow).getByRole('img', { name: '进行中' })).toBeTruthy()

    const acpRunningRow = projectGroup.querySelector<HTMLElement>(
      '[data-acp-entry="live:acp-live-1"] .session-row',
    )
    expect(acpRunningRow).toBeTruthy()
    expect(within(acpRunningRow!).getByRole('img', { name: '进行中' })).toBeTruthy()

    const acpUnreadRow = projectGroup.querySelector<HTMLElement>(
      '[data-acp-entry="live:acp-live-2"] .session-row',
    )
    expect(acpUnreadRow).toBeTruthy()
    expect(within(acpUnreadRow!).queryByRole('img', { name: '进行中' })).toBeNull()
    expect(acpUnreadRow!.querySelector('.acp-dot--accent')).toBeTruthy()

    // 并发渲染多个运行环时，各自的 SVG linearGradient ID 必须唯一，避免单条卸载后连带失效。
    const gradientIds = [
      ...document.querySelectorAll('[data-running-indicator="true"] linearGradient'),
    ].map(node => node.id)
    expect(gradientIds).toHaveLength(3)
    expect(new Set(gradientIds).size).toBe(3)

    // 运行结束后撤除运行环，置顶会话恢复前置对话图标。
    view.rerender(
      <ProjectSessionNavigation
        projects={projects}
        sessions={idleSessions}
        selectedProjectId={null}
        selectedSessionId="a-1"
        initialized
        loadingSessions={false}
        pinnedSessionIds={['a-1']}
        acpEnabled
        acpLiveSessions={[
          {
            id: 'acp-live-1',
            remoteSessionId: 'remote-1',
            profileId: 'builtin-antigravity',
            profileName: 'Antigravity',
            projectId: 'project-a',
            cwd: '/work/a',
            title: 'ACP 运行中会话',
            status: 'idle',
            running: false,
            unread: false,
            updatedAt: 350,
          },
        ]}
        onSelectSession={() => {}}
      />,
    )
    expect(document.querySelectorAll('[data-running-indicator="true"]')).toHaveLength(0)
    expect(
      within(screen.getByRole('group', { name: '置顶聊天' }))
        .getByRole('button', { name: /甲项目置顶会话/u })
        .querySelector('.session-row__leading-icon'),
    ).toBeTruthy()
  })
})
