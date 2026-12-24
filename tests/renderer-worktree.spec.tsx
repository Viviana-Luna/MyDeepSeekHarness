/**
 * Git Worktree 前端弹窗交互单测：
 * 验证新建 Worktree 默认路径预览、新建分支提交参数，以及移除含未提交改动 Worktree 时的二次保护门禁。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorktreeCreateDialog } from '../src/renderer/src/features/worktrees/WorktreeCreateDialog.tsx'
import { WorktreeRemoveDialog } from '../src/renderer/src/features/worktrees/WorktreeRemoveDialog.tsx'

afterEach(() => {
  cleanup()
})

describe('WorktreeCreateDialog 与 WorktreeRemoveDialog', () => {
  it('支持实时预览默认 Worktree 目录并提交新建分支与立即开会话参数', async () => {
    const onSubmit = vi.fn(async () => undefined)
    render(
      <WorktreeCreateDialog
        open
        projectName="MyDSH"
        currentBranch="main"
        defaultBaseDir={'C:\\Users\\demo\\.mydsh\\worktrees\\MyDSH'}
        branches={['main', 'develop']}
        busy={false}
        defaultOpenSession
        onCancel={vi.fn()}
        onSubmit={onSubmit}
      />,
    )

    const branchInput = screen.getByLabelText('新分支名称')
    fireEvent.change(branchInput, { target: { value: 'feat/git-wt' } })
    expect(
      screen.getByText(/C:\\Users\\demo\\\.mydsh\\worktrees\\MyDSH\\feat-git-wt/u),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /创建 Worktree/u }))
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({
        mode: 'new-branch',
        branch: 'feat/git-wt',
        baseRef: 'main',
        openSession: true,
      })
    })
  })

  it('检测到未提交改动时锁定移除按钮，勾选强制确认后才放行 force=true', async () => {
    const onConfirm = vi.fn(async () => undefined)
    render(
      <WorktreeRemoveDialog
        target={{
          path: 'C:\\Users\\demo\\.mydsh\\worktrees\\MyDSH\\feat-dirty',
          branch: 'feat/dirty',
          head: 'abcd1234',
          isMain: false,
          dirty: true,
          dirtyCount: 3,
          locked: false,
          prunable: false,
          attachedToProject: true,
        }}
        busy={false}
        dirtyWarning={{ dirtyCount: 3 }}
        error={null}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    )

    const confirmButton = screen.getByRole('button', { name: /强制移除 Worktree/u })
    expect((confirmButton as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByLabelText(/我已确认丢弃该 Worktree 中的未提交改动/u))
    expect((confirmButton as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(confirmButton)
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(true)
    })
  })
})
