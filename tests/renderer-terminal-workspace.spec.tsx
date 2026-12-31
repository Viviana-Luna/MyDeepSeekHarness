// @vitest-environment jsdom
/**
 * 当前项目终端工作台单元测试（运行在 Vitest jsdom 环境）：
 * 校验 `TerminalWorkspace` 跟随工作区当前项目切换、保活各项目终端组 DOM 节点、
 * 将项目任务启动请求精确分发至目标项目组，以及右栏协同切回主区行为。
 * 每个用例结束后由 `cleanup` 与 `beforeEach` 重置测试替身状态。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface TaskLaunchFixture {
  readonly key: number
  readonly projectId: string
  readonly projectName: string
  readonly taskId: string
  readonly name: string
  readonly allowConcurrent: boolean
}

const workspaceState = vi.hoisted(() => ({
  snapshot: {
    projects: [
      { id: '界面项目-1', projectAccessId: '项目-1', name: '甲项目' },
      { id: '界面项目-2', projectAccessId: '项目-2', name: '乙项目' },
    ],
    selectedProjectId: '界面项目-1',
  },
  launchRequest: null as TaskLaunchFixture | null,
  consumeLaunchRequest: vi.fn(),
  captureIntent: vi.fn(() => ({ sessionId: '会话-1', rightSelectionRevision: 0 })),
  presentCollaboration: vi.fn(),
  selectProject: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => workspaceState.snapshot,
  useWorkspaceStore: () => ({
    selectedProject: () =>
      workspaceState.snapshot.projects.find(
        item => item.id === workspaceState.snapshot.selectedProjectId,
      ),
    captureIslandCollaborationIntent: workspaceState.captureIntent,
    presentIslandCollaboration: workspaceState.presentCollaboration,
    selectProject: workspaceState.selectProject,
  }),
}))

vi.mock('../src/renderer/src/features/project-tasks/ProjectTasksProvider.tsx', () => ({
  useProjectTasks: () => ({
    launchRequest: workspaceState.launchRequest,
    consumeLaunchRequest: workspaceState.consumeLaunchRequest,
  }),
}))

vi.mock('../src/renderer/src/features/terminal/TerminalView.tsx', () => ({
  TerminalView: ({
    projectId,
    visible,
    launchRequest,
    onOpenInMain,
  }: {
    projectId: string
    visible: boolean
    launchRequest: { key: number } | null
    onOpenInMain?: () => void
  }) => (
    <div
      data-testid={`终端组-${projectId}`}
      data-visible={String(visible)}
      data-request={launchRequest?.key ?? ''}
      hidden={!visible}
    >
      {onOpenInMain ? <button onClick={onOpenInMain}>在主区打开终端</button> : null}
    </div>
  ),
}))

import { TerminalWorkspace } from '../src/renderer/src/features/terminal/TerminalWorkspace.tsx'

beforeEach(() => {
  workspaceState.snapshot.selectedProjectId = '界面项目-1'
  workspaceState.launchRequest = null
  workspaceState.consumeLaunchRequest.mockReset()
  workspaceState.presentCollaboration.mockReset()
  workspaceState.selectProject.mockReset()
})

afterEach(cleanup)

describe('当前项目终端工作台', () => {
  it('按当前项目保活各项目终端组、按目标路由任务请求，并支持右栏协同切回主区', async () => {
    const view = render(<TerminalWorkspace placement="main" visibility="foreground" />)
    await waitFor(() => {
      expect(screen.getByTestId('终端组-项目-1').dataset.visible).toBe('true')
    })
    const initialGroupNode = screen.getByTestId('终端组-项目-1')
    expect(screen.queryByRole('tablist', { name: '终端项目' })).toBeNull()

    workspaceState.snapshot.selectedProjectId = '界面项目-2'
    view.rerender(<TerminalWorkspace placement="main" visibility="foreground" />)
    await waitFor(() => {
      expect(screen.getByTestId('终端组-项目-1')).toBeTruthy()
      expect(screen.getByTestId('终端组-项目-2').dataset.visible).toBe('true')
    })
    expect(screen.getByTestId('终端组-项目-1')).toBe(initialGroupNode)

    workspaceState.snapshot.selectedProjectId = '界面项目-1'
    view.rerender(<TerminalWorkspace placement="main" visibility="foreground" />)
    expect(screen.getByTestId('终端组-项目-1').dataset.visible).toBe('true')
    expect(screen.getByTestId('终端组-项目-2').dataset.visible).toBe('false')
    expect(workspaceState.selectProject).not.toHaveBeenCalled()

    // 针对非当前活跃项目的任务启动请求应投递到对应项目终端组，不强切当前项目。
    workspaceState.launchRequest = {
      key: 7,
      projectId: '项目-2',
      projectName: '乙项目',
      taskId: '任务-1',
      name: '运行任务',
      allowConcurrent: false,
    }
    view.rerender(<TerminalWorkspace placement="main" visibility="foreground" />)
    await waitFor(() => {
      expect(screen.getByTestId('终端组-项目-1').dataset.visible).toBe('true')
      expect(screen.getByTestId('终端组-项目-2').dataset.visible).toBe('false')
      expect(screen.getByTestId('终端组-项目-2').dataset.request).toBe('7')
    })

    view.rerender(<TerminalWorkspace placement="right" visibility="foreground" />)
    fireEvent.click(screen.getByRole('button', { name: '在主区打开终端' }))
    expect(workspaceState.presentCollaboration).toHaveBeenCalledWith(
      { sessionId: '会话-1', rightSelectionRevision: 0 },
      'terminal',
      'main',
    )
  })
})
