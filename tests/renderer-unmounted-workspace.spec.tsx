/**
 * 0 路径空挂载工作区前端交互与归属隔离测试：
 * - 验证 `ProjectEditorModal` 支持无路径创建（需命名）以及将已有项目卸载到 0 路径；
 * - 验证 `deriveWorkspaceSpaces` 与 `groupArchivedSessionsByProject` 将 0 路径工作区会话与 Work 严格隔离。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { groupArchivedSessionsByProject } from '../src/renderer/src/domain/archived-sessions.ts'
import {
  deriveWorkspaceSpaces,
  WORK_PROJECT_ID,
  type ProjectSummary,
} from '../src/renderer/src/domain/project.ts'
import { ProjectEditorModal } from '../src/renderer/src/features/projects/ProjectEditorModal.tsx'

afterEach(() => {
  cleanup()
})

const SINGLE_PATH_PROJECT: ProjectSummary = {
  source: 'workspace',
  id: 'proj-myhoney',
  managedProjectId: 'proj-myhoney',
  workspaceId: 'ws-web',
  name: 'MyHoney',
  cwd: '/Users/luna/project/MyHoney-web',
  activeCwd: '/Users/luna/project/MyHoney-web',
  displayPath: '~/project/MyHoney-web',
  paths: [
    {
      cwd: '/Users/luna/project/MyHoney-web',
      displayPath: '~/project/MyHoney-web',
      name: 'MyHoney-web',
      workspaceId: 'ws-web',
      isPrimary: true,
    },
  ],
  sessionIds: ['sess-1'],
  sessionCount: 1,
  lastActivity: 1_760_000_000_000,
}

describe('0 路径空挂载工作区前端行为与归属隔离', () => {
  it('ProjectEditorModal 允许创建 0 路径空工作区，也允许把已有项目卸载为 0 路径', async () => {
    const onSubmit = vi.fn(async () => undefined)
    const onCancel = vi.fn()
    const { rerender } = render(
      <ProjectEditorModal
        mode="create"
        project={null}
        onPickDirectory={vi.fn(async () => null)}
        onCancel={onCancel}
        onSubmit={onSubmit}
      />,
    )

    const createBtn = screen.getByRole('button', { name: '创建项目' }) as HTMLButtonElement
    expect(createBtn.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '零路径工作区' } })
    expect(createBtn.disabled).toBe(false)
    fireEvent.click(createBtn)
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({ name: '零路径工作区', paths: [] })
    })

    onSubmit.mockClear()
    rerender(
      <ProjectEditorModal
        mode="edit"
        project={SINGLE_PATH_PROJECT}
        onPickDirectory={vi.fn(async () => null)}
        onCancel={onCancel}
        onSubmit={onSubmit}
      />,
    )
    const removeBtn = screen.getByRole('button', { name: '移除路径 MyHoney-web' })
    expect((removeBtn as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(removeBtn)
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({
        projectId: SINGLE_PATH_PROJECT.id,
        name: 'MyHoney',
        paths: [],
      })
    })
  })

  it('停靠在 ~/.mydsh/work 的 0 路径工作区会话与归档记录绝不混入 Work', () => {
    const workPath = '/Users/luna/.mydsh/work'
    const spaces = deriveWorkspaceSpaces({
      sessions: [
        {
          sessionId: 'sess-empty-ws',
          title: '空工作区对话',
          cwd: workPath,
          running: false,
          blank: false,
          updatedAt: 2000,
        },
        {
          sessionId: 'sess-work-own',
          title: 'Work 自己的对话',
          cwd: workPath,
          running: false,
          blank: false,
          updatedAt: 1000,
        },
      ],
      workspaces: [
        {
          workspaceId: 'ws-work',
          path: workPath,
          title: 'Work',
          sessionIds: ['sess-empty-ws', 'sess-work-own'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      managedProjects: [
        {
          id: 'proj-empty',
          name: '零路径工作区',
          paths: [],
          sessionIds: ['sess-empty-ws'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      workWorkspacePath: workPath,
    })
    expect(spaces.projects[0]?.displayPath).toBe('未挂载本地路径')
    expect(spaces.projects[0]?.paths).toEqual([])
    expect(spaces.projects[0]?.sessionIds).toEqual(['sess-empty-ws'])
    expect(spaces.workProject.id).toBe(WORK_PROJECT_ID)
    expect(spaces.workProject.sessionIds).toEqual(['sess-work-own'])

    const archivedGroups = groupArchivedSessionsByProject({
      archivedSessionIds: ['sess-empty-ws', 'sess-work-own'],
      archivedSessions: [
        {
          sessionId: 'sess-empty-ws',
          title: '空工作区归档',
          cwd: workPath,
          running: false,
          blank: false,
          updatedAt: 2000,
        },
        {
          sessionId: 'sess-work-own',
          title: 'Work 归档',
          cwd: workPath,
          running: false,
          blank: false,
          updatedAt: 1000,
        },
      ],
      projects: spaces.projects,
      workProject: spaces.workProject,
      workspaces: [],
    })
    expect(archivedGroups.map(group => [group.id, group.sessions.map(s => s.sessionId)])).toEqual([
      ['proj-empty', ['sess-empty-ws']],
      [WORK_PROJECT_ID, ['sess-work-own']],
    ])
  })
})
