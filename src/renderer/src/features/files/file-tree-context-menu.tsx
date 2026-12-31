/**
 * 文件树右键菜单构造器：运行在 renderer。
 * 按文件、目录、符号链接与空白区分别组织打开、文件树增删改、复制路径与系统文件管理器定位动作。
 */
import {
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FilePlus,
  FolderOpen,
  FolderPlus,
  Globe,
  Pencil,
  Pin,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { writeClipboard } from '../conversation/clipboard.ts'
import type { ContextMenuEntry } from '../../shared/ui/AppContextMenu.tsx'
import {
  joinProjectAbsolutePath,
  revealInFileManagerLabel,
} from '../../shared/ui/text-context-menu.ts'
import type { DirectoryEntry } from '../project-workspace/project-types.ts'
import { parentDirectory } from '../project-workspace/workspace-project.ts'

/** 文件树条目增删改回调集合。 */
export interface FileTreeMutationHandlers {
  readonly onCreateFile?: ((initialDir: string) => void) | undefined
  readonly onCreateDirectory?: ((initialDir: string) => void) | undefined
  readonly onRenameEntry?: ((entry: DirectoryEntry) => void) | undefined
  readonly onTrashEntry?: ((entry: DirectoryEntry) => void) | undefined
  readonly onRefresh?: (() => void) | undefined
}

function buildEntryOpenItems(options: {
  readonly entry: DirectoryEntry
  readonly expanded: boolean
  readonly canPreviewInBrowser: boolean
  readonly directBrowserOpen: boolean
  readonly onOpenFile: (relativePath: string) => void | Promise<unknown>
  readonly onOpenPinnedFile?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onOpenInBrowser?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onToggleDirectory: (relativePath: string) => void | Promise<unknown>
}): ContextMenuEntry[] {
  const {
    entry,
    expanded,
    canPreviewInBrowser,
    directBrowserOpen,
    onOpenFile,
    onOpenPinnedFile,
    onOpenInBrowser,
    onToggleDirectory,
  } = options
  if (entry.kind === 'directory') {
    return [
      {
        kind: 'item',
        id: 'tree-toggle-dir',
        label: expanded ? '折叠文件夹' : '展开文件夹',
        icon: expanded ? (
          <ChevronDown size={14} aria-hidden="true" />
        ) : (
          <ChevronRight size={14} aria-hidden="true" />
        ),
        onSelect: () => {
          void onToggleDirectory(entry.relativePath)
        },
      },
    ]
  }
  if (entry.kind !== 'file') return []
  const items: ContextMenuEntry[] = []
  if (canPreviewInBrowser) {
    items.push({
      kind: 'item',
      id: 'tree-open-browser',
      label: '在内置浏览器中打开',
      icon: <Globe size={14} aria-hidden="true" />,
      onSelect: () => {
        void onOpenInBrowser?.(entry.relativePath)
      },
    })
  }
  if (!directBrowserOpen) {
    items.push({
      kind: 'item',
      id: 'tree-open-editor',
      label: '在编辑器中打开',
      icon: <FileCode2 size={14} aria-hidden="true" />,
      onSelect: () => {
        void onOpenFile(entry.relativePath)
      },
    })
  }
  if (!directBrowserOpen && onOpenPinnedFile !== undefined) {
    items.push({
      kind: 'item',
      id: 'tree-open-pinned',
      label: '固定标签打开',
      icon: <Pin size={14} aria-hidden="true" />,
      onSelect: () => {
        void onOpenPinnedFile(entry.relativePath)
      },
    })
  }
  return items
}

function buildEntryMutationItems(
  entry: DirectoryEntry,
  mutations: FileTreeMutationHandlers | undefined,
): ContextMenuEntry[] {
  if (entry.kind === 'symlink' || mutations === undefined) return []
  const createBaseDir =
    entry.kind === 'directory' ? entry.relativePath : parentDirectory(entry.relativePath)
  const items: ContextMenuEntry[] = []
  if (mutations.onCreateFile !== undefined) {
    items.push({
      kind: 'item',
      id: 'tree-create-file',
      label: entry.kind === 'directory' ? '新建文件…' : '在同级新建文件…',
      icon: <FilePlus size={14} aria-hidden="true" />,
      onSelect: () => {
        mutations.onCreateFile?.(createBaseDir)
      },
    })
  }
  if (mutations.onCreateDirectory !== undefined) {
    items.push({
      kind: 'item',
      id: 'tree-create-dir',
      label: entry.kind === 'directory' ? '新建文件夹…' : '在同级新建文件夹…',
      icon: <FolderPlus size={14} aria-hidden="true" />,
      onSelect: () => {
        mutations.onCreateDirectory?.(createBaseDir)
      },
    })
  }
  if (mutations.onRenameEntry !== undefined) {
    items.push({
      kind: 'item',
      id: 'tree-rename',
      label: '重命名…',
      icon: <Pencil size={14} aria-hidden="true" />,
      onSelect: () => {
        mutations.onRenameEntry?.(entry)
      },
    })
  }
  if (mutations.onTrashEntry !== undefined) {
    items.push({
      kind: 'item',
      id: 'tree-trash',
      label: '移入回收站…',
      icon: <Trash2 size={14} aria-hidden="true" />,
      danger: true,
      onSelect: () => {
        mutations.onTrashEntry?.(entry)
      },
    })
  }
  return items
}

/** 构造单个文件树条目的上下文菜单项。 */
export function buildTreeEntryContextMenuItems(options: {
  readonly entry: DirectoryEntry
  readonly expanded: boolean
  readonly canPreviewInBrowser: boolean
  readonly directBrowserOpen: boolean
  readonly projectCwd: string | null | undefined
  readonly onOpenFile: (relativePath: string) => void | Promise<unknown>
  readonly onOpenPinnedFile?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onOpenInBrowser?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onToggleDirectory: (relativePath: string) => void | Promise<unknown>
  readonly onRevealPath?: ((relativePath?: string) => Promise<void>) | undefined
  readonly mutations?: FileTreeMutationHandlers | undefined
}): readonly ContextMenuEntry[] {
  const { entry, projectCwd, onRevealPath, mutations } = options
  const items = buildEntryOpenItems(options)
  const mutationItems = buildEntryMutationItems(entry, mutations)
  if (mutationItems.length > 0) {
    if (items.length > 0) items.push({ kind: 'separator', id: 'tree-sep-mutations' })
    items.push(...mutationItems)
  }
  if (items.length > 0) items.push({ kind: 'separator', id: 'tree-sep-path' })
  items.push({
    kind: 'item',
    id: 'tree-copy-rel',
    label: '复制相对路径',
    icon: <Copy size={14} aria-hidden="true" />,
    onSelect: async () => {
      await writeClipboard(entry.relativePath)
    },
  })
  if (projectCwd) {
    items.push({
      kind: 'item',
      id: 'tree-copy-abs',
      label: '复制绝对路径',
      icon: <Copy size={14} aria-hidden="true" />,
      onSelect: async () => {
        await writeClipboard(joinProjectAbsolutePath(projectCwd, entry.relativePath))
      },
    })
  }
  if (onRevealPath !== undefined && entry.kind !== 'symlink') {
    items.push({
      kind: 'item',
      id: 'tree-reveal',
      label: revealInFileManagerLabel(),
      icon: <FolderOpen size={14} aria-hidden="true" />,
      onSelect: async () => {
        await onRevealPath(entry.relativePath)
      },
    })
  }
  return items
}

/** 构造文件树根目录空白区域的右键菜单项。 */
export function buildTreeRootContextMenuItems(
  mutations: FileTreeMutationHandlers | undefined,
): readonly ContextMenuEntry[] {
  const items: ContextMenuEntry[] = []
  if (mutations?.onCreateFile !== undefined) {
    items.push({
      kind: 'item',
      id: 'tree-root-create-file',
      label: '新建文件…',
      icon: <FilePlus size={14} aria-hidden="true" />,
      onSelect: () => {
        mutations.onCreateFile?.('')
      },
    })
  }
  if (mutations?.onCreateDirectory !== undefined) {
    items.push({
      kind: 'item',
      id: 'tree-root-create-dir',
      label: '新建文件夹…',
      icon: <FolderPlus size={14} aria-hidden="true" />,
      onSelect: () => {
        mutations.onCreateDirectory?.('')
      },
    })
  }
  if (mutations?.onRefresh !== undefined) {
    if (items.length > 0) items.push({ kind: 'separator', id: 'tree-root-sep-refresh' })
    items.push({
      kind: 'item',
      id: 'tree-root-refresh',
      label: '刷新项目文件',
      icon: <RefreshCw size={14} aria-hidden="true" />,
      onSelect: () => {
        mutations.onRefresh?.()
      },
    })
  }
  return items
}
