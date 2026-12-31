// @vitest-environment jsdom

/**
 * 验证右侧浮岛顶栏的新建浏览器标签页、新建终端标签页与收起按钮交互及禁用态同步。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Info } from 'lucide-react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IslandContribution } from '../src/renderer/src/plugins/registry.ts'

const mocks = vi.hoisted(() => ({
  snapshot: {
    selectedProjectId: 'proj-1',
    workProject: null as { id: string; projectAccessId?: string } | null,
    projects: [{ id: 'proj-1', projectAccessId: 'access-1' }] as {
      id: string
      projectAccessId?: string
    }[],
  },
  selectRightIsland: vi.fn(),
  toggleInformation: vi.fn(),
  setView: vi.fn(),
  openBrowser: vi.fn(),
  selectTerminalProject: vi.fn(),
  createTerminal: vi.fn(),
  browserTabs: [] as { id: string }[],
  terminalTabs: [] as { id: string }[],
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => mocks.snapshot,
  useWorkspaceStore: () => ({
    selectRightIsland: mocks.selectRightIsland,
    toggleInformation: mocks.toggleInformation,
    setView: mocks.setView,
    selectedProject: () =>
      mocks.snapshot.projects.find(item => item.id === mocks.snapshot.selectedProjectId),
  }),
}))

vi.mock('../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx', () => ({
  useWorkspaceTabs: () => ({
    openBrowser: mocks.openBrowser,
    selectTerminalProject: mocks.selectTerminalProject,
    browserTabs: mocks.browserTabs,
    terminalGroups: [
      {
        projectAccessId: 'access-1',
        tabs: mocks.terminalTabs,
        create: mocks.createTerminal,
      },
    ],
  }),
}))

import { RightIslandTabs } from '../src/renderer/src/pages/workspace/components/rightpanel/index.tsx'

afterEach(() => {
  cleanup()
  mocks.selectRightIsland.mockReset()
  mocks.toggleInformation.mockReset()
  mocks.setView.mockReset()
  mocks.openBrowser.mockReset()
  mocks.selectTerminalProject.mockReset()
  mocks.createTerminal.mockReset()
  mocks.browserTabs = []
  mocks.terminalTabs = []
  mocks.snapshot.projects = [{ id: 'proj-1', projectAccessId: 'access-1' }]
})

const SAMPLE_ISLAND: IslandContribution = {
  id: 'session-info',
  label: '会话概览',
  icon: Info,
  component: () => null,
  placements: ['right'],
  scope: 'session',
}

describe('右侧浮岛顶栏快捷新建按钮', () => {
  it('点击快捷按钮可分别新建浏览器标签页与终端标签页，且不再渲染右上角减号收起键', () => {
    render(
      <RightIslandTabs
        islands={[SAMPLE_ISLAND]}
        activeIsland={SAMPLE_ISLAND}
        mainIslandId="conversation"
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '新建浏览器标签页' }))
    fireEvent.click(screen.getByRole('button', { name: '新建终端标签页' }))

    expect(screen.queryByRole('button', { name: '收起右侧栏目' })).toBeNull()
    expect(mocks.openBrowser).toHaveBeenCalledWith('proj-1')
    expect(mocks.selectTerminalProject).toHaveBeenCalledWith('access-1')
    expect(mocks.createTerminal).toHaveBeenCalledTimes(1)
    expect(mocks.setView).toHaveBeenNthCalledWith(1, 'browser')
    expect(mocks.setView).toHaveBeenNthCalledWith(2, 'terminal')
    expect(mocks.toggleInformation).not.toHaveBeenCalled()
  })

  it('无可用终端工作区或达到浏览器上限时正确同步禁用态', () => {
    mocks.snapshot.projects = []
    mocks.browserTabs = Array.from({ length: 12 }, (_, index) => ({ id: `b-${String(index)}` }))
    render(
      <RightIslandTabs
        islands={[SAMPLE_ISLAND]}
        activeIsland={SAMPLE_ISLAND}
        mainIslandId="conversation"
      />,
    )

    expect(
      (screen.getByRole('button', { name: '新建浏览器标签页' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '新建终端标签页' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })
})
