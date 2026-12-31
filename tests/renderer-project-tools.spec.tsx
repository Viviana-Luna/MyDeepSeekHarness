// @vitest-environment jsdom
/**
 * 项目运行配置、代码/图片/Markdown 查看器单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖 `package.json` 只读运行配置解析与呈现、图片原始字节查看、代码语法大纲提取、
 * 脏态保存与外部修改冲突解决、底栏状态/鼠标历史导航、Markdown 预览/分屏/源码切换及 HTML 内置浏览器入口。
 * 每次用例结束后通过 `afterEach` 清理 DOM、`window.dshDesktop` 与模块 mock。
 */
import { java } from '@codemirror/lang-java'
import { markdown } from '@codemirror/lang-markdown'
import { EditorState } from '@codemirror/state'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileViewer } from '../src/renderer/src/features/files/FileViewer.tsx'
import { RunConfigurationsPanel } from '../src/renderer/src/features/files/RunConfigurationsPanel.tsx'
import { outlineFromEditorState } from '../src/renderer/src/features/files/code-outline.ts'
import {
  extractMarkdownFrontmatter,
  parseMarkdownCalloutHeader,
  resolveMarkdownRelativePath,
  slugifyMarkdownHeading,
} from '../src/renderer/src/features/files/markdown-preview-utils.ts'
import { parsePackageRunConfigurations } from '../src/renderer/src/features/project-workspace/project-types.ts'
import {
  buildFileViewerWorkspace,
  buildProjectTextFile,
} from './renderer-project-tools-fixtures.ts'

const viewerMocks = vi.hoisted(() => ({
  useProjectWorkspace: vi.fn(),
  useWorkspaceTabs: vi.fn<() => unknown>(() => null),
  selectedProject: vi.fn(() => undefined as { id: string; projectAccessId?: string } | undefined),
  setView: vi.fn(),
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: viewerMocks.useProjectWorkspace,
  useOptionalProjectWorkspace: () => null,
}))

vi.mock('../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx', () => ({
  useWorkspaceTabs: viewerMocks.useWorkspaceTabs,
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => ({
    selectedProject: viewerMocks.selectedProject,
    setView: viewerMocks.setView,
  }),
}))

vi.mock('../src/renderer/src/features/files/CodeEditor.tsx', () => ({
  default: ({
    content,
    onChange,
    onSave,
  }: {
    content: string
    onChange(next: string): void
    onSave(): void
  }) => (
    <textarea
      aria-label="测试代码编辑器"
      value={content}
      onChange={event => onChange(event.currentTarget.value)}
      onKeyDown={event => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
          event.preventDefault()
          onSave()
        }
      }}
    />
  ),
}))

afterEach(() => {
  cleanup()
  delete window.dshDesktop
  viewerMocks.useProjectWorkspace.mockReset()
  viewerMocks.useWorkspaceTabs.mockReset().mockReturnValue(null)
  viewerMocks.selectedProject.mockReset().mockReturnValue(undefined)
  viewerMocks.setView.mockReset()
})

describe('项目运行配置投影', () => {
  it('从 package.json scripts 生成只读 npm 运行配置并禁用未接入的执行按钮', () => {
    const projection = parsePackageRunConfigurations(
      buildProjectTextFile(
        JSON.stringify({
          name: '桌面项目',
          scripts: { dev: 'vite', build: 'tsc && vite build', invalid: 3 },
        }),
      ),
    )

    expect(projection).toEqual({
      available: true,
      source: 'package.json',
      packageName: '桌面项目',
      configurations: [
        { id: 'npm:dev', name: 'dev', script: 'vite', command: 'npm run dev' },
        { id: 'npm:build', name: 'build', script: 'tsc && vite build', command: 'npm run build' },
      ],
    })

    render(
      <RunConfigurationsPanel
        projection={projection}
        loading={false}
        error={null}
        onRefresh={() => {}}
      />,
    )
    expect(screen.getByRole('heading', { name: '运行配置' })).toBeTruthy()
    expect(screen.getByText('npm run dev')).toBeTruthy()
    expect(screen.getByText('vite')).toBeTruthy()

    const runButtons = screen.getAllByTitle('执行能力尚未接入') as HTMLButtonElement[]
    expect(runButtons).toHaveLength(2)
    expect(runButtons.every(button => button.disabled)).toBe(true)
    expect(screen.getByText('当前仅展示真实配置；运行、停止与调试尚未接入。')).toBeTruthy()
  })

  it('遇到非法 JSON 时安全降级并返回中文诊断说明', () => {
    expect(parsePackageRunConfigurations(buildProjectTextFile('{broken'))).toMatchObject({
      available: false,
      configurations: [],
      message: 'package.json 不是有效的 JSON，无法读取运行配置。',
    })
  })
})

