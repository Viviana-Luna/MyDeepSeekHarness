// @vitest-environment jsdom
/**
 * 紧凑视图工具与 Diff 底栏单元测试（运行在 Vitest jsdom 环境）：
 * 校验 `ConversationTools` 纵向键盘导航与可访问性，以及 `SourceControlView` 的底栏布局、
 * 行内/并排切换、来源提示、跨分块行号配对与样式表层叠优先级。
 * 注入到 `document.head` 的测试样式标签在 `finally` 中移除，全局桩在 `afterEach` 中还原。
 */
import { readFileSync } from 'node:fs'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationTools } from '../src/renderer/src/features/conversation/ConversationTools.tsx'
import { SourceControlView } from '../src/renderer/src/features/source-control/SourceControlView.tsx'
import type { GitDiff } from '../src/renderer/src/features/source-control/source-control-types.ts'

vi.mock('../src/renderer/src/features/source-control/SourceControlProvider.tsx', () => ({
  useSourceControl: () => ({ gitSummary: null, selectedDiff: null, selectedCommit: null }),
}))

vi.mock('../src/renderer/src/features/source-control/diff-highlight.ts', () => ({
  highlightDiff: async () => {
    throw new Error('语言高亮暂时不可用')
  },
}))

function buildTextDiff(overrides: Partial<GitDiff> = {}): GitDiff {
  return {
    relativePath: 'demo.ts',
    mode: 'working',
    presentation: 'text',
    truncated: false,
    patch: '@@ -1 +1 @@\n-const before = 1\n+const after = 2\n',
    ...overrides,
  }
}

