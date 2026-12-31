/**
 * 光学分段切换控件（SettingsTabs）：运行在 renderer。
 * 使用原生 DOM 滑块配合 `--mode-track` / `--mode-lens` 语义令牌呈现平滑滑移胶囊，
 * 避免 my-liquid-glass-ui `GlassTabs` 的 WebGL2 透镜在透明浮岛背景上退化为纯黑、产生底缘红边色散，
 * 以及在切换落位后长时间滞留再闪回静止态；卸载时释放 ResizeObserver 与动画帧句柄。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'

/** 分段切换组件单个选项定义。 */
export interface SettingsTabOption<T extends string> {
  readonly value: T
  readonly label: ReactNode
  readonly icon?: ReactNode
  readonly 'aria-label'?: string
  readonly disabled?: boolean
  readonly dataAttributes?: Readonly<Record<string, string>>
}

/** 光学分段切换条属性。 */
export interface SettingsTabsProps<T extends string> {
  readonly 'aria-label': string
  readonly options: readonly SettingsTabOption<T>[]
  readonly value: T
  readonly size?: 'sm' | 'md'
  readonly fullWidth?: boolean
  readonly className?: string | undefined
  readonly onValueChange: (value: T) => void
}

interface IndicatorRect {
  readonly x: number
  readonly width: number
}

const NAVIGATION_KEYS = new Set(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'])

function joinTabClasses(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ')
}

function measureIndicatorRect(
  container: HTMLDivElement | null,
  activeButton: HTMLButtonElement | null,
): IndicatorRect | null {
  if (container === null || activeButton === null) return null
  const containerRect = container.getBoundingClientRect()
  const buttonRect = activeButton.getBoundingClientRect()
  if (buttonRect.width <= 0 || containerRect.width <= 0) return null
  // 弹窗缩放动画期间 getBoundingClientRect 会携带缩放因子，需按未缩放 offsetWidth 还原布局坐标。
  const scaleX = container.offsetWidth > 0 ? containerRect.width / container.offsetWidth : 1
  const safeScaleX = scaleX > 0.05 ? scaleX : 1
  const x = (buttonRect.left - containerRect.left) / safeScaleX - container.clientLeft
  const width = buttonRect.width / safeScaleX
  if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0) return null
  return { x, width }
}

function isSameIndicatorRect(previous: IndicatorRect | null, next: IndicatorRect): boolean {
  return (
    previous !== null &&
    Math.abs(previous.x - next.x) < 0.25 &&
    Math.abs(previous.width - next.width) < 0.25
  )
}

function resolveNextTabIndex<T extends string>(
  options: readonly SettingsTabOption<T>[],
  currentIndex: number,
  key: string,
): number {
  const enabledIndices = options
    .map((option, index) => (option.disabled === true ? -1 : index))
    .filter(index => index >= 0)
  if (enabledIndices.length === 0) return -1
  if (key === 'Home') return enabledIndices[0] ?? -1
  if (key === 'End') return enabledIndices[enabledIndices.length - 1] ?? -1
  const direction = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
  const position = enabledIndices.indexOf(currentIndex)
  if (position < 0) return enabledIndices[0] ?? -1
  const nextPosition = (position + direction + enabledIndices.length) % enabledIndices.length
  return enabledIndices[nextPosition] ?? -1
}

