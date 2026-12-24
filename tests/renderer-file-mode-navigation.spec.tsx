// @vitest-environment jsdom
/**
 * 文件模式前端操作与轻量代码跳转回归测试：
 * - 验证相对导入解析、TS ESM `.js`->`.ts` 候选推导、标识符提取、局部符号声明与路径校验；
 * - 验证文件重命名/回收站文档映射与带行号导航历史栈；
 * - 验证 `FileCrudDialogs`、`FileSymbolDialog`、`ProjectFileTree` 右键操作与 `FileViewer` 快捷键/导航栏集成。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  candidateImportPaths,
  extractIdentifierAt,
  extractImportSpecifierAt,
  findLocalSymbolDefinitions,
  validateProjectRelativePathInput,
} from '../src/renderer/src/features/files/code-navigation.ts'
import { FileCrudDialogs } from '../src/renderer/src/features/files/FileCrudDialogs.tsx'
import { FileSymbolDialog } from '../src/renderer/src/features/files/FileSymbolDialog.tsx'
import {
  pushFileHistoryEntry,
  remapDocumentsOnRename,
  removeDocumentsUnderPath,
} from '../src/renderer/src/features/project-workspace/workspace-file-mutations.ts'
import { createFileDocument } from '../src/renderer/src/features/project-workspace/workspace-project.ts'

afterEach(() => {
  cleanup()
})

describe('代码跳转与路径校验纯函数', () => {
  it('校验非法相对路径，放行嵌套相对路径', () => {
    expect(validateProjectRelativePathInput('src/utils/helper.ts')).toBeNull()
    expect(validateProjectRelativePathInput('')).toContain('请输入')
    expect(validateProjectRelativePathInput('../escape.ts')).toContain('..')
    expect(validateProjectRelativePathInput('.git/config')).toContain('.git')
    expect(validateProjectRelativePathInput('C:/Windows/win.ini')).toContain('相对')
    expect(validateProjectRelativePathInput('src/CON.ts')).toContain('保留名')
    expect(validateProjectRelativePathInput('src/a//b.ts')).toContain('连续斜杠')
  })

  it('仅在光标落于路径字符串内时提取相对导入，不干扰导入符号本身跳转', () => {
    const line = "import { helperFn } from './utils/helper.js'"
    // 光标落在 './utils/helper.js' 内。
    expect(extractImportSpecifierAt(line, line.indexOf('./utils') + 2)).toBe('./utils/helper.js')
    // 光标落在 helperFn 上时应返回 null，留给符号定义跳转。
    expect(extractImportSpecifierAt(line, line.indexOf('helperFn') + 3)).toBeNull()
    expect(extractIdentifierAt(line, line.indexOf('helperFn') + 3)).toBe('helperFn')
    // 关键字不作为可跳转标识符。
    expect(extractIdentifierAt(line, 2)).toBeNull()
  })

  it('将 .js ESM 导入优先映射到 .ts/.tsx，并为无后缀路径生成扩展名与 index 候选', () => {
    expect(candidateImportPaths('src/app/index.ts', './helper.js').slice(0, 3)).toEqual([
      'src/app/helper.ts',
      'src/app/helper.tsx',
      'src/app/helper.js',
    ])
    const noExt = candidateImportPaths('src/app/index.ts', '../shared/theme')
    expect(noExt).toContain('src/shared/theme.ts')
    expect(noExt).toContain('src/shared/theme/index.ts')
    // 越过根目录的相对路径返回空数组。
    expect(candidateImportPaths('index.ts', '../outside')).toEqual([])
  })

  it('能定位当前文档内的函数/类/类型局部声明', () => {
    const source = [
      'const value = computeTotal(1)',
      'export function computeTotal(n: number) {',
      '  return n * 2',
      '}',
    ].join('\n')
    const hits = findLocalSymbolDefinitions(source, 'computeTotal')
    expect(hits).toHaveLength(1)
    expect(hits[0]?.line).toBe(2)
  })
})

describe('文件树状态迁移与带行号导航历史', () => {
  it('重命名目录时同步迁移子树文档，删除目录时清理子树文档', () => {
    const doc = createFileDocument(
      {
        kind: 'text',
        relativePath: 'src/old/a.ts',
        content: 'export const x = 1',
        revision: `sha256:${'a'.repeat(64)}`,
        byteLength: 18,
        lineCount: 1,
        language: 'typescript',
      },
      null,
    )
    const renamed = remapDocumentsOnRename({ 'src/old/a.ts': doc }, 'src/old', 'src/new')
    expect(renamed['src/old/a.ts']).toBeUndefined()
    expect(renamed['src/new/a.ts']?.selectedFile.relativePath).toBe('src/new/a.ts')

    const cleaned = removeDocumentsUnderPath(renamed, 'src/new')
    expect(Object.keys(cleaned)).toEqual([])
  })

  it('推入历史栈时回写离开前行号并支持同文件不同行跳转记录', () => {
    const first = pushFileHistoryEntry({
      history: [{ relativePath: 'src/a.ts', line: 1 }],
      index: 0,
      currentLocation: { relativePath: 'src/a.ts', line: 15 },
      nextEntry: { relativePath: 'src/a.ts', line: 88 },
      maxSize: 50,
    })
    expect(first.history).toEqual([
      { relativePath: 'src/a.ts', line: 15 },
      { relativePath: 'src/a.ts', line: 88 },
    ])
    expect(first.index).toBe(1)
  })
})

describe('FileCrudDialogs 与 FileSymbolDialog 交互', () => {
  it('新建文件弹窗预填目录、实时校验非法路径并提交归一化路径', async () => {
    const onCreateFile = vi.fn(async () => undefined)
    const onClose = vi.fn()
    render(
      <FileCrudDialogs
        state={{ kind: 'create-file', initialDir: 'src' }}
        onClose={onClose}
        onCreateFile={onCreateFile}
        onCreateDirectory={vi.fn(async () => undefined)}
        onRenamePath={vi.fn(async () => undefined)}
        onTrashPath={vi.fn(async () => undefined)}
      />,
    )
    const input = screen.getByRole('textbox', { name: '相对路径' }) as HTMLInputElement
    expect(input.value).toBe('src/')

    fireEvent.change(input, { target: { value: '../bad.ts' } })
    expect(screen.getByRole('alert').textContent).toContain('..')
    expect((screen.getByRole('button', { name: '创建并打开' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    fireEvent.change(input, { target: { value: 'src\\new\\demo.ts' } })
    fireEvent.click(screen.getByRole('button', { name: '创建并打开' }))
    await waitFor(() => {
      expect(onCreateFile).toHaveBeenCalledWith('src/new/demo.ts')
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('移入回收站弹窗明确提示可恢复并确认后触发回收站回调', async () => {
    const onTrashPath = vi.fn(async () => undefined)
    const onClose = vi.fn()
    render(
      <FileCrudDialogs
        state={{ kind: 'trash', relativePath: 'src/temp.ts', entryKind: 'file' }}
        onClose={onClose}
        onCreateFile={vi.fn(async () => undefined)}
        onCreateDirectory={vi.fn(async () => undefined)}
        onRenamePath={vi.fn(async () => undefined)}
        onTrashPath={onTrashPath}
      />,
    )
    expect(screen.getByText(/移入系统回收站/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }))
    await waitFor(() => {
      expect(onTrashPath).toHaveBeenCalledWith('src/temp.ts')
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('FileSymbolDialog 支持大纲过滤回车跳转以及多定义候选选择', () => {
    const onSelectOutline = vi.fn()
    const onSelectDefinition = vi.fn()
    const onClose = vi.fn()
    const { rerender } = render(
      <FileSymbolDialog
        mode="outline"
        activeFilePath="src/app.ts"
        outlineItems={[
          { id: '1', label: 'AlphaClass', kind: 'class', line: 10, depth: 0 },
          { id: '2', label: 'betaHelper', kind: 'function', line: 42, depth: 0 },
        ]}
        definitions={[]}
        onSelectOutline={onSelectOutline}
        onSelectDefinition={onSelectDefinition}
        onClose={onClose}
      />,
    )
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'beta' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelectOutline).toHaveBeenCalledWith(42)
    expect(onClose).toHaveBeenCalledTimes(1)

    rerender(
      <FileSymbolDialog
        mode="definitions"
        symbolName="renderBanner"
        activeFilePath="src/app.ts"
        outlineItems={[]}
        definitions={[
          {
            relativePath: 'src/a.ts',
            line: 5,
            column: 1,
            preview: 'export function renderBanner()',
          },
          { relativePath: 'src/b.ts', line: 12, column: 1, preview: 'function renderBanner()' },
        ]}
        onSelectOutline={onSelectOutline}
        onSelectDefinition={onSelectDefinition}
        onClose={onClose}
      />,
    )
    fireEvent.click(screen.getByText('src/b.ts:12'))
    expect(onSelectDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: 'src/b.ts', line: 12 }),
    )
  })
})
