/**
 * 容器最小宽度监测 Hook：运行于 renderer，通过 `ResizeObserver` 按元素实际宽度
 * 判断内容是否满足展示阈值。卸载或参数变化时自动断开观察器。
 */
import { useLayoutEffect, useState, type RefObject } from 'react'

/**
 * 判断目标元素的内容宽度是否不小于 `minWidth`。
 * 尚未完成布局或测试环境测得 `clientWidth <= 0` 时按放得下处理；仅在跨越阈值时触发状态更新。
 */
export function useElementWidthAtLeast<T extends HTMLElement>(
  ref: RefObject<T | null>,
  minWidth: number,
): boolean {
  const [matches, setMatches] = useState(true)

  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return

    const syncWidth = () => {
      const width = element.clientWidth
      if (width <= 0) return
      const nextMatches = width >= minWidth
      setMatches(previous => (previous === nextMatches ? previous : nextMatches))
    }

    syncWidth()
    if (typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(syncWidth)
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [minWidth, ref])

  return matches
}
