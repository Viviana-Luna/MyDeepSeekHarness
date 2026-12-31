// @vitest-environment jsdom
/**
 * 渲染进程项目脚本面板与混合 `.mydsh` 状态容器测试。
 * 验证结构化脚本与 `.mydsh/scripts/` 独立脚本的区分展示、打开脚本文件、仅重排结构化脚本、
 * 切换项目自动切换脚本列表，以及 `.mydsh` 文件变更事件触发热刷新。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopProjectTaskDefinition } from '../src/shared/project-tasks.ts'
import { ProjectTasksPanel } from '../src/renderer/src/features/project-tasks/ProjectTasksPanel.tsx'
import {
  ProjectTasksProvider,
  useProjectTasks,
} from '../src/renderer/src/features/project-tasks/ProjectTasksProvider.tsx'

const workspaceMock = vi.hoisted(() => ({
  snapshot: {
    selectedProjectId: 'project:a' as string | null,
    selectedSessionId: null as string | null,
    activeView: 'files',
    informationCollapsed: false,
    projects: [
      {
        id: 'project:a',
        name: '项目甲',
        cwd: '/repo/a',
        projectAccessId: 'access-a',
        source: 'workspace' as const,
        sessionCount: 0,
        lastActivity: 0,
      },
      {
        id: 'project:b',
        name: '项目乙',
        cwd: '/repo/b',
        projectAccessId: 'access-b',
        source: 'workspace' as const,
        sessionCount: 0,
        lastActivity: 0,
      },
    ],
    workProject: null,
    sessions: [],
  },
  store: {
    setView: vi.fn(),
  },
  openFile: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => workspaceMock.snapshot,
  useWorkspaceStore: () => workspaceMock.store,
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useOptionalProjectWorkspace: () => ({ openFile: workspaceMock.openFile }),
}))

function LaunchProbe() {
  const { launchRequest } = useProjectTasks()
  return <output data-testid="launch-probe">{launchRequest?.taskId ?? ''}</output>
}

afterEach(() => {
  cleanup()
  delete window.dshDesktop
  workspaceMock.snapshot.selectedProjectId = 'project:a'
  workspaceMock.store.setView.mockReset()
  workspaceMock.openFile.mockReset()
})

function stubDialogShowModal(this: HTMLDialogElement) {
  this.open = true
}

function stubDialogClose(this: HTMLDialogElement) {
  this.open = false
}

describe('ProjectTasksPanel 混合脚本列表与项目跟随', () => {
  it('区分结构化脚本与 .mydsh/scripts/ 文件脚本，重排仅包含结构化脚本并支持打开脚本文件', async () => {
    const configTaskA: DesktopProjectTaskDefinition = {
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'access-a',
      name: '启动服务',
      executable: 'pnpm',
      args: ['dev'],
      cwd: '',
      env: {},
      allowConcurrent: false,
      source: 'config',
    }
    const configTaskB: DesktopProjectTaskDefinition = {
      id: '22222222-2222-4222-8222-222222222222',
      projectId: 'access-a',
      name: '跑测试',
      executable: 'pnpm',
      args: ['test'],
      cwd: '',
      env: {},
      allowConcurrent: false,
      source: 'config',
    }
    const fileTask: DesktopProjectTaskDefinition = {
      id: '33333333-3333-5333-8333-333333333333',
      projectId: 'access-a',
      name: 'deploy.ps1',
      executable: 'pwsh',
      args: ['-File', '.mydsh/scripts/deploy.ps1'],
      cwd: '',
      env: {},
      allowConcurrent: false,
      source: 'file',
      scriptPath: '.mydsh/scripts/deploy.ps1',
    }

    const list = vi.fn().mockResolvedValue([configTaskA, configTaskB, fileTask])
    const reorder = vi.fn().mockResolvedValue(undefined)
    window.dshDesktop = {
      projectTasks: {
        list,
        save: vi.fn(),
        remove: vi.fn(),
        reorder,
        onEvent: vi.fn(() => () => {}),
      },
    } as never

    render(
      <ProjectTasksProvider>
        <ProjectTasksPanel />
        <LaunchProbe />
      </ProjectTasksProvider>,
    )

    expect(await screen.findByText('deploy.ps1')).toBeTruthy()
    const fileRow = document.querySelector('[data-task-name="deploy.ps1"]')
    expect(fileRow?.getAttribute('data-task-source')).toBe('file')
    expect(fileRow?.textContent).toContain('文件')
    expect(screen.queryByRole('button', { name: '编辑 deploy.ps1' })).toBeNull()
    expect(screen.queryByRole('button', { name: '删除 deploy.ps1' })).toBeNull()

    // 下移第一个结构化脚本时，reorder 载荷仅包含两个结构化脚本，不会混入独立文件脚本。
    fireEvent.click(screen.getByRole('button', { name: '下移 启动服务' }))
    await waitFor(() => {
      expect(reorder).toHaveBeenCalledWith('access-a', [configTaskB.id, configTaskA.id])
    })

    // 点击文件脚本的打开按钮在文件视图打开对应脚本文件。
    fireEvent.click(screen.getByRole('button', { name: '打开脚本文件 deploy.ps1' }))
    expect(workspaceMock.store.setView).toHaveBeenCalledWith('files')
    expect(workspaceMock.openFile).toHaveBeenCalledWith('.mydsh/scripts/deploy.ps1')

    // 点击文件脚本的运行按钮向终端派发运行请求并切至终端视图。
    fireEvent.click(screen.getByRole('button', { name: '在终端运行 deploy.ps1' }))
    expect(screen.getByTestId('launch-probe').textContent).toBe(fileTask.id)
    expect(workspaceMock.store.setView).toHaveBeenCalledWith('terminal')
  })

  it('切换项目时自动切换对应脚本，并在收到 .mydsh 文件变更事件时自动刷新', async () => {
    let projectEventListener: ((event: unknown) => void) | undefined
    const list = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa',
          projectId: 'access-a',
          name: 'alpha.sh',
          executable: 'sh',
          args: ['.mydsh/scripts/alpha.sh'],
          cwd: '',
          env: {},
          allowConcurrent: false,
          source: 'file',
          scriptPath: '.mydsh/scripts/alpha.sh',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa',
          projectId: 'access-a',
          name: 'alpha.sh',
          executable: 'sh',
          args: ['.mydsh/scripts/alpha.sh'],
          cwd: '',
          env: {},
          allowConcurrent: false,
          source: 'file',
          scriptPath: '.mydsh/scripts/alpha.sh',
        },
        {
          id: 'bbbbbbbb-bbbb-5bbb-8bbb-bbbbbbbbbbbb',
          projectId: 'access-a',
          name: 'beta.mjs',
          executable: 'node',
          args: ['.mydsh/scripts/beta.mjs'],
          cwd: '',
          env: {},
          allowConcurrent: false,
          source: 'file',
          scriptPath: '.mydsh/scripts/beta.mjs',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'cccccccc-cccc-5ccc-8ccc-cccccccccccc',
          projectId: 'access-b',
          name: 'project-b.ps1',
          executable: 'pwsh',
          args: ['-File', '.mydsh/scripts/project-b.ps1'],
          cwd: '',
          env: {},
          allowConcurrent: false,
          source: 'file',
          scriptPath: '.mydsh/scripts/project-b.ps1',
        },
      ])

    window.dshDesktop = {
      projectTasks: {
        list,
        save: vi.fn(),
        remove: vi.fn(),
        reorder: vi.fn(),
        onEvent: vi.fn(() => () => {}),
      },
      projects: {
        list: vi.fn(),
        call: vi.fn(),
        onEvent: vi.fn(listener => {
          projectEventListener = listener
          return () => {
            projectEventListener = undefined
          }
        }),
      },
    } as never

    const view = render(
      <ProjectTasksProvider>
        <ProjectTasksPanel />
      </ProjectTasksProvider>,
    )

    expect(await screen.findByText('alpha.sh')).toBeTruthy()

    // 收到 .mydsh/scripts/ 新增文件事件后自动重刷列表。
    await act(async () => {
      projectEventListener?.({
        type: 'files-changed',
        projectId: 'access-a',
        paths: ['.mydsh/scripts/beta.mjs'],
        overflow: false,
        reason: 'watcher',
        timestamp: Date.now(),
      })
    })
    expect(await screen.findByText('beta.mjs')).toBeTruthy()

    // 切换选中项目后自动展示目标项目的脚本。
    workspaceMock.snapshot.selectedProjectId = 'project:b'
    view.rerender(
      <ProjectTasksProvider>
        <ProjectTasksPanel />
      </ProjectTasksProvider>,
    )
    expect(await screen.findByText('project-b.ps1')).toBeTruthy()
    expect(screen.queryByText('alpha.sh')).toBeNull()
  })

  it('删除脚本透传 projectId，二次提交清除旧前端校验错以暴露服务端报错，且切换项目自动关闭编辑器', async () => {
    HTMLDialogElement.prototype.showModal = stubDialogShowModal
    HTMLDialogElement.prototype.close = stubDialogClose
    const remove = vi.fn().mockResolvedValue(undefined)
    const save = vi.fn().mockRejectedValue(new Error('后端写入权限不足'))
    const list = vi.fn().mockResolvedValue([
      {
        id: '11111111-1111-4111-8111-111111111111',
        projectId: 'access-a',
        name: '启动开发',
        executable: 'pnpm',
        args: ['dev'],
        cwd: '',
        env: {},
        allowConcurrent: false,
        source: 'config',
      },
    ])
    window.dshDesktop = {
      projectTasks: {
        list,
        save,
        remove,
        reorder: vi.fn(),
        onEvent: vi.fn(() => () => {}),
      },
      projects: {
        list: vi.fn(),
        call: vi.fn(),
        onEvent: vi.fn(() => () => {}),
      },
    } as never

    const view = render(
      <ProjectTasksProvider>
        <ProjectTasksPanel />
      </ProjectTasksProvider>,
    )

    expect(await screen.findByText('启动开发')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除 启动开发' }))
    await waitFor(() => {
      expect(remove).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', 'access-a')
    })

    // 打开新建编辑器 -> 先制造前端环境变量校验错 -> 修正后提交命中服务端报错 -> 必须显示最新服务端报错而非旧前端报错。
    fireEvent.click(screen.getByRole('button', { name: '新建脚本' }))
    const dialog = document.querySelector('dialog')!
    expect(dialog.open).toBe(true)
    const inputs = dialog.querySelectorAll('input, textarea')
    fireEvent.change(inputs[0]!, { target: { value: '构建' } })
    fireEvent.change(inputs[1]!, { target: { value: 'pnpm' } })
    fireEvent.change(inputs[4]!, { target: { value: 'BAD_ENV_LINE' } })
    fireEvent.click(screen.getByRole('button', { name: '保存脚本' }))
    expect(await screen.findByText(/必须使用 KEY=VALUE 格式/u)).toBeTruthy()

    fireEvent.change(inputs[4]!, { target: { value: 'NODE_ENV=production' } })
    fireEvent.click(screen.getByRole('button', { name: '保存脚本' }))
    expect(await screen.findByText('后端写入权限不足')).toBeTruthy()
    expect(screen.queryByText(/必须使用 KEY=VALUE 格式/u)).toBeNull()

    // 切换项目后自动关闭打开中的脚本编辑器。
    workspaceMock.snapshot.selectedProjectId = 'project:b'
    view.rerender(
      <ProjectTasksProvider>
        <ProjectTasksPanel />
      </ProjectTasksProvider>,
    )
    await waitFor(() => {
      expect(dialog.open).toBe(false)
    })
  })
})
