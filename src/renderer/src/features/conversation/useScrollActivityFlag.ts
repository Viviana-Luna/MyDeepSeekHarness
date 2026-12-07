/**
 * 滚动活动 DOM 标记 Hook：在滚动期间直接于滚动容器写入 `data-scrolling="true"` 并在静止后清除，
 * 供 CSS 在滚动帧暂停 `background-position` 等非合成层动画，全程零 React 重渲染。
 * 运行在 renderer；仅维护单个延时定时器，组件卸载时自动清理。
 */
import { useCallback, useEffect, useRef } from 'react'

const SCROLL_IDLE_MS = 160

/** 返回无状态的滚动标记函数，在连续滚动期间维持 `data-scrolling="true"` 直至静止。 */
export function useScrollActivityFlag(): (element: HTMLElement | null) => void {
  const timerRef = useRef<number | null>(null)
  const elementRef = useRef<HTMLElement | null>(null)

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      if (elementRef.current !== null) {
        delete elementRef.current.dataset.scrolling
        elementRef.current = null
      }
    },
    [],
  )

  return useCallback((element: HTMLElement | null) => {
    if (element === null) return
    if (elementRef.current !== null && elementRef.current !== element) {
      delete elementRef.current.dataset.scrolling
    }
    elementRef.current = element
    if (element.dataset.scrolling !== 'true') {
      element.dataset.scrolling = 'true'
    }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      if (elementRef.current !== null) {
        delete elementRef.current.dataset.scrolling
      }
    }, SCROLL_IDLE_MS)
  }, [])
}
