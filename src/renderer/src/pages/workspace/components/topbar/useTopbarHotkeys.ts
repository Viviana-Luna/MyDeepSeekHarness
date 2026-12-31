/**
 * 顶部工作标签栏全局快捷键与原生应用菜单动作同步 Hook：
 * 统一响应关闭标签、保存文件与新建聊天/终端/浏览器快捷键及 `window.dshDesktop.onTabAction` 推送；
 * 存在可见对话框或正在录制快捷键时自动避让，macOS 无剩余标签按关闭键时收起窗口到托盘。
 * 运行在 renderer；持有全局 capture `keydown` 监听与预加载事件退订句柄，卸载时自动释放。
 */
import { useEffect, useRef } from 'react'
import {
  isShortcutRecordingActive,
  matchKeyboardEvent,
  resolveBrowserPlatform,
  resolveShortcut,
  type DesktopShortcutOverrides,
} from '../../../../../../shared/shortcuts.ts'
import type { CreatableWorkTabKind } from '../../../../features/workspace-tabs/useTabCreateActions.ts'
import type { WorkTab } from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'

/** `useTopbarHotkeys` 所需的工作区状态与动作句柄。 */
export interface TopbarHotkeysOptions {
  readonly selectedId: string | null
  readonly tabs: readonly WorkTab[]
  readonly activeView: string
  readonly resources: readonly WorkTab[]
  readonly shortcuts: DesktopShortcutOverrides | undefined
  readonly closeTab: (id: string) => void
  readonly createTab: (kind: CreatableWorkTabKind) => void
  readonly saveFile: (overwriteRevision?: string, path?: string) => Promise<unknown> | void
}

type ResolvedHotkeyCommand =
  'save' | 'new-session' | 'new-terminal' | 'new-browser' | 'close' | null

function hasVisibleDialog(): boolean {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open]')].some(node =>
    node.checkVisibility?.(),
  )
}

function saveFocusedDocument(state: TopbarHotkeysOptions): void {
  const activeElement = document.activeElement
  const focusedPath =
    activeElement instanceof HTMLElement
      ? (activeElement.closest<HTMLElement>('[data-file-path]')?.dataset.filePath ?? null)
      : null
  if (focusedPath !== null) {
    void state.saveFile(undefined, focusedPath)
    return
  }
  const activeTab = state.resources.find(item => item.id === state.selectedId)
  if (activeTab?.kind === 'file') {
    void state.saveFile(undefined, activeTab.description)
  }
}

function closeActiveTabOrHideWindow(state: TopbarHotkeysOptions, browserId?: string): void {
  const targetId = browserId ? `browser:${browserId}` : state.selectedId
  if (targetId !== null) {
    state.closeTab(targetId)
    return
  }
  // 空白「新会话」起草态且当前分组还有其他工作标签时，优先退回最近标签而非收起窗口。
  const isDraftConversation = state.activeView === 'conversation' || state.activeView === 'acp'
  if (state.tabs.length > 0 && isDraftConversation) {
    state.tabs.at(-1)?.select()
    return
  }
  // macOS 下所有标签均已关闭（例如已落回空白「新会话」）时，⌘W 将窗口收起到系统托盘。
  if (state.tabs.length === 0 && resolveBrowserPlatform() === 'darwin') {
    void window.dshDesktop?.window?.act?.('hide-to-tray')?.catch(() => undefined)
  }
}

function resolveKeyboardCommand(
  event: KeyboardEvent,
  shortcuts: DesktopShortcutOverrides | undefined,
): ResolvedHotkeyCommand {
  const platform = resolveBrowserPlatform()
  if (matchKeyboardEvent(event, resolveShortcut('saveFile', shortcuts, platform), platform)) {
    return 'save'
  }
  if (matchKeyboardEvent(event, resolveShortcut('newSession', shortcuts, platform), platform)) {
    return 'new-session'
  }
  if (matchKeyboardEvent(event, resolveShortcut('newTerminal', shortcuts, platform), platform)) {
    return 'new-terminal'
  }
  if (matchKeyboardEvent(event, resolveShortcut('newBrowser', shortcuts, platform), platform)) {
    return 'new-browser'
  }
  if (matchKeyboardEvent(event, resolveShortcut('closeTab', shortcuts, platform), platform)) {
    return 'close'
  }
  return null
}

function executeTabCommand(
  state: TopbarHotkeysOptions,
  command: Exclude<ResolvedHotkeyCommand, null>,
  browserId?: string,
): void {
  if (command === 'save') {
    saveFocusedDocument(state)
    return
  }
  if (command === 'new-session') {
    state.createTab('session')
    return
  }
  if (command === 'new-terminal') {
    state.createTab('terminal')
    return
  }
  if (command === 'new-browser') {
    state.createTab('browser')
    return
  }
  closeActiveTabOrHideWindow(state, browserId)
}

/** 绑定工作区标签相关的全局键盘快捷键与桌面应用菜单事件。 */
export function useTopbarHotkeys(options: TopbarHotkeysOptions): void {
  const stateRef = useRef(options)
  stateRef.current = options

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isShortcutRecordingActive() || event.isComposing) return
      const command = resolveKeyboardCommand(event, stateRef.current.shortcuts)
      if (command === null || hasVisibleDialog()) return
      event.preventDefault()
      event.stopImmediatePropagation()
      executeTabCommand(stateRef.current, command)
    }

    const unsubscribeAction = window.dshDesktop?.onTabAction?.(({ action, browserId }) => {
      if (hasVisibleDialog()) return
      if (
        action === 'save' ||
        action === 'new-session' ||
        action === 'new-terminal' ||
        action === 'new-browser' ||
        action === 'close'
      ) {
        executeTabCommand(stateRef.current, action, browserId)
      }
    })

    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      unsubscribeAction?.()
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [])
}
