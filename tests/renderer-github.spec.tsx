/**
 * GitHub PR 审阅主视图前端交互单测：
 * 验证 PR 文件 Diff、CI Checks 失败日志展示、Review 表单提交，以及一键拉取到新 Worktree 与交给 Agent 审阅/修复 CI。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitHubPrDetailView } from '../src/renderer/src/features/github/GitHubPrDetailView.tsx'
import { GitHubSettingsPage } from '../src/renderer/src/features/github/GitHubSettingsPage.tsx'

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
})

describe('GitHubPrDetailView 审阅与工作流联动', () => {
  it('支持切换文件 Diff / CI Checks 失败日志、提交 Review，并触发 Worktree 与 Agent 联动', async () => {
    const onCheckoutWorktree = vi.fn()
    const onDispatchReview = vi.fn()
    const onDispatchFixCi = vi.fn()
    const onSubmitReview = vi.fn(async () => true)

    render(
      <GitHubPrDetailView
        detail={{
          summary: {
            number: 88,
            title: 'feat: add github panel',
            state: 'open',
            draft: false,
            author: 'rainy',
            headRef: 'feat/github',
            baseRef: 'main',
            headSha: 'abc1234',
            updatedAt: '2026-12-24T12:00:00Z',
            htmlUrl: 'https://github.com/org/repo/pull/88',
            labels: ['feature'],
            commentsCount: 1,
          },
          body: '新增 GitHub 面板与受控工具。',
          additions: 120,
          deletions: 8,
          changedFiles: 1,
          files: [
            {
              filename: 'src/shared/github.ts',
              status: 'added',
              additions: 120,
              deletions: 8,
              patch: '+export const DESKTOP_GITHUB_CHANNELS = {}',
            },
          ],
          reviews: [],
          comments: [],
        }}
        checks={{
          headSha: 'abc1234',
          overall: 'failure',
          runs: [
            {
              id: 101,
              name: 'vitest / unit',
              status: 'completed',
              conclusion: 'failure',
              failureLog: 'FAIL tests/demo.spec.ts: expected 1 to be 2',
            },
          ],
        }}
        busy={false}
        onCheckoutWorktree={onCheckoutWorktree}
        onDispatchReview={onDispatchReview}
        onDispatchFixCi={onDispatchFixCi}
        onSubmitReview={onSubmitReview}
      />,
    )

    // 验证一键工作流按钮
    fireEvent.click(screen.getByRole('button', { name: /拉取 PR 到新 Worktree/u }))
    expect(onCheckoutWorktree).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: /交给 Agent 审阅/u }))
    expect(onDispatchReview).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: /交给 Agent 修复失败 CI/u }))
    expect(onDispatchFixCi).toHaveBeenCalledOnce()

    // 提交 Review 评论（使用 my-liquid-glass-ui GlassSelect 组合框）
    fireEvent.change(screen.getByLabelText('Review 意见'), { target: { value: '实现很干净' } })
    const reviewSelect = screen.getByRole('combobox', { name: 'Review 结论' })
    reviewSelect.focus()
    fireEvent.keyDown(reviewSelect, { key: 'ArrowDown', keyCode: 40 })
    const reviewListbox = await screen.findByRole('listbox')
    fireEvent.click(within(reviewListbox).getByRole('option', { name: 'Approve（通过）' }))
    fireEvent.click(screen.getByRole('button', { name: '提交 Review' }))
    await waitFor(() => {
      expect(onSubmitReview).toHaveBeenCalledWith('APPROVE', '实现很干净')
    })

    // 切换至文件 Diff 与 CI Checks 查看失败日志（SettingsTabs 渲染分段单选按钮）
    fireEvent.click(screen.getByRole('radio', { name: /文件 Diff/u }))
    expect(screen.getByText(/DESKTOP_GITHUB_CHANNELS/u)).toBeTruthy()

    fireEvent.click(screen.getByRole('radio', { name: /CI Checks/u }))
    expect(screen.getByText(/FAIL tests\/demo\.spec\.ts/u)).toBeTruthy()
  })

  it('GitHub 设置页使用统一设置中心表单组件，不渲染原生 select', () => {
    const { container } = render(<GitHubSettingsPage />)
    expect(screen.getByRole('heading', { name: 'GitHub 协作' })).toBeTruthy()
    expect(screen.getByLabelText('GitHub 主机域名')).toBeTruthy()
    expect(screen.getByLabelText('GitHub Personal Access Token')).toBeTruthy()
    expect(container.querySelector('select')).toBeNull()
  })
})