function mountSourceControlStylesheets(): () => void {
  const styleNode = document.createElement('style')
  const sheetPaths = [
    'src/renderer/src/styles/tokens.css',
    'src/renderer/src/features/source-control/source-control.css',
    'src/renderer/src/styles/view-tools.css',
  ]
  styleNode.textContent = sheetPaths.map(filePath => readFileSync(filePath, 'utf8')).join('\n')
  document.head.append(styleNode)
  return () => styleNode.remove()
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('紧凑视图工具与 Diff 底栏', () => {
  it('会话视图采用纵向 tablist 键盘切换并移动焦点，不渲染冗余的会话预设按钮', () => {
    const onViewChange = vi.fn()
    const view = render(<ConversationTools view="conversation" onViewChange={onViewChange} />)

    expect(screen.getByRole('tablist', { name: '会话视图' }).getAttribute('aria-orientation')).toBe(
      'vertical',
    )
    expect(screen.queryByRole('button', { name: '会话预设' })).toBeNull()

    const conversationTab = screen.getByRole('tab', { name: '对话' })
    const trajectoryTab = screen.getByRole('tab', { name: '轨迹' })

    fireEvent.keyDown(conversationTab, { key: 'ArrowDown' })
    expect(onViewChange).toHaveBeenLastCalledWith('trajectory')
    expect(document.activeElement).toBe(trajectoryTab)

    view.rerender(<ConversationTools view="trajectory" onViewChange={onViewChange} />)
    expect(trajectoryTab.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(trajectoryTab, { key: 'Home' })
    expect(onViewChange).toHaveBeenLastCalledWith('conversation')
    expect(document.activeElement).toBe(conversationTab)
  })

  it('Diff 底栏位于滚动容器之后，支持行内与并排切换、保留截断警告并在二进制文件时隐藏操作条', () => {
    const diff = buildTextDiff({ truncated: true })
    const view = render(<SourceControlView document={diff} />)

    expect(screen.getByLabelText('差异文件路径').textContent).toBe('demo.ts')
    const footer = screen.getByLabelText('差异视图操作')
    expect(footer.tagName).toBe('FOOTER')

    const contentShell = footer.previousElementSibling
    expect(contentShell?.classList.contains('diff-content-shell')).toBe(true)
    expect(contentShell?.classList.contains('content-edge-blur')).toBe(true)
    expect(contentShell?.querySelector('.diff-content')).not.toBeNull()

    const sourcesGroup = screen.getByRole('group', { name: '比较来源' })
    expect(footer.contains(sourcesGroup)).toBe(true)
    expect(sourcesGroup.textContent).toBe('旧版 · 暂存区新版 · 工作区')
    expect(view.container.querySelector('.diff-content .diff-sources')).toBeNull()

    const inlineButton = screen.getByRole('button', { name: '行内' })
    fireEvent.click(inlineButton)
    expect(inlineButton.getAttribute('aria-pressed')).toBe('true')
    expect(footer.contains(sourcesGroup)).toBe(true)
    expect(view.container.querySelector('.diff-inline')?.textContent).toContain('const after = 2')
    expect(screen.getByText(/Diff 超过桌面查看器上限/u).closest('.diff-content')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '并排' }))
    expect(view.container.querySelector('.diff-split')?.textContent).toContain('const before = 1')

    view.rerender(<SourceControlView document={{ ...diff, presentation: 'binary' }} />)
    expect(screen.queryByLabelText('差异视图操作')).toBeNull()
  })

  it('提交与分支评审模式在底栏展示完整来源提示，正文中不重复渲染来源头', () => {
    const commitDiff = buildTextDiff({
      mode: 'commit',
      commitHash: 'abcdef1234567890',
      patch: '@@ -1 +1 @@\n-旧内容\n+新内容\n',
    })
    const view = render(<SourceControlView document={commitDiff} />)
    expect(screen.getByTitle('新版 · abcdef1').closest('footer')).toBeTruthy()

    view.rerender(
      <SourceControlView
        document={{ ...commitDiff, mode: 'review', sources: ['很长的比较起点分支', '目标分支'] }}
      />,
    )
    expect(screen.getByTitle('旧版 · 很长的比较起点分支').closest('footer')).toBeTruthy()
    expect(screen.getByTitle('新版 · 目标分支').closest('footer')).toBeTruthy()
    expect(view.container.querySelector('.diff-content .diff-sources')).toBeNull()
  })

  it('隐藏分块定位行但完整保留真实双栏行号、跨分块配对与文件权限变化提示', () => {
    const multiHunkDiff = buildTextDiff({
      patch: [
        'old mode 100644',
        'new mode 100755',
        '@@ -20,2 +30,1 @@',
        '-旧甲',
        '-旧乙',
        '+新甲',
        '@@ -50,1 +60,2 @@',
        '-旧丙',
        '+新乙',
        '+新丙',
      ].join('\n'),
    })
    const view = render(<SourceControlView document={multiHunkDiff} />)

    expect(screen.queryByText(/旧版第.*新版第/u)).toBeNull()
    expect(view.container.querySelector('.diff-row--hunk')).toBeNull()
    expect(screen.getByText('新增可执行权限')).toBeTruthy()

    const pairRows = [...view.container.querySelectorAll('.diff-pair')]
    expect(pairRows).toHaveLength(4)
    expect(
      pairRows.map(row => row.querySelector('.diff-side:first-child > span')?.textContent),
    ).toEqual(['20', '21', '50', ''])
    expect(
      pairRows.map(row => row.querySelector('.diff-side:last-child > span')?.textContent),
    ).toEqual(['30', '', '60', '61'])

    fireEvent.click(screen.getByRole('button', { name: '行内' }))
    expect(screen.queryByText(/旧版第.*新版第/u)).toBeNull()
    expect(screen.getByText('旧丙')).toBeTruthy()
    expect(screen.getByText('新丙')).toBeTruthy()
  })

  it('公共视图工具样式后加载时不破坏底栏共享分栏网格与垂直居中对齐', () => {
    const unmountStyles = mountSourceControlStylesheets()
    try {
      render(
        <SourceControlView
          document={buildTextDiff({ patch: '@@ -1 +1 @@\n-旧内容\n+新内容\n' })}
        />,
      )
      const footer = screen.getByLabelText('差异视图操作')
      const sourcesGroup = screen.getByRole('group', { name: '比较来源' })
      const layoutToggle = screen.getByRole('group', { name: 'Diff 布局' })

      expect(getComputedStyle(footer).display).toBe('grid')
      expect(getComputedStyle(footer).gridTemplateColumns).toBe('50% minmax(0, 1fr) max-content')
      expect(getComputedStyle(footer).alignItems).toBe('center')
      expect(getComputedStyle(sourcesGroup).gridTemplateColumns).toBe('subgrid')
      expect(getComputedStyle(sourcesGroup).alignItems).toBe('center')
      expect(getComputedStyle(sourcesGroup.children[1]!).paddingLeft).toBe('10px')
      expect(getComputedStyle(layoutToggle).gridColumn).toBe('3')
      expect(getComputedStyle(layoutToggle).alignItems).toBe('center')
    } finally {
      unmountStyles()
    }
  })
})