describe('项目图片与代码查看器', () => {
  it('图片投影直接以 data URL 渲染图像并跳过代码编辑器挂载', () => {
    viewerMocks.useProjectWorkspace.mockReturnValue(
      buildFileViewerWorkspace({
        selectedFile: {
          kind: 'image',
          relativePath: 'assets/大图.png',
          mediaType: 'image/png',
          base64: 'iVBORw0KGgo=',
          byteLength: 2_500_000,
        },
        openFiles: [{ relativePath: 'assets/大图.png', pinned: false }],
      }),
    )

    render(<FileViewer />)
    const img = screen.getByRole('img', { name: 'assets/大图.png' }) as HTMLImageElement
    expect(img.src).toBe('data:image/png;base64,iVBORw0KGgo=')
    expect(screen.getByLabelText('文件查看器').getAttribute('data-file-path')).toBe(
      'assets/大图.png',
    )
    expect(screen.getByLabelText('文件状态与操作').textContent).toContain('image/png')
    expect(document.querySelector('.code-editor')).toBeNull()
  })

  it('空态提示从左侧文件树选择文件，不提供额外右侧文件列表入口', () => {
    viewerMocks.useProjectWorkspace.mockReturnValue({ selectedFile: null, fileDirty: false })
    render(<FileViewer />)
    expect(screen.getByText('从左侧文件树选择文件')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '打开文件列表' })).toBeNull()
  })

  it('从 Java 与 Markdown 语法树提取带层级的类、方法与标题大纲', () => {
    const javaState = EditorState.create({
      doc: 'public class MealService {\n  public void start() {}\n}\n',
      extensions: [java()],
    })
    expect(outlineFromEditorState(javaState)).toEqual([
      expect.objectContaining({ label: 'MealService', kind: 'class', line: 1, depth: 0 }),
      expect.objectContaining({ label: 'start', kind: 'method', line: 2, depth: 1 }),
    ])

    const mdState = EditorState.create({
      doc: '# 项目\n## 使用方法\n',
      extensions: [markdown()],
    })
    expect(outlineFromEditorState(mdState)).toEqual([
      expect.objectContaining({ label: '项目', kind: 'heading', line: 1, depth: 0 }),
      expect.objectContaining({ label: '使用方法', kind: 'heading', line: 2, depth: 1 }),
    ])
  })

  it('展示未保存脏态与外部修改冲突对话框，并串通保存、覆盖、重载与取消动作', async () => {
    const saveFile = vi.fn().mockResolvedValue(false)
    const reloadSelectedFile = vi.fn()
    const dismissFileConflict = vi.fn()
    const conflictRevision = `sha256:${'1'.repeat(64)}`

    viewerMocks.useProjectWorkspace.mockReturnValue(
      buildFileViewerWorkspace({
        selectedFile: buildProjectTextFile('磁盘内容\n'),
        fileDraft: '本地草稿\n',
        fileDirty: true,
        fileConflict: {
          status: 'conflict',
          relativePath: 'package.json',
          currentRevision: conflictRevision,
          currentByteLength: 20,
        },
        openFiles: [{ relativePath: 'package.json', pinned: true }],
        saveFile,
        reloadSelectedFile,
        dismissFileConflict,
      }),
    )

    render(<FileViewer />)
    expect(await screen.findByText('未保存')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(saveFile).toHaveBeenCalledWith()

    fireEvent.click(screen.getByRole('button', { name: '仍然覆盖' }))
    expect(saveFile).toHaveBeenLastCalledWith(conflictRevision)

    fireEvent.click(screen.getByRole('button', { name: '重新载入' }))
    expect(reloadSelectedFile).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(dismissFileConflict).toHaveBeenCalledTimes(1)
  })

  it('底栏承载面包屑与光标/语言信息，支持鼠标侧键前后导航且不重复渲染局部标签栏', () => {
    const navigateFileHistory = vi.fn()
    viewerMocks.useProjectWorkspace.mockReturnValue(
      buildFileViewerWorkspace({
        selectedFile: buildProjectTextFile('export const answer = 42\n', {
          relativePath: 'src/main.ts',
          language: 'typescript',
        }),
        fileDraft: 'export const answer = 42\n',
        openFiles: [
          { relativePath: 'README.md', pinned: true },
          { relativePath: 'src/main.ts', pinned: false },
        ],
        canNavigateBack: true,
        canNavigateForward: true,
        navigateFileHistory,
      }),
    )

    render(<FileViewer />)
    expect(screen.queryByRole('button', { name: '返回上一个文件' })).toBeNull()
    expect(screen.queryByRole('button', { name: '前进到下一个文件' })).toBeNull()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByText('代码编辑器')).toBeNull()

    const viewer = screen.getByLabelText('文件查看器')
    expect(viewer.getAttribute('data-file-path')).toBe('src/main.ts')
    fireEvent.mouseUp(viewer, { button: 3 })
    fireEvent.mouseUp(viewer, { button: 4 })
    expect(navigateFileHistory.mock.calls).toEqual([[-1], [1]])

    const statusBar = screen.getByLabelText('文件状态与操作')
    const breadcrumb = screen.getByRole('navigation', { name: '文件路径：src/main.ts' })
    expect(statusBar.contains(breadcrumb)).toBe(true)
    expect(statusBar.textContent).toContain('行 1，列 1')
    expect(statusBar.textContent).toContain('typescript')
  })

  it('Markdown 默认预览渲染 Frontmatter/提示块/表格，支持分屏与源码切换以及相对路径安全跳转', async () => {
    const openFile = vi.fn().mockResolvedValue(undefined)
    const openBrowserFile = vi.fn().mockResolvedValue(true)
    window.dshDesktop = { browser: { request: vi.fn(), onChanged: vi.fn(() => () => {}) } } as never
    viewerMocks.selectedProject.mockReturnValue({
      id: 'project:demo',
      projectAccessId: '0123456789abcdef01234567',
    })
    viewerMocks.useWorkspaceTabs.mockReturnValue({ openBrowserFile })

    const markdownContent = [
      '---',
      'title: 项目宪章',
      'status: active',
      '---',
      '',
      '# 项目标题',
      '',
      '正文包含 **加粗内容**、行内 `code()` 与 [规格文档](./spec.md#L12)。',
      '',
      '> [!NOTE]',
      '> 这是一条 GitHub 风格说明提示。',
      '',
      '| 项目 | 状态 |',
      '| --- | --- |',
      '| 预览 | 已完成 |',
    ].join('\n')

    viewerMocks.useProjectWorkspace.mockReturnValue(
      buildFileViewerWorkspace({
        selectedFile: buildProjectTextFile(markdownContent, {
          relativePath: 'docs/constitution.md',
          language: 'markdown',
        }),
        fileDraft: markdownContent,
        markdownDefaultView: 'preview',
        openFiles: [{ relativePath: 'docs/constitution.md', pinned: false }],
        openFile,
      }),
    )

    render(<FileViewer />)
    expect(screen.queryByRole('button', { name: '在内置浏览器中打开' })).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: '项目标题' })).toBeTruthy()
    expect(screen.getByText('加粗内容').tagName).toBe('STRONG')
    expect(screen.getByText('code()').tagName).toBe('CODE')
    expect(screen.getByLabelText('说明').textContent).toContain('这是一条 GitHub 风格说明提示。')
    expect(screen.getByLabelText('文档元数据').textContent).toContain('项目宪章')
    expect(screen.queryByLabelText('测试代码编辑器')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '规格文档' }))
    expect(openFile).toHaveBeenCalledWith('docs/spec.md', 12)

    fireEvent.click(screen.getByRole('button', { name: '分屏模式' }))
    expect(await screen.findByLabelText('测试代码编辑器')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1, name: '项目标题' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '源码模式' }))
    expect(screen.queryByRole('heading', { level: 1, name: '项目标题' })).toBeNull()
    expect(screen.getByLabelText('测试代码编辑器')).toBeTruthy()

    expect(extractMarkdownFrontmatter(markdownContent).entries).toEqual([
      { key: 'title', value: '项目宪章' },
      { key: 'status', value: 'active' },
    ])
    expect(parseMarkdownCalloutHeader('[!WARNING]\n注意风险')).toEqual({
      kind: 'warning',
      label: '注意',
      remainder: '注意风险',
    })
    expect(resolveMarkdownRelativePath('docs/sdd/constitution.md', '../plan.md#L8')).toEqual({
      path: 'docs/plan.md',
      line: 8,
    })
    expect(resolveMarkdownRelativePath('docs/constitution.md', '../../outside.md')).toBeNull()
    expect(slugifyMarkdownHeading('2. 架构与技术栈红线')).toBe('2-架构与技术栈红线')
  })

  it('为 HTML 等可预览文档在底栏提供内置浏览器打开按钮并切换至浏览器视图', async () => {
    const openBrowserFile = vi.fn().mockResolvedValue(true)
    window.dshDesktop = { browser: { request: vi.fn(), onChanged: vi.fn(() => () => {}) } } as never
    viewerMocks.selectedProject.mockReturnValue({
      id: 'project:demo',
      projectAccessId: '0123456789abcdef01234567',
    })
    viewerMocks.useWorkspaceTabs.mockReturnValue({ openBrowserFile })
    viewerMocks.useProjectWorkspace.mockReturnValue(
      buildFileViewerWorkspace({
        selectedFile: buildProjectTextFile('<h1>Hello</h1>', {
          relativePath: 'preview/index.html',
          language: 'html',
        }),
        fileDraft: '<h1>Hello</h1>',
        openFiles: [{ relativePath: 'preview/index.html', pinned: false }],
      }),
    )

    render(<FileViewer />)
    fireEvent.click(screen.getByRole('button', { name: '在内置浏览器中打开' }))
    await waitFor(() => {
      expect(openBrowserFile).toHaveBeenCalledWith({
        projectId: 'project:demo',
        projectAccessId: '0123456789abcdef01234567',
        relativePath: 'preview/index.html',
      })
      expect(viewerMocks.setView).toHaveBeenCalledWith('browser')
    })
  })
})
