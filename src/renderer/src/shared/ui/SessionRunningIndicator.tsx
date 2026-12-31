/**
 * 会话运行态环形加载指示器：呈现细底轨与渐变亮弧顺时针平滑旋转，
 * 供左侧会话列表（原生与 ACP）、顶栏工作标签与工作区胶囊共用。
 * 运行在 renderer；纯展示组件，不持有定时器或外部资源。
 */
import { useId } from 'react'
import styles from './SessionRunningIndicator.module.css'

/** 会话运行态环形指示器属性。 */
export interface SessionRunningIndicatorProps {
  /** 外径像素尺寸，默认 14px，与侧栏会话前导图标对齐。 */
  readonly size?: number | undefined
  /** 无障碍状态名称，默认「进行中」。 */
  readonly label?: string | undefined
  /** 可选附加样式类。 */
  readonly className?: string | undefined
}

/** 渲染带细圆轨与渐变尾迹的顺时针旋转运行环；减少动态时保持清晰静态弧段。 */
export function SessionRunningIndicator({
  size = 14,
  label = '进行中',
  className,
}: SessionRunningIndicatorProps) {
  // 清理 React useId 中的冒号，确保 SVG url(#id) 在所有渲染环境下稳定解析。
  const gradientId = `session-running-arc-${useId().replace(/[^a-zA-Z0-9_-]/gu, '')}`
  const rootClassName = className ? `${styles.indicator} ${className}` : styles.indicator

  return (
    <svg
      className={rootClassName}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      role="img"
      aria-label={label}
      data-running-indicator="true"
      focusable="false"
    >
      <defs>
        <linearGradient
          id={gradientId}
          gradientUnits="userSpaceOnUse"
          x1="2.25"
          y1="8"
          x2="12.066"
          y2="3.934"
        >
          <stop offset="0%" stopColor="currentColor" stopOpacity="0" />
          <stop offset="48%" stopColor="currentColor" stopOpacity="0.48" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="1" />
        </linearGradient>
      </defs>
      <circle className={styles.track} cx="8" cy="8" r="5.75" />
      <path
        className={styles.arc}
        d="M 2.25 8 A 5.75 5.75 0 0 1 12.066 3.934"
        stroke={`url(#${gradientId})`}
      />
    </svg>
  )
}
