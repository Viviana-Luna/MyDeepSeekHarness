/**
 * 输入区壳层布局标记同步 Hook：仅观察当前 `.composer-dock` 局部子树，
 * 将读数条、工作区胶囊与待办列表的存在状态同步为根容器 `.app-shell` 的 `data-*` 属性，
 * 避免在 `.app-shell` 根节点使用 `:has()` 导致长会话流式更新时触发整树样式重匹配。
 * 运行在 renderer；持有局部 MutationObserver，组件卸载时断开并重算壳层属性。
 */
import { useLayoutEffect, type RefObject } from 'react'

function syncShellFlags(shell: HTMLElement): void {
  const docks = [...shell.querySelectorAll<HTMLElement>('.composer-dock')].filter(
    dock => dock.closest('[hidden]') === null && dock.closest('[inert]') === null,
  )
  let hasReadings = false
  let hasWorkspaceBar = false
  let hasTodos = false
  let hasTodoList = false
  for (const dock of docks) {
    if (!hasReadings && dock.querySelector('[data-composer-readings]') !== null) hasReadings = true
    if (!hasWorkspaceBar && dock.querySelector('.composer-workspace-bar') !== null) {
      hasWorkspaceBar = true
    }
    if (!hasTodos && dock.querySelector('.todo-card') !== null) hasTodos = true
    if (!hasTodoList && dock.querySelector('.todo-card__list') !== null) hasTodoList = true
  }
  toggleDataFlag(shell, 'composerHasReadings', hasReadings)
  toggleDataFlag(shell, 'composerHasWorkspaceBar', hasWorkspaceBar)
  toggleDataFlag(shell, 'composerHasTodos', hasTodos)
  toggleDataFlag(shell, 'composerTodosExpanded', hasTodoList)
}

function toggleDataFlag(element: HTMLElement, key: string, active: boolean): void {
  if (active) {
    if (element.dataset[key] !== 'true') element.dataset[key] = 'true'
    return
  }
  if (key in element.dataset) delete element.dataset[key]
}

/** 监听指定 `.composer-dock` 的局部节点变动并同步最近的 `.app-shell` 布局属性。 */
export function useComposerDockShellFlags(
  dockRef: RefObject<HTMLElement | null>,
  enabled = true,
): void {
  useLayoutEffect(() => {
    const dock = dockRef.current
    const shell = dock?.closest<HTMLElement>('.app-shell') ?? null
    if (!dock || !shell) return
    syncShellFlags(shell)
    if (!enabled || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => {
      syncShellFlags(shell)
    })
    observer.observe(dock, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-composer-readings', 'class', 'hidden'],
    })
    return () => {
      observer.disconnect()
      syncShellFlags(shell)
    }
  }, [dockRef, enabled])
}
