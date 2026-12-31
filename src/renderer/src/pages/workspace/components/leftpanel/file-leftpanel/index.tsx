/**
 * 文件模式左侧导航栏：运行在 renderer。
 * 提供新建文件/目录、快速打开、项目内容搜索、刷新操作与项目文件树渲染。
 */
import { FilePlus, FolderPlus, RefreshCw, Search, SearchCode } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  formatShortcutDisplay,
  isShortcutRecordingActive,
  matchKeyboardEvent,
  resolveBrowserPlatform,
  resolveShortcut,
} from '../../../../../../../shared/shortcuts.ts'
import { useWorkspaceStore } from '../../../../../hooks/useWorkspace.ts'
import { useOptionalDesktopShortcuts } from '../../../../../hooks/useWorkspaceSelector.ts'
import { useProjectWorkspace } from '../../../../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceTabs } from '../../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { IconButton } from '../../../../../shared/ui/IconButton.tsx'
import { ProjectPathSwitcher } from '../../../../../shared/ui/ProjectPathSwitcher.tsx'
import { QuickOpenDialog } from '../../../../../features/files/QuickOpenDialog.tsx'
import { ProjectSearchDialog } from '../../../../../features/files/ProjectSearchDialog.tsx'
import {
  FileCrudDialogs,
  type FileCrudDialogState,
} from '../../../../../features/files/FileCrudDialogs.tsx'
import { ProjectFileTree } from '../../../../../features/files/ProjectFileTree.tsx'
import type { FileTreeMutationHandlers } from '../../../../../features/files/file-tree-context-menu.tsx'
import '../../../../../features/files/files.css'

function FileLeftPanelActions({
  canMutateFiles,
  hasRoot,
  loading,
  quickOpenHint,
  projectSearchHint,
  onCreateFile,
  onCreateDirectory,
  onQuickOpen,
  onProjectSearch,
  onRefresh,
}: {
  readonly canMutateFiles: boolean
  readonly hasRoot: boolean
  readonly loading: boolean
  readonly quickOpenHint: string
  readonly projectSearchHint: string
  readonly onCreateFile: () => void
  readonly onCreateDirectory: () => void
  readonly onQuickOpen: () => void
  readonly onProjectSearch: () => void
  readonly onRefresh: () => void
}) {
  return (
    <div className="navigation-mode__actions">
      <IconButton label="新建文件" disabled={!canMutateFiles} onClick={onCreateFile}>
        <FilePlus size={15} />
      </IconButton>
      <IconButton label="新建文件夹" disabled={!canMutateFiles} onClick={onCreateDirectory}>
        <FolderPlus size={15} />
      </IconButton>
      <IconButton
        label={quickOpenHint === '' ? '快速打开文件' : `快速打开文件（${quickOpenHint}）`}
        disabled={!hasRoot}
        onClick={onQuickOpen}
      >
        <Search size={15} />
      </IconButton>
      <IconButton
        label={projectSearchHint === '' ? '搜索项目内容' : `搜索项目内容（${projectSearchHint}）`}
        disabled={!hasRoot}
        onClick={onProjectSearch}
      >
        <SearchCode size={15} />
      </IconButton>
      <IconButton label="刷新项目文件" disabled={loading} onClick={onRefresh}>
        <RefreshCw className={loading ? 'spin' : ''} size={15} />
      </IconButton>
    </div>
  )
}

function useFileLeftCrud(workspace: ReturnType<typeof useProjectWorkspace>, hasRoot: boolean) {
  const [crudDialog, setCrudDialog] = useState<FileCrudDialogState | null>(null)
  const closeCrudDialog = useCallback(() => {
    setCrudDialog(null)
  }, [])
  const canMutateFiles =
    hasRoot &&
    workspace.createFile !== undefined &&
    workspace.createDirectory !== undefined &&
    workspace.renamePath !== undefined &&
    workspace.trashPath !== undefined
  const treeMutations = useMemo<FileTreeMutationHandlers | undefined>(() => {
    if (!canMutateFiles) return undefined
    return {
      onCreateFile: initialDir => {
        setCrudDialog({ kind: 'create-file', initialDir })
      },
      onCreateDirectory: initialDir => {
        setCrudDialog({ kind: 'create-directory', initialDir })
      },
      onRenameEntry: entry => {
        if (entry.kind === 'symlink') return
        setCrudDialog({ kind: 'rename', relativePath: entry.relativePath, entryKind: entry.kind })
      },
      onTrashEntry: entry => {
        if (entry.kind === 'symlink') return
        setCrudDialog({ kind: 'trash', relativePath: entry.relativePath, entryKind: entry.kind })
      },
      onRefresh: () => {
        void workspace.refresh()
      },
    }
  }, [canMutateFiles, workspace])
  return { crudDialog, setCrudDialog, closeCrudDialog, canMutateFiles, treeMutations }
}

