// @vitest-environment jsdom
/**
 * 设置中心「项目管理」页排序规则与手动调序交互测试：
 * 验证排序规则下拉更新桌面设置、按最近操作优先排列列表，以及拖拽与 Alt+方向键手动调序。
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSummary } from '../src/renderer/src/domain/project.ts'
import type { DesktopProjectSortMode } from '../src/shared/projects.ts'

const mockState = vi.hoisted(() => ({
  snapshot: {
    workspaceCapability: 'available' as const,
    projects: [] as ProjectSummary[],
    sessions: [],
    unreadSessionIds: [],
    awaitingResponseSessionIds: [],
    pendingInteractionsBySession: {},
    archivedSessions: [],
    archivedSessionIds: [],
    projectActivityTimestamps: {} as Record<string, number>,
    projectManualOrder: [] as string[],
    settingsFocusProjectId: null,
    error: null,
    settings: { projectSortMode: 'recent' as DesktopProjectSortMode },
  },
  store: {
    refreshSessions: vi.fn(async () => undefined),
    clearSettingsTarget: vi.fn(),
    updateSettings: vi.fn(async () => undefined),
    reorderProjectsByIds: vi.fn(async () => true),
    pickProjectDirectory: vi.fn(async () => null),
    resolveDroppedDirectories: vi.fn(async () => null),
    createManagedProject: vi.fn(async () => null),
    updateManagedProject: vi.fn(async () => null),
    deleteManagedProject: vi.fn(async () => null),
  },
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => mockState.snapshot,
  useWorkspaceStore: () => mockState.store,
}))

vi.mock('../src/renderer/src/features/acp/AcpProvider.tsx', () => ({
  useOptionalAcp: () => null,
  useOptionalAcpLiveSessionsMeta: () => [],
}))

vi.mock('../src/renderer/src/features/notifications/DesktopNotificationsProvider.tsx', () => ({
  useOptionalNativeSessionActivities: () => ({}),
}))

import { ComposerWorkspaceMenuContent } from '../src/renderer/src/features/composer/ComposerWorkspaceMenuContent.tsx'
import { ProjectsSettings } from '../src/renderer/src/features/settings/ProjectsSettings.tsx'

function projectItem(id: string, name: string, latestSessionActivity = 0): ProjectSummary {
  return {
    id,
    managedProjectId: id,
    source: 'workspace',
    workspaceId: `ws-${id}`,
    name,
    cwd: `/workspace/${id}`,
    displayPath: `/workspace/${id}`,
    sessionIds: [],
    sessionCount: latestSessionActivity > 0 ? 1 : 0,
    lastActivity: latestSessionActivity,
    latestSessionActivity,
    createdAt: 0,
  }
}

beforeEach(() => {
  // jsdom 未实现原生 Popover Top Layer，显式展开 [popover][data-open] 供 GlassSelect 角色查询命中。
  const style = document.createElement('style')
  style.dataset.testPopover = 'true'
  style.textContent = '[popover][data-open]{display:block!important;}'
  document.head.appendChild(style)
})

afterEach(() => {
  cleanup()
  document.head.querySelector('style[data-test-popover="true"]')?.remove()
  vi.clearAllMocks()
})

describe('ProjectsSettings 排序规则与拖拽调序', () => {
  it('按最近操作优先排列项目列表，支持在设置中切换排序规则并通过拖拽与键盘调序', async () => {
    mockState.snapshot.settings = { projectSortMode: 'recent' }
    mockState.snapshot.projects = [
      projectItem('p-idle', 'Idle', 0),
      projectItem('p-older', 'Older', 1_000),
      projectItem('p-latest', 'Latest', 5_000),
    ]
    mockState.snapshot.projectActivityTimestamps = {}

    render(<ProjectsSettings />)

    // 默认 recent 模式下：Latest -> Older -> Idle（未操作排最后）
    const rows = Array.from(document.querySelectorAll<HTMLLIElement>('.settings-project-row'))
    expect(rows.map(row => row.dataset.projectId)).toEqual(['p-latest', 'p-older', 'p-idle'])

    // 切换排序规则为按名称排序
    const select = screen.getByRole('combobox', { name: '项目排序规则' })
    select.focus()
    fireEvent.keyDown(select, { key: 'ArrowDown', keyCode: 40 })
    const listbox = await screen.findByRole('listbox')
    fireEvent.click(within(listbox).getByRole('option', { name: '按名称排序（A–Z）' }))
    expect(mockState.store.updateSettings).toHaveBeenCalledWith({ projectSortMode: 'name' })

    // 拖拽 Idle 到 Latest 之前
    const latestRow = rows[0]!
    const idleRow = rows[2]!
    vi.spyOn(latestRow, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 54,
      left: 0,
      right: 400,
      width: 400,
      height: 54,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() }
    fireEvent.dragStart(idleRow, { dataTransfer })
    fireEvent.dragOver(latestRow, { clientY: 10, dataTransfer })
    fireEvent.drop(latestRow, { clientY: 10, dataTransfer })
    expect(mockState.store.reorderProjectsByIds).toHaveBeenCalledWith([
      'p-idle',
      'p-latest',
      'p-older',
    ])

    // Alt + 下方向键将首位项目下移一位
    mockState.store.reorderProjectsByIds.mockClear()
    fireEvent.keyDown(latestRow, { key: 'ArrowDown', altKey: true })
    expect(mockState.store.reorderProjectsByIds).toHaveBeenCalledWith([
      'p-older',
      'p-latest',
      'p-idle',
    ])

    // 从行内编辑按钮按下指针后触发在 <li> 上的 dragStart，应拦截拖拽避免误触排序
    const editButton = within(latestRow).getByRole('button', { name: '编辑项目: Latest' })
    fireEvent.pointerDown(editButton)
    const dragStartEvent = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStartEvent, 'dataTransfer', { value: dataTransfer })
    latestRow.dispatchEvent(dragStartEvent)
    expect(dragStartEvent.defaultPrevented).toBe(true)
  })

  it('工作区菜单行从关闭组按钮按下指针后触发 dragStart 应拦截排序，从主区域拖拽则放行', () => {
    const projectA = projectItem('p-alpha', 'AlphaProject', 200)
    const projectB = projectItem('p-beta', 'BetaProject', 100)
    const onReorderProjects = vi.fn()
    render(
      <ComposerWorkspaceMenuContent
        open
        entries={[
          {
            id: projectA.id,
            name: projectA.name,
            detail: projectA.displayPath,
            project: projectA,
            group: {
              id: projectA.id,
              name: projectA.name,
              tabs: [
                {
                  kind: 'session',
                  id: 'session-a',
                  projectId: projectA.id,
                  title: '会话 A',
                  description: projectA.displayPath,
                  active: true,
                  running: false,
                  unread: false,
                  select: vi.fn(),
                  close: vi.fn(),
                },
              ],
            },
            isSelected: true,
            running: false,
            unreadCount: 0,
          },
          {
            id: projectB.id,
            name: projectB.name,
            detail: projectB.displayPath,
            project: projectB,
            group: undefined,
            isSelected: false,
            running: false,
            unreadCount: 0,
          },
        ]}
        canCreateWorkspace
        showCloseGroup
        onSelect={vi.fn()}
        onReorderProjects={onReorderProjects}
        onCloseGroup={vi.fn()}
        onCreate={vi.fn()}
        onOpenProjectManagement={vi.fn()}
      />,
    )

    const closeButton = document.querySelector<HTMLButtonElement>('.session-group-close')
    expect(closeButton).not.toBeNull()
    const row = closeButton!.closest<HTMLElement>('[data-reorderable="true"]')
    expect(row).not.toBeNull()

    fireEvent.pointerDown(closeButton!)
    const blockedDragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(blockedDragStart, 'dataTransfer', {
      value: { effectAllowed: '', dropEffect: '', setData: vi.fn() },
    })
    row!.dispatchEvent(blockedDragStart)
    expect(blockedDragStart.defaultPrevented).toBe(true)

    fireEvent.pointerUp(closeButton!)
    const optionButton = row!.querySelector<HTMLButtonElement>('[role="menuitemradio"]')
    expect(optionButton).not.toBeNull()
    fireEvent.pointerDown(optionButton!)
    const allowedDragStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(allowedDragStart, 'dataTransfer', {
      value: { effectAllowed: '', dropEffect: '', setData: vi.fn() },
    })
    row!.dispatchEvent(allowedDragStart)
    expect(allowedDragStart.defaultPrevented).toBe(false)
    expect(onReorderProjects).not.toHaveBeenCalled()
  })
})
