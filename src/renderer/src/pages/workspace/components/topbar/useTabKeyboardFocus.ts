/**
 * 顶栏标签键盘聚焦模态追踪 Hook：区分纯键盘导航与鼠标/触控点击，
 * 仅在键盘导航期间为 `.session-tabs-frame` 挂上 `data-keyboard-focus="true"`，
 * 避免鼠标点击、右键菜单关闭回焦或窗口切回时在标签外圈画出异常蓝框。
 * 运行在 renderer；卸载或顶栏隐藏时自动解绑全局监听并清理 DOM 标记。
 */
import { useEffect, type RefObject } from 'react'

const TAB_NAVIGATION_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Delete',
])

function shouldEnableKeyboardFocus(event: KeyboardEvent, frame: HTMLElement): boolean {
  // 排除 Alt+Tab / Ctrl+Tab / Cmd+Tab 等窗口或快捷切换组合，只把纯焦点漫游视作键盘聚焦态。
  if (event.key === 'Tab') return !event.altKey && !event.ctrlKey && !event.metaKey
  if (!TAB_NAVIGATION_KEYS.has(event.key)) return false
  const target = event.target instanceof Node ? event.target : document.activeElement
  return target instanceof Node && frame.contains(target)
}

/**
 * 同步 `.session-tabs-frame` 的键盘聚焦状态标记。
 * 鼠标/触控按下或窗口失焦隐藏会立刻清除该标记；按下纯 `Tab` 或在标签栏内使用方向键/`Home`/`End`/`Delete` 时启用。
 */
export function useTabKeyboardFocus(
  frameRef: RefObject<HTMLElement | null>,
  visible: boolean,
): void {
  useEffect(() => {
    const frame = frameRef.current
    if (!visible || frame === null) {
      delete frame?.dataset.keyboardFocus
      return
    }
    const clearKeyboardFocus = () => {
      delete frame.dataset.keyboardFocus
    }
    const handleVisibilityChange = () => {
      if (document.hidden) clearKeyboardFocus()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (shouldEnableKeyboardFocus(event, frame)) {
        frame.dataset.keyboardFocus = 'true'
      }
    }
    window.addEventListener('pointerdown', clearKeyboardFocus, true)
    window.addEventListener('blur', clearKeyboardFocus)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', clearKeyboardFocus, true)
      window.removeEventListener('blur', clearKeyboardFocus)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('keydown', handleKeyDown, true)
      delete frame.dataset.keyboardFocus
    }
  }, [frameRef, visible])
}
