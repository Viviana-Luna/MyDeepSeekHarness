/**
 * 项目文件树组件：渲染项目目录层级、文件图标、快速浏览器预览入口与右键菜单。
 * 运行在 renderer；展开目录和打开文件动作通过 `ProjectWorkspaceProvider` 与工作台标签协同完成。
 */
import {
  Atom,
  ChevronDown,
  ChevronRight,
  Container,
  Copy,
  Database,
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileImage,
  FileLock2,
  FileSymlink,
  FileTerminal,
  FileText,
  FileType,
  Folder,
  FolderArchive,
  FolderCode,
  FolderCog,
  FolderKanban,
  FolderKey,
  FolderOpen,
  FolderOpenDot,
  FolderOutput,
  FolderSearch,
  Globe,
  LoaderCircle,
  Pin,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react'
import { isBrowserDirectOpenPath, isBrowserPreviewablePath } from '../../../../shared/browser.ts'
import { writeClipboard } from '../conversation/clipboard.ts'
import {
  resolveContextMenuPoint,
  useContextMenu,
  type ContextMenuEntry,
} from '../../shared/ui/AppContextMenu.tsx'
import {
  joinProjectAbsolutePath,
  revealInFileManagerLabel,
} from '../../shared/ui/text-context-menu.ts'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import type { DirectoryEntry } from '../project-workspace/project-types.ts'
import { describeFileIcon, type FileIconName } from './file-icon-registry.ts'

const FILE_ICONS: Readonly<Partial<Record<FileIconName, LucideIcon>>> = Object.freeze({
  archive: FileArchive,
  code: FileCode2,
  config: FileCog,
  container: Container,
  data: Database,
  file: File,
  'folder-archive': FolderArchive,
  'folder-assets': FolderOpenDot,
  'folder-build': FolderOutput,
  'folder-config': FolderCog,
  'folder-docs': FolderKanban,
  'folder-source': FolderCode,
  'folder-test': FolderSearch,
  'folder-sensitive': FolderKey,
  folder: Folder,
  image: FileImage,
  lock: FileLock2,
  markdown: FileText,
  react: Atom,
  symlink: FileSymlink,
  terminal: FileTerminal,
  text: FileType,
})

function FileTreeIcon({ entry, expanded }: { entry: DirectoryEntry; expanded: boolean }) {
  const descriptor = describeFileIcon(entry)
  const Icon =
    entry.kind === 'directory' && expanded ? FolderOpen : (FILE_ICONS[descriptor.icon] ?? File)
  return (
    <span
      aria-hidden="true"
      className="file-icon"
      data-icon={descriptor.icon}
      data-tone={descriptor.tone}
    >
      {descriptor.glyph === undefined ? (
        <Icon size={15} strokeWidth={1.8} />
      ) : (
        <span className="file-icon__glyph">{descriptor.glyph}</span>
      )}
    </span>
  )
}

interface TreeEntryProps {
  readonly entry: DirectoryEntry
  readonly depth: number
  readonly onOpenFile: (relativePath: string) => void | Promise<unknown>
  readonly onOpenPinnedFile?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onOpenInBrowser?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly pendingPath?: string | null | undefined
}

function formatTreeEntryTitle(entry: DirectoryEntry): string {
  if (entry.kind === 'symlink') {
    return `${entry.relativePath}（为避免越过项目边界，暂不跟随符号链接）`
  }
  return entry.gitIgnored === true ? `${entry.relativePath}（已被 Git 忽略）` : entry.relativePath
}

function buildTreeEntryContextMenuItems(options: {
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
}): readonly ContextMenuEntry[] {
  const {
    entry,
    expanded,
    canPreviewInBrowser,
    directBrowserOpen,
    projectCwd,
    onOpenFile,
    onOpenPinnedFile,
    onOpenInBrowser,
    onToggleDirectory,
    onRevealPath,
  } = options
  const items: ContextMenuEntry[] = []
  if (entry.kind === 'directory') {
    items.push({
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
    })
  } else if (entry.kind === 'file') {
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
  }
  items.push({ kind: 'separator', id: 'tree-sep-path' })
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

function TreeFileEntry({
  entry,
  depth,
  onOpenFile,
  onOpenPinnedFile,
  onOpenInBrowser,
  onOpenContextMenu,
  pendingPath,
}: TreeEntryProps & {
  readonly onOpenContextMenu: (
    event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>,
    entry: DirectoryEntry,
    expanded: boolean,
  ) => void
}) {
  const workspace = useProjectWorkspace()
  const selected = workspace.selectedFile?.relativePath === entry.relativePath
  const rowRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!selected) return
    rowRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [selected])

  const pending = pendingPath === entry.relativePath
  const canPreviewInBrowser =
    entry.kind === 'file' &&
    onOpenInBrowser !== undefined &&
    isBrowserPreviewablePath(entry.relativePath)
  const directBrowserOpen = canPreviewInBrowser && isBrowserDirectOpenPath(entry.relativePath)
  const gitIgnored = entry.gitIgnored === true

  return (
    <li>
      <div
        className={`tree-row-shell${selected ? ' is-selected' : ''}`}
        data-git-ignored={gitIgnored ? 'true' : undefined}
      >
        <button
          ref={rowRef}
          className={`tree-row${selected ? ' is-selected' : ''}`}
          style={{ paddingInlineStart: `${String(22 + depth * 14)}px` }}
          type="button"
          disabled={entry.kind === 'symlink'}
          data-git-ignored={gitIgnored ? 'true' : undefined}
          aria-busy={pending || undefined}
          aria-current={selected ? 'page' : undefined}
          aria-keyshortcuts="Shift+F10"
          aria-label={`${entry.name}，${describeFileIcon(entry).label}`}
          title={formatTreeEntryTitle(entry)}
          onClick={event => {
            if (pending || event.detail > 1) return
            if (directBrowserOpen) void onOpenInBrowser?.(entry.relativePath)
            else void onOpenFile(entry.relativePath)
          }}
          onDoubleClick={
            directBrowserOpen || onOpenPinnedFile === undefined
              ? undefined
              : () => {
                  void onOpenPinnedFile(entry.relativePath)
                }
          }
          onContextMenu={event => {
            onOpenContextMenu(event, entry, false)
          }}
          onKeyDown={event => {
            if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
            onOpenContextMenu(event, entry, false)
          }}
        >
          {pending ? (
            <LoaderCircle className="spin" size={15} aria-hidden="true" />
          ) : (
            <FileTreeIcon entry={entry} expanded={false} />
          )}
          <span className="tree-row__name">{entry.name}</span>
        </button>
        {canPreviewInBrowser && (
          <button
            type="button"
            className="tree-row__action"
            aria-label={`在内置浏览器中打开 ${entry.name}`}
            title="在内置浏览器中打开"
            onClick={event => {
              event.stopPropagation()
              void onOpenInBrowser?.(entry.relativePath)
            }}
          >
            <Globe size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    </li>
  )
}

function TreeEntry({
  entry,
  depth,
  onOpenFile,
  onOpenPinnedFile,
  onOpenInBrowser,
  onOpenContextMenu,
  pendingPath,
}: TreeEntryProps & {
  readonly onOpenContextMenu: (
    event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>,
    entry: DirectoryEntry,
    expanded: boolean,
  ) => void
}) {
  const workspace = useProjectWorkspace()
  const expanded = workspace.expandedDirectories.has(entry.relativePath)
  const children = workspace.directories[entry.relativePath]?.entries ?? []
  if (entry.kind === 'directory') {
    const gitIgnored = entry.gitIgnored === true
    return (
      <li>
        <button
          className="tree-row"
          style={{ paddingInlineStart: `${String(8 + depth * 14)}px` }}
          type="button"
          data-git-ignored={gitIgnored ? 'true' : undefined}
          title={gitIgnored ? `${entry.relativePath}（已被 Git 忽略）` : entry.relativePath}
          aria-label={`${entry.name}，${describeFileIcon(entry).label}`}
          aria-expanded={expanded}
          aria-keyshortcuts="Shift+F10"
          onClick={() => {
            void workspace.toggleDirectory(entry.relativePath)
          }}
          onContextMenu={event => {
            onOpenContextMenu(event, entry, expanded)
          }}
          onKeyDown={event => {
            if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
            onOpenContextMenu(event, entry, expanded)
          }}
        >
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <FileTreeIcon entry={entry} expanded={expanded} />
          <span className="tree-row__name">{entry.name}</span>
        </button>
        {expanded && children.length > 0 && (
          <ul>
            {children.map(child => (
              <TreeEntry
                key={child.relativePath}
                entry={child}
                depth={depth + 1}
                onOpenFile={onOpenFile}
                onOpenPinnedFile={onOpenPinnedFile}
                onOpenInBrowser={onOpenInBrowser}
                onOpenContextMenu={onOpenContextMenu}
                pendingPath={pendingPath}
              />
            ))}
          </ul>
        )}
      </li>
    )
  }
  return (
    <TreeFileEntry
      entry={entry}
      depth={depth}
      onOpenFile={onOpenFile}
      onOpenPinnedFile={onOpenPinnedFile}
      onOpenInBrowser={onOpenInBrowser}
      onOpenContextMenu={onOpenContextMenu}
      pendingPath={pendingPath}
    />
  )
}

/**
 * 渲染当前项目的可折叠文件树及底部索引状态提示。
 * 支持单击编辑/图片预览，以及对 HTML、PDF 等可预览文件触发内置浏览器打开。
 */
export function ProjectFileTree({
  onOpenFile,
  onOpenPinnedFile,
  onOpenInBrowser,
  persistScroll = true,
  pendingPath = null,
}: {
  readonly onOpenFile: (relativePath: string) => void | Promise<unknown>
  readonly onOpenPinnedFile?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onOpenInBrowser?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly persistScroll?: boolean
  readonly pendingPath?: string | null
}) {
  const workspace = useProjectWorkspace()
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const root = workspace.directories['']
  const handleEntryContextMenu = (
    event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>,
    entry: DirectoryEntry,
    expanded: boolean,
  ) => {
    event.preventDefault()
    event.stopPropagation()
    const canPreviewInBrowser =
      entry.kind === 'file' &&
      onOpenInBrowser !== undefined &&
      isBrowserPreviewablePath(entry.relativePath)
    const directBrowserOpen = canPreviewInBrowser && isBrowserDirectOpenPath(entry.relativePath)
    const point = resolveContextMenuPoint(event)
    openContextMenu({
      x: point.x,
      y: point.y,
      label: `${entry.name} 操作`,
      restoreFocusTo: event.currentTarget,
      items: buildTreeEntryContextMenuItems({
        entry,
        expanded,
        canPreviewInBrowser,
        directBrowserOpen,
        projectCwd: workspace.projectCwd,
        onOpenFile,
        onOpenPinnedFile,
        onOpenInBrowser,
        onToggleDirectory: workspace.toggleDirectory,
        onRevealPath: workspace.revealPath,
      }),
    })
  }
  const treeRef = useRef<HTMLUListElement>(null)
  const hasEntries = root !== undefined && root.entries.length > 0
  const readScrollRef = useRef<() => { readonly left: number; readonly top: number }>(() => ({
    left: workspace.treeScrollLeft,
    top: workspace.treeScrollTop,
  }))
  readScrollRef.current = () =>
    workspace.readTreeScroll?.() ?? {
      left: workspace.treeScrollLeft,
      top: workspace.treeScrollTop,
    }
  const restoreRevision = workspace.treeScrollRestoreRevision ?? 0
  // 仅在挂载、文件树首次就绪或项目切换/磁盘恢复时单向回放滚动位置，绝不跟随实时滚动反写 DOM，避免平滑滚轮或缩放取整引发抽搐死循环。
  useEffect(() => {
    if (!persistScroll || !hasEntries) return
    const tree = treeRef.current
    if (tree === null) return
    const saved = readScrollRef.current()
    if (Math.abs(tree.scrollLeft - saved.left) > 1) {
      tree.scrollLeft = saved.left
    }
    if (Math.abs(tree.scrollTop - saved.top) > 1) {
      tree.scrollTop = saved.top
    }
  }, [persistScroll, hasEntries, restoreRevision])
  return (
    <>
      {root === undefined && (
        <p className="navigation-empty">
          {workspace.loading ? '正在读取文件树…' : '当前项目没有可显示的文件树。'}
        </p>
      )}
      {root !== undefined && root.entries.length === 0 && (
        <p className="navigation-empty">当前项目目录为空。</p>
      )}
      {hasEntries && (
        <ul
          ref={treeRef}
          className="file-tree"
          onScroll={
            persistScroll
              ? event => {
                  workspace.updateTreeScroll(
                    event.currentTarget.scrollLeft,
                    event.currentTarget.scrollTop,
                  )
                }
              : undefined
          }
        >
          {root.entries.map(entry => (
            <TreeEntry
              key={entry.relativePath}
              entry={entry}
              depth={0}
              onOpenFile={onOpenFile}
              onOpenPinnedFile={onOpenPinnedFile}
              onOpenInBrowser={onOpenInBrowser}
              onOpenContextMenu={handleEntryContextMenu}
              pendingPath={pendingPath}
            />
          ))}
        </ul>
      )}
      {contextMenuNode}
      {root?.truncated && <p className="navigation-note">目录项目过多，仅显示前 1000 项。</p>}
      {workspace.fileIndexStatus.phase === 'building' && (
        <p className="navigation-note">正在建立文件索引…</p>
      )}
      {workspace.fileIndexStatus.phase === 'partial' && (
        <p className="navigation-note">文件索引只完成了一部分。</p>
      )}
      {workspace.fileIndexStatus.phase === 'error' && (
        <p className="navigation-error">
          {workspace.fileIndexStatus.message ?? '文件索引暂不可用。'}
        </p>
      )}
    </>
  )
}
