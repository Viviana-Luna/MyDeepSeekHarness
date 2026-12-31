// @vitest-environment jsdom
/**
 * Git 图、源代码管理面板与 Diff 自适应布局单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖 Git 分支同步与提交文件扁平列表、部分暂存双组投影与提交/取消全部暂存确认流，
 * 以及并排/行内 Diff 字符级高亮和流体软换行样式契约。
 * 每次用例结束后由 `afterEach` 回收 DOM 与 SourceControlProvider mock。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { ConfigProvider } from 'antd'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChangesLeftPanel } from '../src/renderer/src/features/source-control/ChangesLeftPanel.tsx'
import { GitGraphPanel } from '../src/renderer/src/features/source-control/GitGraphPanel.tsx'
import { SourceControlView } from '../src/renderer/src/features/source-control/SourceControlView.tsx'
import type { GitSummary } from '../src/renderer/src/features/source-control/source-control-types.ts'

const useSourceControlMock = vi.hoisted(() => vi.fn())

vi.mock('../src/renderer/src/features/source-control/SourceControlProvider.tsx', () => ({
  useSourceControl: useSourceControlMock,
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useOptionalProjectWorkspace: () => null,
}))

afterEach(() => {
  cleanup()
  useSourceControlMock.mockReset()
})

describe('Git 图上下文面板', () => {
  it('展示分支、同步计数、双父提交连线与展开后的扁平提交文件列表', async () => {
    const user = userEvent.setup()
    const onSelectCommit = vi.fn()
    const onCloseCommit = vi.fn()
    const onOpenCommitFile = vi.fn()
    const summary: GitSummary = {
      available: true,
      branch: 'dev',
      upstream: 'origin/dev',
      ahead: 2,
      behind: 1,
      files: [],
      additions: 0,
      deletions: 0,
    }
    const baseCommit = {
      hash: '8f31c2a000',
      shortHash: '8f31c2a',
      parents: ['parent-a', 'parent-b'],
      decorations: ['HEAD -> dev'],
      author: 'Luna',
      time: 1,
      subject: '完善 Host 身份校验',
    }

    const { container, rerender } = render(
      <GitGraphPanel
        summary={summary}
        commits={[baseCommit]}
        loading={false}
        error={null}
        selectedCommit={null}
        selectedCommitFile={null}
        onRefresh={() => {}}
        onSelectCommit={onSelectCommit}
        onCloseCommit={onCloseCommit}
        onOpenCommitFile={onOpenCommitFile}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Git 图' })).toBeTruthy()
    expect(screen.getByText('origin/dev')).toBeTruthy()
    expect(screen.getByText('↑ 2 · ↓ 1')).toBeTruthy()
    expect(screen.getByText('完善 Host 身份校验')).toBeTruthy()
    expect(container.querySelector('.git-reference--head')?.textContent).toBe('HEAD')
    expect(container.querySelector('.git-reference--local')?.textContent).toBe('dev')
    expect(container.querySelector('.git-graph-rail')?.getAttribute('data-parent-count')).toBe('2')
    expect(container.querySelectorAll('[data-edge-kind="parent"]')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: /完善 Host 身份校验/u }))
    expect(onSelectCommit).toHaveBeenCalledWith('8f31c2a000')

    const deepDir = 'Ry-console/ruoyi-modules/src/main/java/com/ruoyi/security'
    rerender(
      <GitGraphPanel
        summary={summary}
        commits={[baseCommit]}
        loading={false}
        error={null}
        selectedCommit={{
          ...baseCommit,
          files: [
            { relativePath: 'README.md', status: 'M', additions: 4, deletions: 2, binary: false },
            {
              relativePath: 'src/main/index.ts',
              status: 'A',
              additions: 12,
              deletions: 0,
              binary: false,
            },
            {
              relativePath: `${deepDir}/ThreatDetectionController.java`,
              status: 'M',
              additions: 3,
              deletions: 1,
              binary: false,
            },
          ],
        }}
        selectedCommitFile={null}
        onRefresh={() => {}}
        onSelectCommit={onSelectCommit}
        onCloseCommit={onCloseCommit}
        onOpenCommitFile={onOpenCommitFile}
      />,
    )

    const fileList = screen.getByRole('list', { name: '提交文件' })
    expect(fileList.children).toHaveLength(3)
    expect(fileList.querySelector('ul, [aria-expanded]')).toBeNull()

    const firstFileButton = screen.getByRole('button', { name: '查看提交中的 src/main/index.ts' })
    expect(firstFileButton.querySelector('.git-commit-file-name')?.textContent).toBe('index.ts')
    expect(firstFileButton.querySelector('.git-commit-file-directory')?.textContent).toBe(
      'src/main',
    )
    expect(firstFileButton.getAttribute('title')).toBe('src/main/index.ts')
    firstFileButton.focus()
    await user.keyboard('{Enter}')
    expect(onOpenCommitFile).toHaveBeenCalledWith('8f31c2a000', 'src/main/index.ts')
    expect(document.activeElement).toBe(firstFileButton)

    const deepFileButton = screen.getByRole('button', {
      name: `查看提交中的 ${deepDir}/ThreatDetectionController.java`,
    })
    expect(deepFileButton.querySelector('.git-commit-file-name')?.textContent).toBe(
      'ThreatDetectionController.java',
    )
    expect(deepFileButton.querySelector('.git-commit-file-directory')?.textContent).toBe(deepDir)
    expect(deepFileButton.querySelector('.git-file-status')?.textContent).toBe('M')
    expect(deepFileButton.querySelector('.git-file-status')?.getAttribute('title')).toBe(
      '新增 3 行，删除 1 行',
    )
    deepFileButton.focus()
    await user.keyboard('{Enter}')
    expect(onOpenCommitFile).toHaveBeenLastCalledWith(
      '8f31c2a000',
      `${deepDir}/ThreatDetectionController.java`,
    )

    fireEvent.click(screen.getByRole('button', { name: /完善 Host 身份校验/u }))
    expect(onCloseCommit).toHaveBeenCalledTimes(1)
  })
})

describe('Source Control 暂存与提交面板', () => {
  it('双组展示部分暂存文件，支持折叠、单文件操作、取消全部暂存确认弹窗与本地提交', async () => {
    const openDiff = vi.fn()
    const stageChanges = vi.fn().mockResolvedValue(true)
    const unstageChanges = vi.fn().mockResolvedValue(true)
    const commitStaged = vi.fn().mockResolvedValue(true)
    const revisionHash = `sha256:${'0'.repeat(64)}`

    useSourceControlMock.mockReturnValue({
      ai: { phase: 'normal', enter: vi.fn() },
      gitGraph: [],
      selectedCommit: null,
      gitSummary: {
        available: true,
        branch: 'dev',
        upstream: 'origin/dev',
        ahead: 2,
        behind: 0,
        additions: 5,
        deletions: 3,
        statusRevision: revisionHash,
        files: [
          {
            relativePath: 'src/main.ts',
            indexStatus: 'M',
            workingTreeStatus: 'M',
            staged: true,
            conflict: false,
            additions: 5,
            deletions: 3,
            binary: false,
            stagedAdditions: 2,
            stagedDeletions: 1,
            stagedBinary: false,
            workingAdditions: 3,
            workingDeletions: 2,
            workingBinary: false,
          },
        ],
      },
      loading: false,
      gitMutation: null,
      error: null,
      selectedDiff: { mode: 'staged', relativePath: 'src/main.ts' },
      openDiff,
      stageChanges,
      unstageChanges,
      commitStaged,
    })

    const view = render(<ChangesLeftPanel />, {
      wrapper: ({ children }) => (
        <ConfigProvider theme={{ token: { motion: false } }}>{children}</ConfigProvider>
      ),
    })

    expect(screen.getByText('暂存的更改').parentElement?.textContent).toContain('1')
    expect(screen.getByRole('button', { name: /^更改$/u }).textContent).toContain('1')
    expect(screen.getAllByText('main.ts')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: '暂存的更改' }))
    expect(screen.queryByRole('button', { name: '查看 src/main.ts 的暂存区 Git Diff' })).toBeNull()
    expect(screen.getByRole('button', { name: '查看 src/main.ts 的工作区 Git Diff' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '更改' }))
    expect(screen.queryByRole('button', { name: '查看 src/main.ts 的工作区 Git Diff' })).toBeNull()
    expect(stageChanges).not.toHaveBeenCalled()
    expect(unstageChanges).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '暂存的更改' }))
    fireEvent.click(screen.getByRole('button', { name: '更改' }))
    expect(
      screen
        .getByRole('button', { name: '查看 src/main.ts 的暂存区 Git Diff' })
        .getAttribute('aria-current'),
    ).toBe('true')
    expect(
      screen
        .getByRole('button', { name: '查看 src/main.ts 的工作区 Git Diff' })
        .hasAttribute('aria-current'),
    ).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '查看 src/main.ts 的暂存区 Git Diff' }))
    expect(openDiff).toHaveBeenCalledWith('src/main.ts', 'staged')

    fireEvent.click(screen.getByRole('button', { name: '暂存 src/main.ts' }))
    expect(stageChanges).toHaveBeenCalledWith(['src/main.ts'])

    fireEvent.click(screen.getByRole('button', { name: '取消暂存 src/main.ts' }))
    expect(unstageChanges).toHaveBeenCalledWith(['src/main.ts'])
    unstageChanges.mockClear()

    fireEvent.click(screen.getByRole('button', { name: '取消暂存全部更改' }))
    expect(await screen.findByRole('dialog', { name: '取消全部暂存？' })).toBeTruthy()
    expect(unstageChanges).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '取消全部暂存？' })).toBeNull()
    })
    expect(unstageChanges).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '取消暂存全部更改' }))
    fireEvent.click(await screen.findByRole('button', { name: '确认取消暂存' }))
    await waitFor(() => {
      expect(unstageChanges).toHaveBeenCalledExactlyOnceWith(undefined, revisionHash)
      expect(screen.getByText('已取消全部暂存。工作区文件未改动。')).toBeTruthy()
    })

    const commitInput = screen.getByLabelText('提交消息') as HTMLTextAreaElement
    fireEvent.change(commitInput, { target: { value: '完成 Source Control' } })
    fireEvent.click(screen.getByRole('button', { name: '提交暂存的更改 (1)' }))
    await waitFor(() => {
      expect(commitStaged).toHaveBeenCalledWith('完成 Source Control')
    })
    await waitFor(() => {
      expect(commitInput.value).toBe('')
    })
    expect(screen.getByText('已创建本地 Git 提交。')).toBeTruthy()

    view.rerender(<ChangesLeftPanel showCommitForm={false} />)
    expect(screen.queryByLabelText('提交消息')).toBeNull()
    expect(screen.queryByText('未提交的变更')).toBeNull()
    expect(screen.queryByRole('button', { name: '刷新 Git 状态' })).toBeNull()
    expect(screen.getAllByText('main.ts')).toHaveLength(2)
  })
})

describe('Diff 自适应排版与高亮契约', () => {
  it('并排配对行内字符差异与语法高亮，切换行内视图后保留增删符号', async () => {
    useSourceControlMock.mockReturnValue({
      gitSummary: { available: true },
      selectedCommit: null,
      selectedDiff: {
        relativePath: 'src/main.ts',
        mode: 'staged',
        presentation: 'text',
        truncated: false,
        patch: [
          'diff --git a/src/main.ts b/src/main.ts',
          'index 111..222 100644',
          '--- a/src/main.ts',
          '+++ b/src/main.ts',
          '@@ -1,2 +1,2 @@',
          '---count;',
          '+++count;',
          ' const timeout = 5000;',
          '',
        ].join('\n'),
      },
    })

    const { container } = render(<SourceControlView />)
    expect(container.textContent).not.toContain('diff --git')
    expect(screen.getByText('旧版 · HEAD')).toBeTruthy()
    expect(screen.getByText('新版 · 暂存区')).toBeTruthy()

    const pairRow = container.querySelector('.diff-pair')!
    expect([...pairRow.querySelectorAll('code')].map(node => node.textContent)).toEqual([
      '--count;',
      '++count;',
    ])
    expect(
      [...pairRow.querySelectorAll('.diff-text-change')].map(node => node.textContent),
    ).toEqual(['--', '++'])

    await waitFor(() => {
      expect(container.querySelector('.tok-keyword')).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: '行内' }))
    expect(screen.getByRole('button', { name: '行内' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: '并排' }).getAttribute('aria-pressed')).toBe('false')
    expect(
      container.querySelector('.diff-inline .diff-row--addition .diff-sign')?.textContent,
    ).toBe('+')
    expect(
      container.querySelector('.diff-inline .diff-row--deletion .diff-sign')?.textContent,
    ).toBe('−')
  })

  it('样式表采用等分流体网格与自动软换行，不含硬编码最小宽度撑破容器', () => {
    const stylesheet = readFileSync(
      join(process.cwd(), 'src/renderer/src/features/source-control/source-control.css'),
      'utf8',
    )
    expect(stylesheet).not.toMatch(/minmax\((?:500|560|700|1120)px/)
    expect(stylesheet).not.toContain('min-width: max-content')
    expect(stylesheet).toContain('grid-template-columns: minmax(0, 1fr) minmax(0, 1fr)')
    expect(stylesheet).toContain('white-space: pre-wrap')
    expect(stylesheet).toContain('overflow-wrap: anywhere')
  })
})
