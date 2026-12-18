import { RefreshCw, Search, SearchCode } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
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
import { ProjectFileTree } from '../../../../../features/files/ProjectFileTree.tsx'
import '../../../../../features/files/files.css'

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
        <div className="navigation-mode__actions">
          <IconButton
            label={quickOpenHint === '' ? '快速打开文件' : `快速打开文件（${quickOpenHint}）`}
            disabled={root === undefined}
            onClick={triggerQuickOpen}
          >
            <Search size={15} />
          </IconButton>
          <IconButton
            label={
              projectSearchHint === '' ? '搜索项目内容' : `搜索项目内容（${projectSearchHint}）`
            }
            disabled={root === undefined}
            onClick={triggerProjectSearch}
          >
            <SearchCode size={15} />
          </IconButton>
          <IconButton
            label="刷新项目文件"
            disabled={workspace.loading}
            onClick={() => {
              void workspace.refresh()
            }}
          >
            <RefreshCw className={workspace.loading ? 'spin' : ''} size={15} />
          </IconButton>
        </div>
      </header>
      <ProjectPathSwitcher variant="panel" />
      <ProjectFileTree
        onOpenFile={workspace.openFile}
        onOpenPinnedFile={workspace.openPinnedFile}
        onOpenInBrowser={canOpenInBrowser ? openInBrowser : undefined}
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
