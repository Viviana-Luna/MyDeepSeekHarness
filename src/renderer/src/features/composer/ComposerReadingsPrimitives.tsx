/**
 * 输入区底部读数条的共享视觉原语：提供可交互读数胶囊按钮与 14px SVG 上下文占用环，
 * 供原生模式 `ComposerStatus` 与 ACP 模式 `AcpComposerReadings` 共同复用，保证两模式外观一致。
 * 运行在 renderer；纯无状态展示组件，不持有副作用。
 */
import type { MouseEvent, ReactNode } from 'react'
import styles from './ComposerStatus.module.css'

/** 单个底部读数胶囊的属性契约。 */
export interface ReadingPillProps {
  readonly icon: ReactNode
  readonly label: string
  readonly title: string
  readonly open?: boolean | undefined
  readonly onClick?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined
  readonly children: ReactNode
}

/** 渲染单个读数胶囊：未传入点击回调时呈现静态标签，传入后呈现可展开弹窗的胶囊按钮。 */
export function ReadingPill({ icon, label, title, open, onClick, children }: ReadingPillProps) {
  const content = (
    <>
      {icon}
      <span className={styles.pillLabel}>{children}</span>
    </>
  )
  if (onClick === undefined) {
    return (
      <span className={styles.pill} title={title} aria-label={label}>
        {content}
      </span>
    )
  }
  return (
    <button
      type="button"
      className={styles.pill}
      title={title}
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={open === true}
      onMouseDown={event => {
        event.preventDefault()
      }}
      onClick={onClick}
    >
      {content}
    </button>
  )
}

/** 渲染 14px 上下文占用环：容量未知时仅绘制底环，超过 100% 时弧长封顶至满圆。 */
export function ContextRing({ percent }: { readonly percent: number | null }) {
  const radius = 5.5
  const circumference = 2 * Math.PI * radius
  const filled = percent === null ? 0 : (circumference * Math.min(100, Math.max(0, percent))) / 100
  return (
    <svg className={styles.ring} viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.24"
        strokeWidth="1.5"
      />
      {filled > 0 && (
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray={`${String(filled)} ${String(circumference)}`}
          transform="rotate(-90 7 7)"
        />
      )}
    </svg>
  )
}
