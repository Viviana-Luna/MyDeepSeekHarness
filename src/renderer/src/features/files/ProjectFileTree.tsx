/**
 * 项目文件树视图组件：运行在 renderer。
 * 渲染当前项目的可折叠目录树、语义文件图标、Git 忽略弱化标记、内置浏览器预览入口与玻璃右键菜单，
 * 并以单向恢复版本同步滚动位置；卸载时由 `useContextMenu` 释放局部浮层。
 */
import {
  Atom,
  ChevronDown,
  ChevronRight,
  Container,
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
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useRef, type KeyboardEvent, type MouseEvent, type RefObject } from 'react'
import { isBrowserDirectOpenPath, isBrowserPreviewablePath } from '../../../../shared/browser.ts'
import { resolveContextMenuPoint, useContextMenu } from '../../shared/ui/AppContextMenu.tsx'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import type { DirectoryEntry, FileIndexStatus } from '../project-workspace/project-types.ts'
import { describeFileIcon, type FileIconName } from './file-icon-registry.ts'
import {
  buildTreeEntryContextMenuItems,
  buildTreeRootContextMenuItems,
  type FileTreeMutationHandlers,
} from './file-tree-context-menu.tsx'

const ICON_COMPONENTS: Readonly<Record<FileIconName, LucideIcon>> = Object.freeze({
  archive: FileArchive,
  code: FileCode2,
  config: FileCog,
  container: Container,
  data: Database,
  file: File,
  folder: Folder,
  'folder-archive': FolderArchive,
  'folder-assets': FolderOpenDot,
  'folder-build': FolderOutput,
  'folder-config': FolderCog,
  'folder-docs': FolderKanban,
  'folder-source': FolderCode,
  'folder-test': FolderSearch,
  'folder-sensitive': FolderKey,
  image: FileImage,
  lock: FileLock2,
  markdown: FileText,
  react: Atom,
  symlink: FileSymlink,
  terminal: FileTerminal,
  text: FileType,
})

type TreeRowTriggerEvent = MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>

interface TreeInteractionCallbacks {
  readonly onOpenFile: (relativePath: string) => void | Promise<unknown>
  readonly onOpenPinnedFile?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onOpenInBrowser?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onOpenContextMenu: (
    event: TreeRowTriggerEvent,
    entry: DirectoryEntry,
    expanded: boolean,
  ) => void
  readonly pendingPath: string | null
}

function isContextMenuShortcut(event: KeyboardEvent<HTMLButtonElement>): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')
}

function formatEntryTooltip(entry: DirectoryEntry): string {
  if (entry.kind === 'symlink') {
    return `${entry.relativePath}（为避免越过项目边界，暂不跟随符号链接）`
  }
  if (entry.gitIgnored === true) {
    return `${entry.relativePath}（已被 Git 忽略）`
  }
  return entry.relativePath
}

