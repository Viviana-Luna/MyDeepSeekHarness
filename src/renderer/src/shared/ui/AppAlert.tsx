/**
 * 通用告警与状态提示组件：支持内联展示与顶部 Portal 悬浮模式，自动倒计时并在悬停或聚焦时暂停。
 * 运行在 renderer；持有倒计时定时器，组件卸载、重新计时或交互暂停时自动清理。
 */
import { AlertCircle, CheckCircle2, Info, TriangleAlert, X, type LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState, type FocusEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** 告警组件支持的视觉语义等级。 */
export type AppAlertTone = 'info' | 'success' | 'warning' | 'error'

/** 通用告警组件属性定义。 */
export interface AppAlertProps {
  /** 提示语义类型，默认 `info`。 */
  readonly tone?: AppAlertTone
  /** 提示主标题。 */
  readonly title: string
  /** 可选的正文补充说明。 */
  readonly children?: ReactNode
  /** 点击关闭按钮或倒计时结束时触发的关闭回调。 */
  readonly onClose?: () => void
  /** 是否通过 Portal 悬浮渲染在视口顶部，不挤压原布局。 */
  readonly floating?: boolean
  /** 自动关闭延时（毫秒）；悬浮模式下未传时按语义采用默认值。 */
  readonly dismissAfterMs?: number
}

interface ToneSpec {
  readonly icon: LucideIcon
  readonly ariaRole: 'status' | 'alert'
  readonly floatingDismissMs: number
}

const TONE_SPECS: Readonly<Record<AppAlertTone, ToneSpec>> = {
  info: { icon: Info, ariaRole: 'status', floatingDismissMs: 4_500 },
  success: { icon: CheckCircle2, ariaRole: 'status', floatingDismissMs: 4_500 },
  warning: { icon: TriangleAlert, ariaRole: 'alert', floatingDismissMs: 8_000 },
  error: { icon: AlertCircle, ariaRole: 'alert', floatingDismissMs: 8_000 },
}

interface AutoDismissOptions {
  readonly durationMs: number | undefined
  readonly paused: boolean
  readonly resetDeps: readonly [string, ReactNode]
  readonly onClose: (() => void) | undefined
}

function usePausableAutoDismiss(options: AutoDismissOptions): void {
  const { durationMs, paused, resetDeps, onClose } = options
  const [title, body] = resetDeps
  const hasClose = onClose !== undefined
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const remainingMsRef = useRef(durationMs ?? 0)

  useEffect(() => {
    remainingMsRef.current = durationMs ?? 0
  }, [body, durationMs, title])

  useEffect(() => {
    if (!hasClose || durationMs === undefined || durationMs <= 0 || paused) return
    const startedAt = performance.now()
    const timerId = window.setTimeout(() => {
      onCloseRef.current?.()
    }, remainingMsRef.current)
    return () => {
      window.clearTimeout(timerId)
      const elapsed = performance.now() - startedAt
      remainingMsRef.current = Math.max(0, remainingMsRef.current - elapsed)
    }
  }, [body, durationMs, hasClose, paused, title])
}

function resolveAlertClassName(tone: AppAlertTone, floating: boolean): string {
  return ['app-alert', `app-alert--${tone}`, floating ? 'app-alert--floating' : '']
    .filter(Boolean)
    .join(' ')
}

/** 渲染内联或悬浮告警提示，自动在悬停和键盘聚焦期间冻结关闭倒计时。 */
export function AppAlert({
  tone = 'info',
  title,
  children,
  onClose,
  floating = false,
  dismissAfterMs,
}: AppAlertProps) {
  const spec = TONE_SPECS[tone]
  const IconComponent = spec.icon
  const effectiveDuration = dismissAfterMs ?? (floating ? spec.floatingDismissMs : undefined)
  const [isHovered, setIsHovered] = useState(false)
  const [isFocused, setIsFocused] = useState(false)

  usePausableAutoDismiss({
    durationMs: effectiveDuration,
    paused: isHovered || isFocused,
    resetDeps: [title, children],
    onClose,
  })

  const handleBlurCapture = (event: FocusEvent<HTMLElement>) => {
    const nextFocus = event.relatedTarget
    if (!(nextFocus instanceof Node) || !event.currentTarget.contains(nextFocus)) {
      setIsFocused(false)
    }
  }

  const hasDescription = children !== undefined && children !== null && children !== ''
  const alertNode = (
    <section
      className={resolveAlertClassName(tone, floating)}
      role={spec.ariaRole}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onFocusCapture={() => setIsFocused(true)}
      onBlurCapture={handleBlurCapture}
    >
      <IconComponent size={16} aria-hidden="true" />
      <div>
        <strong>{title}</strong>
        {hasDescription && <p>{children}</p>}
      </div>
      {onClose !== undefined && (
        <button type="button" aria-label="关闭提示" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </section>
  )

  return floating ? createPortal(alertNode, document.body) : alertNode
}
