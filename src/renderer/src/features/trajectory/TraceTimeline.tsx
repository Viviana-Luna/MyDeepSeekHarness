/**
 * 会话轨迹时间轴概览组件：运行在 renderer。
 * 在「输入 / 模型 / 工具」三条轨道上绘制记录分布，支持滚轮缩放、拖拽框选区间、点击定位与右键重置；
 * 拥有非被动 wheel 监听与指针拖拽状态，组件卸载时自动移除监听。
 */
import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  formatTraceDuration,
  recordLabels,
  traceDuration,
  traceSummary,
  type TraceRecord,
} from './trajectory-model.ts'
import styles from './TrajectoryView.module.css'

/** 时间轴起止区间（按真实毫秒时间戳或记录序号度量）。 */
export type TraceRange = readonly [number, number]

type TimelineLaneKind = 'input' | 'model' | 'tool'

const TIMELINE_LANES: readonly { readonly kind: TimelineLaneKind; readonly label: string }[] = [
  { kind: 'input', label: '输入' },
  { kind: 'model', label: '模型' },
  { kind: 'tool', label: '工具' },
]

/** 判定拖拽框选生效的最小水平位移阈值（像素），防止轻微手抖误触发筛选。 */
const DRAG_SELECT_THRESHOLD_PX = 3
const MIN_ZOOM_FRACTION = 100

interface TimelineWindow {
  readonly start: number
  readonly lastTime: number
  readonly domain: TraceRange
  readonly from: number
  readonly to: number
  readonly width: number
}

function classifyTimelineLane(kind: TraceRecord['kind']): TimelineLaneKind {
  if (kind === 'model' || kind === 'tool') return kind
  return 'input'
}

function computeTimelineWindow(
  records: readonly TraceRecord[],
  actualDuration: boolean,
  zoom: TraceRange | null,
): TimelineWindow {
  const timestamps: number[] = []
  for (const record of records) {
    if (record.startedAt !== null) timestamps.push(record.startedAt)
    if (record.endedAt !== null) timestamps.push(record.endedAt)
  }
  const start = timestamps.reduce((min, value) => Math.min(min, value), timestamps[0] ?? 0)
  const lastTime = timestamps.reduce((max, value) => Math.max(max, value), start)
  const end = Math.max(start + 1, lastTime)
  const domain: TraceRange = actualDuration ? [start, end] : [0, Math.max(1, records.length)]
  const from = zoom === null ? domain[0] : Math.max(domain[0], zoom[0])
  const to = zoom === null ? domain[1] : Math.min(domain[1], Math.max(from + 1, zoom[1]))
  const width = Math.max(0.001, to - from)
  return { start, lastTime, domain, from, to, width }
}

function useTimelineWheelZoom(
  canvasRef: RefObject<HTMLDivElement | null>,
  windowRef: RefObject<{ from: number; width: number; domain: TraceRange }>,
  onZoomChange: (zoom: TraceRange | null) => void,
): void {
  useEffect(() => {
    const element = canvasRef.current
    if (element === null) return
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      const { from, width, domain } = windowRef.current
      const bounds = element.getBoundingClientRect()
      const ratio = Math.max(
        0,
        Math.min(1, (event.clientX - bounds.left) / Math.max(1, bounds.width)),
      )
      const fullSpan = domain[1] - domain[0]
      const zoomFactor = event.deltaY > 0 ? 1.25 : 0.8
      const nextWidth = Math.min(
        fullSpan,
        Math.max(fullSpan / MIN_ZOOM_FRACTION, width * zoomFactor),
      )
      const unclampedLeft = from + width * ratio - nextWidth * ratio
      const nextLeft = Math.max(domain[0], Math.min(domain[1] - nextWidth, unclampedLeft))
      onZoomChange(nextWidth >= fullSpan ? null : [nextLeft, nextLeft + nextWidth])
    }
    element.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      element.removeEventListener('wheel', handleWheel)
    }
  }, [canvasRef, onZoomChange, windowRef])
}

function TimelineLaneTrack({
  lane,
  records,
  actualDuration,
  selected,
  timeline,
  onSelect,
}: {
  readonly lane: { readonly kind: TimelineLaneKind; readonly label: string }
  readonly records: readonly TraceRecord[]
  readonly actualDuration: boolean
  readonly selected: string | null
  readonly timeline: TimelineWindow
  readonly onSelect: (record: TraceRecord) => void
}) {
  const laneCount = records.filter(record => classifyTimelineLane(record.kind) === lane.kind).length
  return (
    <div
      className={styles.overviewTrack}
      role="group"
      aria-label={`${lane.label}，${String(laneCount)} 个事件`}
    >
      {records.map((record, index) => {
        if (classifyTimelineLane(record.kind) !== lane.kind) return null
        const left = actualDuration ? (record.startedAt ?? record.endedAt ?? timeline.start) : index
        const right = actualDuration ? (record.endedAt ?? left) : index + 1
        if (right < timeline.from || left > timeline.to) return null
        const summary = traceSummary(record)
        const leftPercent = Math.max(0, ((left - timeline.from) / timeline.width) * 100)
        const clampedSpan = Math.min(timeline.to, right) - Math.max(left, timeline.from)
        const widthPercent = (clampedSpan / timeline.width) * 100
        return (
          <button
            key={record.id}
            type="button"
            className={styles.overviewSegment}
            data-kind={record.kind}
            data-trajectory-kind={lane.kind}
            data-sequence={record.seq}
            data-selected={selected === record.id}
            data-status={record.status}
            aria-label={`${recordLabels[record.kind]}：${summary}`}
            aria-pressed={selected === record.id}
            title={`${recordLabels[record.kind]} · ${summary.slice(0, 160)}\n${formatTraceDuration(traceDuration(record))}`}
            style={{
              left: `${String(leftPercent)}%`,
              width: `max(2px, ${String(widthPercent)}%)`,
            }}
            onClick={() => onSelect(record)}
          />
        )
      })}
    </div>
  )
}

