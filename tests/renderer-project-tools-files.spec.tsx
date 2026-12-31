// @vitest-environment jsdom
/**
 * 项目文件树、内容搜索与 Quick Open 单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖项目内容搜索查询保活、Cmd+P 索引快速打开、文件图标注册表、树项高亮与双击固定、
 * 空目录提示与内置浏览器预览打开，以及目录热更新期间滚动位置不被覆盖的稳定性契约。
 * 每次用例结束后回收 DOM、`window.dshDesktop` 与模块 mock。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { describeFileIcon } from '../src/renderer/src/features/files/file-icon-registry.ts'
import { FileLeftPanel } from '../src/renderer/src/pages/workspace/components/leftpanel/file-leftpanel/index.tsx'
import { buildFileTreeWorkspace } from './renderer-project-tools-fixtures.ts'

const filePanelMocks = vi.hoisted(() => ({
  useProjectWorkspace: vi.fn(),
  useWorkspaceTabs: vi.fn<() => unknown>(() => null),
  selectedProject: vi.fn(() => undefined as { id: string; projectAccessId?: string } | undefined),
  setView: vi.fn(),
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: filePanelMocks.useProjectWorkspace,
  useOptionalProjectWorkspace: () => null,
}))

vi.mock('../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx', () => ({
  useWorkspaceTabs: filePanelMocks.useWorkspaceTabs,
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => ({
    selectedProject: filePanelMocks.selectedProject,
    setView: filePanelMocks.setView,
  }),
}))

afterEach(() => {
  cleanup()
  delete window.dshDesktop
  delete document.documentElement.dataset.platform
  filePanelMocks.useProjectWorkspace.mockReset()
  filePanelMocks.useWorkspaceTabs.mockReset().mockReturnValue(null)
  filePanelMocks.selectedProject.mockReset().mockReturnValue(undefined)
  filePanelMocks.setView.mockReset()
})

describe('项目内容搜索与 Quick Open', () => {
  it('工作区刷新期间保留内容搜索输入并展示匹配条目，关闭后卸载搜索框', async () => {
    const searchContent = vi.fn().mockResolvedValue({
      items: [{ relativePath: 'src/main.ts', line: 2, column: 4, preview: '中文注释' }],
      hasMore: false,
    })
    const workspace = buildFileTreeWorkspace({ searchContent })
    filePanelMocks.useProjectWorkspace.mockReturnValue(workspace)

    const view = render(<FileLeftPanel />)
    fireEvent.click(screen.getByRole('button', { name: /搜索项目内容/u }))
    const input = (await screen.findByRole('searchbox')) as HTMLInputElement
    fireEvent.change(input, { target: { value: '中文注释' } })

    filePanelMocks.useProjectWorkspace.mockReturnValue({ ...workspace, loading: true })
    view.rerender(<FileLeftPanel />)
    expect(input.value).toBe('中文注释')

    await waitFor(() => {
      expect(searchContent).toHaveBeenCalledWith('中文注释', false)
    })
    expect(await screen.findByText('中文注释', { selector: 'code' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '关闭项目内容搜索' }))
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('macOS 下通过 Cmd+P 打开 Quick Open，输入过滤后回车打开文件并关闭弹窗', async () => {
    const user = userEvent.setup()
    const queryFiles = vi.fn().mockResolvedValue({
      items: [{ relativePath: 'src/main.ts', name: 'main.ts', directory: 'src' }],
      hasMore: false,
    })
    const openFile = vi.fn().mockResolvedValue(undefined)
    filePanelMocks.useProjectWorkspace.mockReturnValue(
      buildFileTreeWorkspace({
        fileIndexStatus: { phase: 'ready', fileCount: 1 },
        queryFiles,
        openFile,
      }),
    )

    document.documentElement.dataset.platform = 'darwin'
    render(<FileLeftPanel />)
    fireEvent.keyDown(document, { key: 'p', metaKey: true })

    const input = await screen.findByRole('combobox', { name: '文件名或相对路径' })
    await user.type(input, 'main')
    await waitFor(() => {
      expect(queryFiles).toHaveBeenLastCalledWith('main')
    })
    expect(await screen.findByRole('option', { name: /main\.ts/u })).toBeTruthy()

    await user.keyboard('{Enter}')
    expect(openFile).toHaveBeenCalledWith('src/main.ts')
    expect(screen.queryByRole('dialog', { name: '快速打开文件' })).toBeNull()
  })
})

describe('项目文件树图标、浏览器预览与滚动稳定', () => {
  it('图标注册表准确分类常见目录、前端语言和敏感配置，并对未知扩展名稳定回退', () => {
    expect(describeFileIcon({ name: 'src', relativePath: 'src', kind: 'directory' })).toMatchObject(
      { icon: 'folder-source', tone: 'source', label: '源代码文件夹' },
    )
    expect(
      describeFileIcon({ name: 'tests', relativePath: 'tests', kind: 'directory' }),
    ).toMatchObject({ icon: 'folder-test', tone: 'test' })
    expect(
      describeFileIcon({ name: 'secrets', relativePath: 'secrets', kind: 'directory' }),
    ).toMatchObject({ icon: 'folder-sensitive', tone: 'sensitive' })
    expect(
      describeFileIcon({
        name: 'ConversationView.tsx',
        relativePath: 'src/ConversationView.tsx',
        kind: 'file',
      }),
    ).toMatchObject({ icon: 'react', label: 'React TypeScript 文件' })
    expect(
      describeFileIcon({ name: '.env.local', relativePath: '.env.local', kind: 'file' }),
    ).toMatchObject({ icon: 'lock', tone: 'sensitive', glyph: 'ENV' })
    expect(
      describeFileIcon({
        name: 'artifact.unknown',
        relativePath: 'artifact.unknown',
        kind: 'file',
      }),
    ).toEqual({ icon: 'file', tone: 'muted', label: '文件' })
  })

  it('保留选中态、路径 tooltip 与类型图标，并支持双击固定打开文件', () => {
    const openPinnedFile = vi.fn()
    filePanelMocks.useProjectWorkspace.mockReturnValue(
      buildFileTreeWorkspace({
        directories: {
          '': {
            relativePath: '',
            truncated: false,
            entries: [{ name: 'src', relativePath: 'src', kind: 'directory' }],
          },
          src: {
            relativePath: 'src',
            truncated: false,
            entries: [
              {
                name: 'ConversationView.tsx',
                relativePath: 'src/ConversationView.tsx',
                kind: 'file',
              },
            ],
          },
        },
        expandedDirectories: new Set(['', 'src']),
        selectedFile: { relativePath: 'src/ConversationView.tsx' },
        fileIndexStatus: { phase: 'ready', fileCount: 1 },
        openPinnedFile,
      }),
    )

    const { container } = render(<FileLeftPanel />)
    const folderIcon = container.querySelector('[data-icon="folder-source"]')
    const selectedRow = container.querySelector('.tree-row.is-selected')
    expect(folderIcon?.getAttribute('data-tone')).toBe('source')
    expect(selectedRow?.getAttribute('title')).toBe('src/ConversationView.tsx')
    expect(selectedRow?.getAttribute('aria-current')).toBe('page')
    expect(selectedRow?.querySelector('[data-icon="react"] svg')).toBeTruthy()
    if (!selectedRow) throw new Error('预期存在选中的文件树行')

    fireEvent.doubleClick(selectedRow)
    expect(openPinnedFile).toHaveBeenCalledWith('src/ConversationView.tsx')
  })

  it('空目录展示友好空态，HTML 支持悬浮与右键内置浏览器预览，PDF 单击直开浏览器', async () => {
    const openFile = vi.fn().mockResolvedValue(undefined)
    const openBrowserFile = vi.fn().mockResolvedValue(true)
    window.dshDesktop = { browser: { request: vi.fn(), onChanged: vi.fn(() => () => {}) } } as never
    filePanelMocks.selectedProject.mockReturnValue({
      id: 'project:demo',
      projectAccessId: '0123456789abcdef01234567',
    })
    filePanelMocks.useWorkspaceTabs.mockReturnValue({ openBrowserFile })
    filePanelMocks.useProjectWorkspace.mockReturnValue(buildFileTreeWorkspace({ openFile }))

    const view = render(<FileLeftPanel />)
    expect(screen.getByText('当前项目目录为空。')).toBeTruthy()

    filePanelMocks.useProjectWorkspace.mockReturnValue(
      buildFileTreeWorkspace({
        directories: {
          '': {
            relativePath: '',
            truncated: false,
            entries: [
              { name: 'index.html', relativePath: 'index.html', kind: 'file' },
              { name: 'manual.pdf', relativePath: 'manual.pdf', kind: 'file' },
            ],
          },
        },
        fileIndexStatus: { phase: 'ready', fileCount: 2 },
        openFile,
      }),
    )
    view.rerender(<FileLeftPanel />)

    fireEvent.click(screen.getByRole('button', { name: '在内置浏览器中打开 index.html' }))
    await waitFor(() => {
      expect(openBrowserFile).toHaveBeenCalledWith({
        projectId: 'project:demo',
        projectAccessId: '0123456789abcdef01234567',
        relativePath: 'index.html',
      })
      expect(filePanelMocks.setView).toHaveBeenCalledWith('browser')
    })

    fireEvent.click(screen.getByRole('button', { name: 'manual.pdf，文件' }))
    await waitFor(() => {
      expect(openBrowserFile).toHaveBeenLastCalledWith({
        projectId: 'project:demo',
        projectAccessId: '0123456789abcdef01234567',
        relativePath: 'manual.pdf',
      })
    })
    expect(openFile).not.toHaveBeenCalled()

    const htmlRow = screen.getByRole('button', { name: 'index.html，HTML 文件' })
    fireEvent.contextMenu(htmlRow)
    fireEvent.click(await screen.findByRole('menuitem', { name: '在内置浏览器中打开' }))
    await waitFor(() => {
      expect(openBrowserFile).toHaveBeenCalledTimes(3)
    })
  })

  it('目录热更新不回拽用户滚动位置，仅在显式恢复版本号递增时单向回放 scrollTop', () => {
    const updateTreeScroll = vi.fn()
    const baseWorkspace = buildFileTreeWorkspace({
      directories: {
        '': {
          relativePath: '',
          truncated: false,
          entries: [
            { name: 'README.md', relativePath: 'README.md', kind: 'file' as const, size: 12 },
          ],
        },
      },
      fileIndexStatus: { phase: 'ready', fileCount: 1 },
      treeScrollTop: 28,
      treeScrollRestoreRevision: 1,
      updateTreeScroll,
    })
    filePanelMocks.useProjectWorkspace.mockReturnValue(baseWorkspace)

    const view = render(<FileLeftPanel />)
    const list = document.querySelector<HTMLUListElement>('.file-tree')!
    expect(list.scrollTop).toBe(28)

    list.scrollTop = 56
    fireEvent.scroll(list)
    expect(updateTreeScroll).toHaveBeenCalledWith(0, 56)

    // 模拟未递增恢复版本的目录热刷新，确保 DOM 滚动位不被旧快照覆写。
    filePanelMocks.useProjectWorkspace.mockReturnValue({
      ...baseWorkspace,
      directories: { '': { ...baseWorkspace.directories[''] } },
      treeScrollTop: 28,
      treeScrollRestoreRevision: 1,
    })
    view.rerender(<FileLeftPanel />)
    expect(list.scrollTop).toBe(56)

    filePanelMocks.useProjectWorkspace.mockReturnValue({
      ...baseWorkspace,
      treeScrollTop: 112,
      treeScrollRestoreRevision: 2,
    })
    view.rerender(<FileLeftPanel />)
    expect(list.scrollTop).toBe(112)
  })
})
