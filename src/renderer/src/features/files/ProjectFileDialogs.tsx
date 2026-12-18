/**
 * 工作台常驻文件查找对话框宿主：运行在 renderer。
 * 统一挂载 QuickOpenDialog 与 ProjectSearchDialog 并监听全局 Cmd/Ctrl+P 与 Cmd/Ctrl+Shift+F，
 * 使快捷键在切换左侧栏或折叠导航时持续生效；卸载时移除文档级键盘监听。
 */
import { useEffect } from 'react'
import {
  isShortcutRecordingActive,
  matchKeyboardEvent,
  resolveBrowserPlatform,
  resolveShortcut,
} from '../../../../shared/shortcuts.ts'
import { useOptionalDesktopShortcuts } from '../../hooks/useWorkspaceSelector.ts'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { ProjectSearchDialog } from './ProjectSearchDialog.tsx'
import { QuickOpenDialog } from './QuickOpenDialog.tsx'

function hasVisibleModalDialog(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open]')].some(node =>
    node.checkVisibility?.(),
  )
}

/** 常驻渲染快速打开与项目内容搜索对话框，并绑定全局文件搜索快捷键。 */
export function ProjectFileDialogs() {
  const workspace = useProjectWorkspace()
  const shortcuts = useOptionalDesktopShortcuts()
  const hasRoot = workspace.directories[''] !== undefined
  const { openQuickOpen, openProjectSearch, closeQuickOpen, closeProjectSearch } = workspace

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isShortcutRecordingActive() || event.isComposing || !hasRoot) return
      const platform = resolveBrowserPlatform()
      if (matchKeyboardEvent(event, resolveShortcut('quickOpen', shortcuts, platform), platform)) {
        if (hasVisibleModalDialog()) return
        event.preventDefault()
        openQuickOpen()
      } else if (
        matchKeyboardEvent(event, resolveShortcut('projectSearch', shortcuts, platform), platform)
      ) {
        if (hasVisibleModalDialog()) return
        event.preventDefault()
        openProjectSearch()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [hasRoot, openProjectSearch, openQuickOpen, shortcuts])

  return (
    <>
      <QuickOpenDialog open={workspace.quickOpenOpen} onClose={closeQuickOpen} />
      <ProjectSearchDialog open={workspace.projectSearchOpen} onClose={closeProjectSearch} />
    </>
  )
}
