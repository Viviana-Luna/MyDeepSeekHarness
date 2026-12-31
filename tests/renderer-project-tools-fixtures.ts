/**
 * 项目工具链渲染测试夹具（供 Vitest jsdom 用例复用）：
 * 提供文本项目文件、默认 `FileLeftPanel` 工作区上下文以及 `FileViewer` 查看器上下文工厂函数。
 * 纯数据与空 mock 构造模块，不持有全局状态或外部资源。
 */
import { vi } from 'vitest'
import type { ProjectFile } from '../src/renderer/src/features/project-workspace/project-types.ts'

/** 构造默认的文本类型 `ProjectFile` 夹具，可按需覆盖路径、语言与内容。 */
export function buildProjectTextFile(
  content: string,
  overrides: Partial<Extract<ProjectFile, { kind: 'text' }>> = {},
): Extract<ProjectFile, { kind: 'text' }> {
  return {
    kind: 'text',
    relativePath: 'package.json',
    content,
    revision: `sha256:${'0'.repeat(64)}`,
    byteLength: content.length,
    lineCount: 1,
    language: 'json',
    ...overrides,
  }
}

/** 构造用于 `FileLeftPanel` 渲染测试的基础工作区对象，默认挂载空根目录与常用回调 spy。 */
export function buildFileTreeWorkspace(overrides: Record<string, unknown> = {}) {
  return {
    directories: { '': { relativePath: '', truncated: false, entries: [] } },
    expandedDirectories: new Set(['']),
    selectedFile: null,
    loading: false,
    error: null,
    fileIndexStatus: { phase: 'ready', fileCount: 0 },
    openFiles: [],
    recentFiles: [],
    treeScrollLeft: 0,
    treeScrollTop: 0,
    refresh: vi.fn(),
    toggleDirectory: vi.fn(),
    buildFileIndex: vi.fn().mockResolvedValue(undefined),
    queryFiles: vi.fn(),
    openFile: vi.fn().mockResolvedValue(undefined),
    openPinnedFile: vi.fn().mockResolvedValue(undefined),
    pinFile: vi.fn(),
    updateTreeScroll: vi.fn(),
    cancelContentSearch: vi.fn(),
    searchContent: vi.fn(),
    ...overrides,
  }
}

/** 构造用于 `FileViewer` 渲染测试的基础文件查看器上下文对象。 */
export function buildFileViewerWorkspace(overrides: Record<string, unknown> = {}) {
  return {
    selectedFile: null,
    selectedLine: null,
    fileDraft: '',
    fileDirty: false,
    fileSaving: false,
    fileConflict: null,
    openFiles: [],
    canNavigateBack: false,
    canNavigateForward: false,
    navigateFileHistory: vi.fn(),
    selectFileTab: vi.fn(),
    pinFile: vi.fn(),
    closeFileTab: vi.fn(),
    revealDirectory: vi.fn(),
    openFile: vi.fn().mockResolvedValue(undefined),
    updateFileDraft: vi.fn(),
    saveFile: vi.fn().mockResolvedValue(true),
    reloadSelectedFile: vi.fn(),
    discardFileChanges: vi.fn(),
    dismissFileConflict: vi.fn(),
    ...overrides,
  }
}