/** 渲染三轨轨迹概览条，支持按真实时长或序号模式缩放、框选与快速定位记录。 */
export function TraceTimeline({
  records,
  actualDuration,
  selected,
  range,
  onRange,
  onSelect,
}: {
  records: readonly TraceRecord[]
  actualDuration: boolean
  selected: string | null
  range: TraceRange | null
  onRange(value: TraceRange | null): void
  onSelect(record: TraceRecord): void
}) {
  const canvasRef = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState<TraceRange | null>(null)
  const [dragRange, setDragRange] = useState<TraceRange | null>(null)
  const dragAnchorRef = useRef<{ x: number; value: number } | null>(null)

  const timeline = computeTimelineWindow(records, actualDuration, zoom)
  const windowRef = useRef({
    from: timeline.from,
    width: timeline.width,
    domain: timeline.domain,
  })
  windowRef.current = {
    from: timeline.from,
    width: timeline.width,
    domain: timeline.domain,
  }

  useEffect(() => {
    setZoom(null)
    onRange(null)
  }, [actualDuration, onRange])

  useTimelineWheelZoom(canvasRef, windowRef, setZoom)

  const resolveValueAtClientX = (clientX: number): number => {
    const rect = canvasRef.current?.getBoundingClientRect()
    if (rect === undefined) return timeline.from
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)))
    return timeline.from + ratio * timeline.width
  }

  const activeSelection = dragRange ?? range
  const showDurationRuler = actualDuration && timeline.lastTime > timeline.start

  return (
    <section className={styles.overview} aria-label="轨迹概览">
      <div className={styles.overviewLabels}>
        <span>输入</span>
        <span>模型</span>
        <span>工具</span>
      </div>
      <div
        ref={canvasRef}
        className={styles.overviewCanvas}
        title="点击查看记录；拖动选择区间；滚轮缩放；右键清除区间"
        onContextMenu={event => {
          event.preventDefault()
          onRange(null)
          setZoom(null)
        }}
        onPointerDown={event => {
          if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return
          dragAnchorRef.current = {
            x: event.clientX,
            value: resolveValueAtClientX(event.clientX),
          }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={event => {
          const anchor = dragAnchorRef.current
          if (anchor === null || Math.abs(event.clientX - anchor.x) < DRAG_SELECT_THRESHOLD_PX) {
            return
          }
          const value = resolveValueAtClientX(event.clientX)
          setDragRange([Math.min(value, anchor.value), Math.max(value, anchor.value)])
        }}
        onPointerUp={event => {
          const anchor = dragAnchorRef.current
          if (anchor !== null && Math.abs(event.clientX - anchor.x) >= DRAG_SELECT_THRESHOLD_PX) {
            const value = resolveValueAtClientX(event.clientX)
            onRange([Math.min(value, anchor.value), Math.max(value, anchor.value)])
          }
          dragAnchorRef.current = null
          setDragRange(null)
        }}
        onPointerCancel={() => {
          dragAnchorRef.current = null
          setDragRange(null)
        }}
      >
        {TIMELINE_LANES.map(lane => (
          <TimelineLaneTrack
            key={lane.kind}
            lane={lane}
            records={records}
            actualDuration={actualDuration}
            selected={selected}
            timeline={timeline}
            onSelect={onSelect}
          />
        ))}
        <div className={styles.overviewRuler} aria-hidden="true">
          {showDurationRuler ? (
            <>
              <span>{formatTraceDuration(Math.max(0, timeline.from - timeline.start))}</span>
              <span>
                {formatTraceDuration(
                  Math.max(0, (timeline.from + timeline.to) / 2 - timeline.start),
                )}
              </span>
              <span>{formatTraceDuration(Math.max(0, timeline.to - timeline.start))}</span>
            </>
          ) : (
            <span>记录顺序</span>
          )}
        </div>
        {activeSelection !== null && (
          <div
            className={styles.timelineRange}
            style={{
              left: `${String(Math.max(0, ((activeSelection[0] - timeline.from) / timeline.width) * 100))}%`,
              width: `${String(Math.max(0, ((Math.min(activeSelection[1], timeline.to) - Math.max(activeSelection[0], timeline.from)) / timeline.width) * 100))}%`,
            }}
          />
        )}
      </div>
      {(zoom !== null || range !== null) && (
        <button
          className={styles.timelineReset}
          type="button"
          onClick={() => {
            setZoom(null)
            onRange(null)
          }}
        >
          显示全部
        </button>
      )}
    </section>
  )
}
