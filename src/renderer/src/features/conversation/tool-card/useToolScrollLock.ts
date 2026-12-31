/**
 * 工具内容滚动锁定钩子：默认禁止工具代码块与输出面板抢占外层对话流滚轮，
 * 仅在用户左键点击或键盘聚焦内容区后开启局部滚动，失焦、移出或按 Escape 时自动收回。
 * 运行在 renderer；仅在激活态挂接全局捕获型 pointerdown 监听，卸载或失活时立即移除。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'

/** 标记受点击滚动锁控制的工具内部滚动容器属性名。 */
export const TOOL_SCROLL_VIEWPORT_ATTR = 'data-tool-scroll-viewport'

/** 受控工具内容容器需要透传的 DOM 属性与事件处理器。 */
export interface ToolScrollScopeProps<T extends HTMLElement = HTMLDivElement> {
  readonly 'data-tool-scroll-active': 'true' | 'false'
  readonly 'data-has-overflow'?: 'true' | undefined
  readonly tabIndex: number
  readonly onPointerEnter: () => void
  readonly onPointerDown: (event: ReactPointerEvent<T>) => void
  readonly onFocus: (event: FocusEvent<T>) => void
  readonly onBlur: (event: FocusEvent<T>) => void
  readonly onMouseLeave: (event: MouseEvent<T>) => void
  readonly onKeyDown: (event: KeyboardEvent<T>) => void
}

/** `useToolScrollLock` 的返回值。 */
export interface ToolScrollLockResult<T extends HTMLElement = HTMLDivElement> {
  readonly ref: RefObject<T | null>
  readonly active: boolean
  readonly hasOverflow: boolean
  readonly scopeProps: ToolScrollScopeProps<T>
}

function hasScrollableViewport(root: HTMLElement | null): boolean {
  if (root === null) return false
  const selector = `[${TOOL_SCROLL_VIEWPORT_ATTR}]`
  const viewports = root.matches(selector)
    ? [root]
    : [...root.querySelectorAll<HTMLElement>(selector)]
  return viewports.some(
    viewport =>
      viewport.scrollHeight > viewport.clientHeight + 1 ||
      viewport.scrollWidth > viewport.clientWidth + 1,
  )
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('button, a') !== null
}

/** 为展开的工具内容提供「点击激活滚动、移出/外部点击自动释放」的生命周期状态。 */
export function useToolScrollLock<
  T extends HTMLElement = HTMLDivElement,
>(): ToolScrollLockResult<T> {
  const ref = useRef<T | null>(null)
  const [active, setActive] = useState(false)
  const [hasOverflow, setHasOverflow] = useState(false)

  const refreshOverflow = useCallback(() => {
    const next = hasScrollableViewport(ref.current)
    setHasOverflow(current => (current === next ? current : next))
  }, [])

  useEffect(() => {
    if (!active) return
    const onDocumentPointerDown = (event: PointerEvent) => {
      const root = ref.current
      if (root !== null && event.target instanceof Node && root.contains(event.target)) return
      setActive(false)
    }
    document.addEventListener('pointerdown', onDocumentPointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', onDocumentPointerDown, true)
    }
  }, [active])

  const scopeProps: ToolScrollScopeProps<T> = {
    'data-tool-scroll-active': active ? 'true' : 'false',
    'data-has-overflow': hasOverflow ? 'true' : undefined,
    tabIndex: -1,
    onPointerEnter: refreshOverflow,
    onPointerDown: event => {
      if (event.button !== 0 || isInteractiveTarget(event.target)) return
      refreshOverflow()
      setActive(true)
    },
    onFocus: event => {
      if (isInteractiveTarget(event.target)) return
      refreshOverflow()
      setActive(true)
    },
    onBlur: event => {
      const root = ref.current
      if (event.relatedTarget instanceof Node && root?.contains(event.relatedTarget)) return
      setActive(false)
    },
    onMouseLeave: event => {
      if (event.buttons === 0) setActive(false)
    },
    onKeyDown: event => {
      if (event.key !== 'Escape' || !active) return
      event.stopPropagation()
      setActive(false)
    },
  }

  return { ref, active, hasOverflow, scopeProps }
}
