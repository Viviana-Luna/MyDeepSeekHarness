/**
 * 原地交叉淡换文案组件：将外层进退场动画层与内层文本装饰层解耦，
 * 避免与调用方扫光动效发生 CSS 动画属性覆盖；切换时以错峰纵向轻滑与平滑宽度过渡消除两行重叠与胶囊跳变。
 * 运行在 renderer；卸载时自动清理退出定时器与宽度过渡动画。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import styles from './CrossfadeText.module.css'

/** 退场动画（150ms）完全不可见后的 DOM 清理延迟（毫秒），保留 30ms 缓冲避免早卸闪烁。 */
const EXIT_CLEANUP_MS = 180
/** 容器宽度平滑过渡时长（毫秒），与进退场错峰节奏同步。 */
const WIDTH_TRANSITION_MS = 300
/** 容器宽度过渡起始延迟（毫秒），让退场文案先淡出，避免长切短时在可见阶段被裁切。 */
const WIDTH_TRANSITION_DELAY_MS = 45
/** 宽度变化低于该像素阈值时不启动容器过渡，避免无意义重排。 */
const WIDTH_DIFF_EPSILON_PX = 0.5

/** 原地交叉淡换文案属性。 */
export interface CrossfadeTextProps {
  readonly text: string
  readonly className?: string | undefined
  readonly dataLoadingQuip?: boolean | undefined
}

interface TextEntry {
  readonly id: number
  readonly text: string
  readonly animate: boolean
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** 平滑切换单行状态文案；系统启用减少动态时退化为直接替换，不残留重叠退场层。 */
export function CrossfadeText({ text, className, dataLoadingQuip = false }: CrossfadeTextProps) {
  const [current, setCurrent] = useState<TextEntry>(() => ({ id: 0, text, animate: false }))
  const [exiting, setExiting] = useState<{ readonly id: number; readonly text: string } | null>(
    null,
  )
  const stackRef = useRef<HTMLSpanElement | null>(null)
  const pendingFromWidthRef = useRef<number | null>(null)
  const exitTimerRef = useRef<number | null>(null)
  const widthAnimRef = useRef<Animation | null>(null)

  useLayoutEffect(() => {
    if (text === current.text) return
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current)
      exitTimerRef.current = null
    }
    if (prefersReducedMotion()) {
      widthAnimRef.current?.cancel()
      widthAnimRef.current = null
      pendingFromWidthRef.current = null
      if (stackRef.current) delete stackRef.current.dataset.resizing
      setExiting(null)
      setCurrent(previous => ({ id: previous.id + 1, text, animate: false }))
      return
    }
    // 先于旧宽度动画取消读取当前视觉宽度，使连续快速切换从当前插值宽度自然衔接。
    const currentWidth = stackRef.current?.getBoundingClientRect().width ?? 0
    pendingFromWidthRef.current = currentWidth > 0 ? currentWidth : null
    setExiting({ id: current.id, text: current.text })
    setCurrent(previous => ({ id: previous.id + 1, text, animate: true }))
    exitTimerRef.current = window.setTimeout(() => {
      setExiting(null)
      exitTimerRef.current = null
    }, EXIT_CLEANUP_MS)
  }, [current, text])

  useLayoutEffect(() => {
    const fromWidth = pendingFromWidthRef.current
    pendingFromWidthRef.current = null
    const stack = stackRef.current
    if (fromWidth === null || stack === null || typeof stack.animate !== 'function') return

    // 先取消在途宽度动画以测量新文案在当前父容器约束下的自然目标宽度。
    widthAnimRef.current?.cancel()
    widthAnimRef.current = null
    delete stack.dataset.resizing

    const toWidth = stack.getBoundingClientRect().width
    if (toWidth <= 0 || Math.abs(toWidth - fromWidth) <= WIDTH_DIFF_EPSILON_PX) return

    stack.dataset.resizing = 'true'
    const animation = stack.animate(
      [{ width: `${String(fromWidth)}px` }, { width: `${String(toWidth)}px` }],
      {
        duration: WIDTH_TRANSITION_MS,
        delay: WIDTH_TRANSITION_DELAY_MS,
        easing: 'cubic-bezier(0.4, 0, 0.2, 1)',
        fill: 'backwards',
      },
    )
    const finish = () => {
      if (widthAnimRef.current !== animation) return
      widthAnimRef.current = null
      delete stack.dataset.resizing
    }
    animation.addEventListener?.('finish', finish, { once: true })
    animation.addEventListener?.('cancel', finish, { once: true })
    widthAnimRef.current = animation
  }, [current.id])

  useEffect(
    () => () => {
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current)
      widthAnimRef.current?.cancel()
      widthAnimRef.current = null
    },
    [],
  )

  const textClass = className ? `${styles.text} ${className}` : styles.text

  return (
    <span ref={stackRef} className={styles.stack} aria-hidden="true">
      {exiting !== null && (
        <span
          key={exiting.id}
          className={`${styles.layer} ${styles.exit}`}
          data-crossfade-phase="exiting"
        >
          <span className={textClass}>{exiting.text}</span>
        </span>
      )}
      <span
        key={current.id}
        className={current.animate ? `${styles.layer} ${styles.enter}` : styles.layer}
        data-crossfade-phase={current.animate ? 'entering' : 'idle'}
      >
        <span
          className={textClass}
          data-loading-quip={dataLoadingQuip ? 'true' : undefined}
          aria-hidden="true"
        >
          {current.text}
        </span>
      </span>
    </span>
  )
}
