/**
 * 原地交叉淡换文案组件：用 `inline-grid` 与 `grid-area: 1/1` 将新旧状态文案叠加在同一格内平滑切换，
 * 避免切换瞬间高度或宽度跳动；供原生与 ACP 对话等待态共用。
 * 运行在 renderer；卸载时自动清理退出定时器。
 */
import { useEffect, useRef, useState } from 'react'
import styles from './CrossfadeText.module.css'

const EXIT_CLEANUP_MS = 220

/** 原地交叉淡换文案属性。 */
export interface CrossfadeTextProps {
  readonly text: string
  readonly className?: string | undefined
  readonly dataLoadingQuip?: boolean | undefined
}

/** 平滑交叉切换单行状态文案；系统启用减少动态时退化为直接替换。 */
export function CrossfadeText({ text, className, dataLoadingQuip = false }: CrossfadeTextProps) {
  const [current, setCurrent] = useState(() => ({ id: 0, text }))
  const [exiting, setExiting] = useState<{ readonly id: number; readonly text: string } | null>(
    null,
  )
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    if (text === current.text) return
    setExiting(current)
    setCurrent(previous => ({ id: previous.id + 1, text }))
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      setExiting(null)
      timerRef.current = null
    }, EXIT_CLEANUP_MS)
  }, [current, text])

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    [],
  )

  const itemClass = className ? `${styles.layer} ${className}` : styles.layer

  return (
    <span className={styles.stack} aria-hidden="true">
      {exiting !== null && (
        <span key={`exit-${String(exiting.id)}`} className={`${itemClass} ${styles.exit}`}>
          {exiting.text}
        </span>
      )}
      <span
        key={`enter-${String(current.id)}`}
        className={exiting !== null ? `${itemClass} ${styles.enter}` : itemClass}
        data-loading-quip={dataLoadingQuip ? 'true' : undefined}
        aria-hidden="true"
      >
        {current.text}
      </span>
    </span>
  )
}