function EntryIcon({
  entry,
  expanded,
}: {
  readonly entry: DirectoryEntry
  readonly expanded: boolean
}) {
  const descriptor = describeFileIcon(entry)
  const Icon =
    entry.kind === 'directory' && expanded ? FolderOpen : ICON_COMPONENTS[descriptor.icon]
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

function TreeLeafRow({
  entry,
  depth,
  interactions,
}: {
  readonly entry: DirectoryEntry
  readonly depth: number
  readonly interactions: TreeInteractionCallbacks
}) {
  const workspace = useProjectWorkspace()
  const isSelected = workspace.selectedFile?.relativePath === entry.relativePath
  const buttonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!isSelected) return
    buttonRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [isSelected])

  const isPending = interactions.pendingPath === entry.relativePath
  const canPreviewInBrowser =
    entry.kind === 'file' &&
    interactions.onOpenInBrowser !== undefined &&
    isBrowserPreviewablePath(entry.relativePath)
  const isDirectBrowserOpen = canPreviewInBrowser && isBrowserDirectOpenPath(entry.relativePath)
  const isGitIgnored = entry.gitIgnored === true
  const iconDescriptor = describeFileIcon(entry)
  const rowClassName = isSelected ? 'tree-row is-selected' : 'tree-row'
  const shellClassName = isSelected ? 'tree-row-shell is-selected' : 'tree-row-shell'

  return (
    <li>
      <div className={shellClassName} data-git-ignored={isGitIgnored ? 'true' : undefined}>
        <button
          ref={buttonRef}
          className={rowClassName}
          style={{ paddingInlineStart: `${String(22 + depth * 14)}px` }}
          type="button"
          disabled={entry.kind === 'symlink'}
          data-git-ignored={isGitIgnored ? 'true' : undefined}
          aria-busy={isPending || undefined}
          aria-current={isSelected ? 'page' : undefined}
          aria-keyshortcuts="Shift+F10"
          aria-label={`${entry.name}，${iconDescriptor.label}`}
          title={formatEntryTooltip(entry)}
          onClick={event => {
            if (isPending || event.detail > 1) return
            if (isDirectBrowserOpen) void interactions.onOpenInBrowser?.(entry.relativePath)
            else void interactions.onOpenFile(entry.relativePath)
          }}
          onDoubleClick={
            isDirectBrowserOpen || interactions.onOpenPinnedFile === undefined
              ? undefined
              : () => {
                  void interactions.onOpenPinnedFile?.(entry.relativePath)
                }
          }
          onContextMenu={event => {
            interactions.onOpenContextMenu(event, entry, false)
          }}
          onKeyDown={event => {
            if (isContextMenuShortcut(event)) interactions.onOpenContextMenu(event, entry, false)
          }}
        >
          {isPending ? (
            <LoaderCircle className="spin" size={15} aria-hidden="true" />
          ) : (
            <EntryIcon entry={entry} expanded={false} />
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
              void interactions.onOpenInBrowser?.(entry.relativePath)
            }}
          >
            <Globe size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    </li>
  )
}