/** 渲染文件模式左栏（工具栏、多路径切换、文件树与文件增删改弹窗）。 */
export function FileLeftPanel() {
  const store = useWorkspaceStore()
  const shortcuts = useOptionalDesktopShortcuts()
  const workspace = useProjectWorkspace()
  const tabs = useWorkspaceTabs()
  const root = workspace.directories['']
  const platform = resolveBrowserPlatform()
  const quickOpenHint = formatShortcutDisplay(
    resolveShortcut('quickOpen', shortcuts, platform),
    platform,
  )
  const projectSearchHint = formatShortcutDisplay(
    resolveShortcut('projectSearch', shortcuts, platform),
    platform,
  )
  const usesGlobalDialogs =
    typeof workspace.openQuickOpen === 'function' &&
    typeof workspace.openProjectSearch === 'function'
  const [localQuickOpen, setLocalQuickOpen] = useState(false)
  const [localProjectSearch, setLocalProjectSearch] = useState(false)
  const closeQuickOpen = useCallback(() => {
    setLocalQuickOpen(false)
  }, [])
  const closeProjectSearch = useCallback(() => {
    setLocalProjectSearch(false)
  }, [])
  const { crudDialog, setCrudDialog, closeCrudDialog, canMutateFiles, treeMutations } =
    useFileLeftCrud(workspace, root !== undefined)
  const triggerQuickOpen = useCallback(() => {
    if (usesGlobalDialogs) workspace.openQuickOpen()
    else setLocalQuickOpen(true)
  }, [usesGlobalDialogs, workspace])
  const triggerProjectSearch = useCallback(() => {
    if (usesGlobalDialogs) workspace.openProjectSearch()
    else setLocalProjectSearch(true)
  }, [usesGlobalDialogs, workspace])
  const openInBrowser = useCallback(
    async (relativePath: string) => {
      const project = store.selectedProject()
      if (project?.projectAccessId === undefined || tabs === null) return
      const opened = await tabs.openBrowserFile({
        projectId: project.id,
        projectAccessId: project.projectAccessId,
        relativePath,
      })
      if (opened) store.setView('browser')
    },
    [store, tabs],
  )
  const canOpenInBrowser =
    tabs !== null &&
    window.dshDesktop?.browser !== undefined &&
    store.selectedProject()?.projectAccessId !== undefined
  useEffect(() => {
    if (usesGlobalDialogs) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isShortcutRecordingActive() || event.isComposing) return
      if (matchKeyboardEvent(event, resolveShortcut('quickOpen', shortcuts, platform), platform)) {
        event.preventDefault()
        setLocalQuickOpen(true)
      } else if (
        matchKeyboardEvent(event, resolveShortcut('projectSearch', shortcuts, platform), platform)
      ) {
        event.preventDefault()
        setLocalProjectSearch(true)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [platform, shortcuts, usesGlobalDialogs])
  return (
    <section className="navigation-mode" aria-label="项目文件树">
      <header className="navigation-mode__header">
        <div>
          <strong>项目文件</strong>
        </div>
        <FileLeftPanelActions
          canMutateFiles={canMutateFiles}
          hasRoot={root !== undefined}
          loading={workspace.loading}
          quickOpenHint={quickOpenHint}
          projectSearchHint={projectSearchHint}
          onCreateFile={() => {
            setCrudDialog({ kind: 'create-file', initialDir: '' })
          }}
          onCreateDirectory={() => {
            setCrudDialog({ kind: 'create-directory', initialDir: '' })
          }}
          onQuickOpen={triggerQuickOpen}
          onProjectSearch={triggerProjectSearch}
          onRefresh={() => {
            void workspace.refresh()
          }}
        />
      </header>
      <ProjectPathSwitcher variant="panel" />
      <ProjectFileTree
        onOpenFile={workspace.openFile}
        onOpenPinnedFile={workspace.openPinnedFile}
        onOpenInBrowser={canOpenInBrowser ? openInBrowser : undefined}
        mutations={treeMutations}
      />
      <FileCrudDialogs
        state={crudDialog}
        onClose={closeCrudDialog}
        onCreateFile={async relativePath => {
          await workspace.createFile?.(relativePath)
        }}
        onCreateDirectory={async relativePath => {
          await workspace.createDirectory?.(relativePath)
        }}
        onRenamePath={async (relativePath, targetRelativePath) => {
          await workspace.renamePath?.(relativePath, targetRelativePath)
        }}
        onTrashPath={async relativePath => {
          await workspace.trashPath?.(relativePath)
        }}
      />
      {!usesGlobalDialogs && (
        <>
          <QuickOpenDialog open={localQuickOpen} onClose={closeQuickOpen} />
          <ProjectSearchDialog open={localProjectSearch} onClose={closeProjectSearch} />
        </>
      )}
    </section>
  )
}