function useTabsIndicator<T extends string>(options: readonly SettingsTabOption<T>[], value: T) {
  const rootRef = useRef<HTMLDivElement>(null)
  const indicatorRef = useRef<HTMLSpanElement>(null)
  const buttonRefs = useRef<Map<T, HTMLButtonElement>>(new Map())
  const valueRef = useRef(value)
  valueRef.current = value
  const lastRectRef = useRef<IndicatorRect | null>(null)
  const frameRef = useRef<number | null>(null)
  const [indicatorReady, setIndicatorReady] = useState(false)

  const cancelPendingFrame = useCallback(() => {
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [])

  const syncIndicator = useCallback(
    (animate: boolean) => {
      const indicator = indicatorRef.current
      const activeButton = buttonRefs.current.get(valueRef.current) ?? null
      const rect = measureIndicatorRect(rootRef.current, activeButton)
      if (indicator === null || rect === null) {
        lastRectRef.current = null
        setIndicatorReady(false)
        return
      }
      if (isSameIndicatorRect(lastRectRef.current, rect)) {
        setIndicatorReady(true)
        return
      }
      lastRectRef.current = rect
      cancelPendingFrame()
      if (animate) {
        indicator.dataset.animated = 'true'
      } else {
        delete indicator.dataset.animated
      }
      indicator.style.setProperty('--tabs-indicator-x', `${rect.x.toFixed(2)}px`)
      indicator.style.setProperty('--tabs-indicator-w', `${rect.width.toFixed(2)}px`)
      setIndicatorReady(true)
      if (!animate) {
        // 首次落位与容器尺寸变化期间暂关过渡，下一帧再开启滑移动效，避免初绘飞入或拖宽滞后。
        frameRef.current = window.requestAnimationFrame(() => {
          frameRef.current = null
          if (indicatorRef.current !== null) {
            indicatorRef.current.dataset.animated = 'true'
          }
        })
      }
    },
    [cancelPendingFrame],
  )

  useLayoutEffect(() => {
    syncIndicator(lastRectRef.current !== null)
  }, [options, syncIndicator, value])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (root === null || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => {
      syncIndicator(false)
    })
    observer.observe(root)
    for (const button of buttonRefs.current.values()) {
      observer.observe(button)
    }
    return () => {
      observer.disconnect()
    }
  }, [options, syncIndicator])

  useEffect(() => cancelPendingFrame, [cancelPendingFrame])

  return { rootRef, indicatorRef, buttonRefs, indicatorReady }
}

/**
 * 渲染带平滑光学滑块的分段切换条，自动适配深浅主题、窄侧栏、缩放弹窗与键盘方向键导航。
 */
export function SettingsTabs<T extends string>({
  'aria-label': ariaLabel,
  options,
  value,
  size = 'sm',
  fullWidth = false,
  className,
  onValueChange,
}: SettingsTabsProps<T>) {
  const { rootRef, indicatorRef, buttonRefs, indicatorReady } = useTabsIndicator(options, value)
  const selectedIndex = options.findIndex(option => option.value === value && !option.disabled)
  const fallbackFocusIndex = options.findIndex(option => !option.disabled)
  const focusableIndex = selectedIndex >= 0 ? selectedIndex : fallbackFocusIndex

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!NAVIGATION_KEYS.has(event.key)) return
    const nextIndex = resolveNextTabIndex(options, index, event.key)
    const nextOption = options[nextIndex]
    if (nextOption === undefined) return
    event.preventDefault()
    buttonRefs.current.get(nextOption.value)?.focus()
    if (nextOption.value !== value) {
      onValueChange(nextOption.value)
    }
  }

  return (
    <div
      ref={rootRef}
      role="radiogroup"
      aria-label={ariaLabel}
      data-size={size}
      data-indicator-ready={indicatorReady ? 'true' : undefined}
      data-no-elastic-press=""
      className={joinTabClasses(
        'settings-glass-tabs',
        fullWidth && 'settings-glass-tabs--full',
        className,
      )}
    >
      {options.map((option, index) => {
        const selected = option.value === value
        const hasLabel = option.label !== undefined && option.label !== null && option.label !== ''
        return (
          <button
            key={option.value}
            ref={node => {
              if (node === null) buttonRefs.current.delete(option.value)
              else buttonRefs.current.set(option.value, node)
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option['aria-label']}
            disabled={option.disabled}
            tabIndex={index === focusableIndex ? 0 : -1}
            className="settings-glass-tabs__tab"
            {...(option.dataAttributes ?? {})}
            onClick={() => {
              if (option.disabled !== true && option.value !== value) {
                onValueChange(option.value)
              }
            }}
            onKeyDown={event => {
              handleKeyDown(event, index)
            }}
          >
            {option.icon !== undefined && option.icon !== null && (
              <span className="settings-glass-tabs__icon" aria-hidden="true">
                {option.icon}
              </span>
            )}
            {hasLabel && <span className="settings-glass-tabs__label">{option.label}</span>}
          </button>
        )
      })}
      <span
        ref={indicatorRef}
        aria-hidden="true"
        data-tabs-indicator=""
        className="settings-glass-tabs__indicator"
      />
    </div>
  )
}