function TreeNode({
  entry,
  depth,
  interactions,
}: {
  readonly entry: DirectoryEntry
  readonly depth: number
  readonly interactions: TreeInteractionCallbacks
}) {
  const workspace = useProjectWorkspace()
  if (entry.kind !== 'directory') {
    return <TreeLeafRow entry={entry} depth={depth} interactions={interactions} />
  }

  const isExpanded = workspace.expandedDirectories.has(entry.relativePath)
  const children = workspace.directories[entry.relativePath]?.entries ?? []
  const isGitIgnored = entry.gitIgnored === true
  const iconDescriptor = describeFileIcon(entry)

  return (
    <li>
      <button
        className="tree-row"
        style={{ paddingInlineStart: `${String(8 + depth * 14)}px` }}
        type="button"
        data-git-ignored={isGitIgnored ? 'true' : undefined}
        title={formatEntryTooltip(entry)}
        aria-label={`${entry.name}，${iconDescriptor.label}`}
        aria-expanded={isExpanded}
        aria-keyshortcuts="Shift+F10"
        onClick={() => {
          void workspace.toggleDirectory(entry.relativePath)
        }}
        onContextMenu={event => {
          interactions.onOpenContextMenu(event, entry, isExpanded)
        }}
        onKeyDown={event => {
          if (isContextMenuShortcut(event)) interactions.onOpenContextMenu(event, entry, isExpanded)
        }}
      >
        {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <EntryIcon entry={entry} expanded={isExpanded} />
        <span className="tree-row__name">{entry.name}</span>
      </button>
      {isExpanded && children.length > 0 && (
        <ul>
          {children.map(child => (
            <TreeNode
              key={child.relativePath}
              entry={child}
              depth={depth + 1}
              interactions={interactions}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

function TreeStatusNotes({
  truncated,
  indexStatus,
}: {
  readonly truncated: boolean
  readonly indexStatus: FileIndexStatus
}) {
  return (
    <>
      {truncated && <p className="navigation-note">目录项目过多，仅显示前 1000 项。</p>}
      {indexStatus.phase === 'building' && <p className="navigation-note">正在建立文件索引…</p>}
      {indexStatus.phase === 'partial' && (
        <p className="navigation-note">文件索引只完成了一部分。</p>
      )}
      {indexStatus.phase === 'error' && (
        <p className="navigation-error">{indexStatus.message ?? '文件索引暂不可用。'}</p>
      )}
    </>
  )
}

function useTreeScrollRestore(options: {
  readonly treeRef: RefObject<HTMLUListElement | null>
  readonly persistScroll: boolean
  readonly hasEntries: boolean
  readonly restoreRevision: number
  readonly readSavedScroll: () => { readonly left: number; readonly top: number }
}) {
  const { treeRef, persistScroll, hasEntries, restoreRevision, readSavedScroll } = options
  const readerRef = useRef(readSavedScroll)
  readerRef.current = readSavedScroll

  // 仅在首次挂载、目录就绪或恢复版本号递增时单向回放滚动位置，绝不跟随实时滚动反写 DOM 造成平滑滚轮回弹。
  useEffect(() => {
    if (!persistScroll || !hasEntries) return
    const listElement = treeRef.current
    if (listElement === null) return
    const saved = readerRef.current()
    if (Math.abs(listElement.scrollLeft - saved.left) > 1) {
      listElement.scrollLeft = saved.left
    }
    if (Math.abs(listElement.scrollTop - saved.top) > 1) {
      listElement.scrollTop = saved.top
    }
  }, [hasEntries, persistScroll, restoreRevision, treeRef])
}

/**
 * 渲染当前项目的可折叠文件树及底部索引状态提示。
 * 支持单击编辑/图片预览、双击固定标签，以及对 HTML、PDF 等可预览文件触发内置浏览器打开。
 */
export function ProjectFileTree({
  onOpenFile,
  onOpenPinnedFile,
  onOpenInBrowser,
  mutations,
  persistScroll = true,
  pendingPath = null,
}: {
  readonly onOpenFile: (relativePath: string) => void | Promise<unknown>
  readonly onOpenPinnedFile?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly onOpenInBrowser?: ((relativePath: string) => void | Promise<unknown>) | undefined
  readonly mutations?: FileTreeMutationHandlers | undefined
  readonly persistScroll?: boolean
  readonly pendingPath?: string | null
}) {
  const workspace = useProjectWorkspace()
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const treeRef = useRef<HTMLUListElement>(null)
  const rootListing = workspace.directories['']
  const hasEntries = rootListing !== undefined && rootListing.entries.length > 0

  useTreeScrollRestore({
    treeRef,
    persistScroll,
    hasEntries,
    restoreRevision: workspace.treeScrollRestoreRevision ?? 0,
    readSavedScroll: () =>
      workspace.readTreeScroll?.() ?? {
        left: workspace.treeScrollLeft,
        top: workspace.treeScrollTop,
      },
  })

  const openEntryContextMenu = (
    event: TreeRowTriggerEvent,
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
        mutations,
      }),
    })
  }

  const openRootContextMenu = (event: MouseEvent<HTMLElement>) => {
    if (rootListing === undefined) return
    const items = buildTreeRootContextMenuItems(mutations)
    if (items.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const point = resolveContextMenuPoint(event)
    openContextMenu({
      x: point.x,
      y: point.y,
      label: '项目根目录操作',
      items,
    })
  }

  const interactions: TreeInteractionCallbacks = {
    onOpenFile,
    onOpenPinnedFile,
    onOpenInBrowser,
    onOpenContextMenu: openEntryContextMenu,
    pendingPath,
  }

  return (
    <>
      {rootListing === undefined && (
        <p className="navigation-empty">
          {workspace.loading ? '正在读取文件树…' : '当前项目没有可显示的文件树。'}
        </p>
      )}
      {rootListing !== undefined && !hasEntries && (
        <p className="navigation-empty" onContextMenu={openRootContextMenu}>
          当前项目目录为空。
        </p>
      )}
      {hasEntries && (
        <ul
          ref={treeRef}
          className="file-tree"
          onContextMenu={openRootContextMenu}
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
          {rootListing.entries.map(entry => (
            <TreeNode
              key={entry.relativePath}
              entry={entry}
              depth={0}
              interactions={interactions}
            />
          ))}
        </ul>
      )}
      {contextMenuNode}
      <TreeStatusNotes
        truncated={rootListing?.truncated === true}
        indexStatus={workspace.fileIndexStatus}
      />
    </>
  )
}
