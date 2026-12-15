/**
 * 通用多色分段进度条组件：内置 ResizeObserver 像素宽度测量与最小可见像素分配，
 * 供右侧浮岛「会话概览」上下文区与输入区上下文浮层共同复用。
 * 运行在 renderer；卸载时自动断开 ResizeObserver。
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { allocateStackedMeterWidths, type StackedMeterSegment } from './stacked-meter.ts'
import styles from './StackedMeter.module.css'

/** 多色分段进度条属性。 */
export interface StackedMeterProps {
  readonly segments: readonly StackedMeterSegment[]
  readonly capacity: number
  readonly fallbackPercent?: number | null | undefined
  readonly size?: 'default' | 'compact' | undefined
  readonly activeId?: string | null | undefined
  readonly onActiveIdChange?: ((id: string | null) => void) | undefined
  readonly showReadout?: boolean | undefined
  readonly title?: string | undefined
  readonly className?: string | undefined
}

/** 渲染带最小像素预算与分缝的多色分段进度条；无分段数据时平滑退化为单色进度条。 */
export function StackedMeter({
  segments,
  capacity,
  fallbackPercent = null,
  size = 'default',
  activeId,
  onActiveIdChange,
  showReadout = false,
  title,
  className,
}: StackedMeterProps) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [trackWidth, setTrackWidth] = useState(0)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const resolvedActiveId = activeId ?? hoveredId

  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    let frameId: number | null = null
    const measure = () => {
      frameId = null
      const next = Math.round(track.getBoundingClientRect().width)
      setTrackWidth(previous => (previous === next ? previous : next))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (frameId !== null) return
      frameId = window.requestAnimationFrame(measure)
    })
    observer.observe(track)
    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId)
      observer.disconnect()
    }
  }, [])

  const allocated = useMemo(
    () =>
      allocateStackedMeterWidths(segments, {
        capacity,
        totalWidthPx: trackWidth,
        minSegmentPx: size === 'compact' ? 3 : 4,
        seamPx: 1,
      }),
    [capacity, segments, size, trackWidth],
  )

  const activeEntry = allocated.find(entry => entry.segment.id === resolvedActiveId)
  const setHighlight = (id: string | null): void => {
    setHoveredId(id)
    onActiveIdChange?.(id)
  }

  return (
    <div className={className ? `${styles.root} ${className}` : styles.root}>
      <div
        ref={trackRef}
        className={styles.track}
        data-size={size}
        data-has-active={resolvedActiveId !== null || undefined}
        aria-hidden="true"
        title={title}
        onPointerLeave={() => {
          setHighlight(null)
        }}
      >
        {allocated.length === 0
          ? fallbackPercent !== null &&
            fallbackPercent > 0 && (
              <i
                className={styles.segment}
                data-kind="used"
                style={{ width: `${String(Math.min(100, Math.max(0, fallbackPercent)))}%` }}
              />
            )
          : allocated.map(({ segment, widthPx, widthPercent }) => {
              const kind = segment.kind ?? segment.id
              const width = trackWidth > 0 ? `${String(widthPx)}px` : `${String(widthPercent)}%`
              return (
                <i
                  key={segment.id}
                  className={styles.segment}
                  data-kind={kind}
                  data-dimmed={
                    resolvedActiveId !== null && resolvedActiveId !== segment.id
                      ? 'true'
                      : undefined
                  }
                  style={{ width }}
                  title={segment.detail ? `${segment.label} · ${segment.detail}` : segment.label}
                  onPointerEnter={() => {
                    setHighlight(segment.id)
                  }}
                />
              )
            })}
      </div>
      {showReadout && (
        <div
          className={styles.readout}
          data-empty={activeEntry === undefined ? 'true' : undefined}
          role="status"
          aria-live="polite"
        >
          {activeEntry !== undefined ? (
            <>
              <span className={styles.readoutLabel}>
                <i
                  className={styles.readoutSwatch}
                  data-kind={activeEntry.segment.kind ?? activeEntry.segment.id}
                  aria-hidden="true"
                />
                {activeEntry.segment.label}
              </span>
              <span>
                {activeEntry.segment.detail ?? `${String(Math.round(activeEntry.ratio * 100))}%`}
              </span>
            </>
          ) : (
            <span aria-hidden="true">{'\u00A0'}</span>
          )}
        </div>
      )}
    </div>
  )
}
