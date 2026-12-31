/**
 * 会话轨迹主视图组件：运行在 renderer。
 * 协调历史投影、搜索与区间筛选、三轨时间轴概览、虚拟化轮次记录表、日志导出与右侧记录检查器；
 * 拥有列表容器的 ResizeObserver 订阅，组件卸载时自动断开观察器。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DesktopSessionLogExportResult } from '../../platform/contracts.ts'
import { TraceInspector } from './TraceInspector.tsx'
import { TraceTimeline, type TraceRange } from './TraceTimeline.tsx'
import {
  buildVisibleTraceRows,
  toggleSetEntry,
  TRAJECTORY_ROW_HEIGHT,
  TrajectoryLedger,
  TrajectoryToolbar,
  type TrajectoryTableRow,
} from './TrajectoryTable.tsx'
import { projectTrace, type TraceRecord } from './trajectory-model.ts'
import styles from './TrajectoryView.module.css'

/** 轨迹主视图的输入属性，接收来自同一份 Session 日志投影的历史数据与分页/导出回调。 */
export interface TrajectoryViewProps {
  readonly history: unknown
  readonly loading?: boolean
  readonly error?: string
  readonly running?: boolean
  readonly hasMore?: boolean
  readonly loadingOlder?: boolean
  readonly onLoadOlder?: () => Promise<boolean>
  readonly canExport?: boolean
  readonly onExport?: () => Promise<DesktopSessionLogExportResult>
}

function useTrajectoryScrollSync(options: {
  readonly scrollRef: { readonly current: HTMLDivElement | null }
  readonly followRef: { readonly current: boolean }
  readonly revealIdRef: { current: string | null }
  readonly rows: readonly TrajectoryTableRow[]
  readonly query: string
  readonly range: TraceRange | null
  readonly loading: boolean
  readonly setViewport: (
    updater: (current: { top: number; height: number }) => { top: number; height: number },
  ) => void
}): void {
  const { scrollRef, followRef, revealIdRef, rows, query, range, loading, setViewport } = options
  const previousListRef = useRef<{ first: string | undefined; length: number }>({
    first: undefined,
    length: 0,
  })

  useEffect(() => {
    const element = scrollRef.current
    if (element === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      setViewport(current => ({ ...current, height: element.clientHeight }))
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [loading, scrollRef, setViewport])

  useLayoutEffect(() => {
    const element = scrollRef.current
    if (element === null) return
    const previous = previousListRef.current
    const prefixOffset =
      previous.first === undefined ? -1 : rows.findIndex(row => row.id === previous.first)
    const revealIndex =
      revealIdRef.current === null ? -1 : rows.findIndex(row => row.id === revealIdRef.current)
    if (revealIndex >= 0) {
      element.scrollTop = Math.max(
        0,
        revealIndex * TRAJECTORY_ROW_HEIGHT - element.clientHeight / 2,
      )
      revealIdRef.current = null
    } else if (prefixOffset > 0 && rows.length > previous.length) {
      // 前插历史分页时同步补偿 scrollTop，保持当前阅读行在视口中静止。
      element.scrollTop += prefixOffset * TRAJECTORY_ROW_HEIGHT
    } else if (followRef.current && query === '' && range === null) {
      element.scrollTop = element.scrollHeight
    }
    previousListRef.current = { first: rows[0]?.id, length: rows.length }
    setViewport(current => ({
      ...current,
      top: element.scrollTop,
      height: element.clientHeight || current.height,
    }))
  }, [followRef, query, range, revealIdRef, rows, scrollRef, setViewport])
}

function useTrajectoryState(options: {
  readonly history: unknown
  readonly running: boolean
  readonly loading: boolean
  readonly onExport?: (() => Promise<DesktopSessionLogExportResult>) | undefined
}) {
  const { history, running, loading, onExport } = options
  const [query, setQuery] = useState('')
  const [actualDuration, setActualDuration] = useState(false)
  const [collapsedTurns, setCollapsedTurns] = useState<ReadonlySet<number>>(new Set())
  const [collapsedCalls, setCollapsedCalls] = useState<ReadonlySet<string>>(new Set())
  const [range, setRange] = useState<TraceRange | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [notice, setNotice] = useState('')
  const [follow, setFollow] = useState(true)
  const [viewport, setViewport] = useState({ top: 0, height: 600 })

  const scrollRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const revealIdRef = useRef<string | null>(null)

  const turns = useMemo(() => projectTrace(history, running), [history, running])
  const records = useMemo(() => turns.flatMap(turn => turn.records), [turns])
  const selectedRecord = records.find(record => record.id === selectedId) ?? null
  const callGroups = useMemo(
    () => [
      ...new Set(
        records
          .filter(record => record.kind === 'model')
          .map(record => `${String(record.turn)}:${String(record.step)}`),
      ),
    ],
    [records],
  )
  const rows = useMemo(
    () =>
      buildVisibleTraceRows({
        turns,
        records,
        query,
        range,
        actualDuration,
        collapsedTurns,
        collapsedCalls,
      }),
    [actualDuration, collapsedCalls, collapsedTurns, query, range, records, turns],
  )

  useTrajectoryScrollSync({
    scrollRef,
    followRef,
    revealIdRef,
    rows,
    query,
    range,
    loading,
    setViewport,
  })

  const selectRecord = (record: TraceRecord, reveal = false) => {
    setSelectedId(record.id)
    followRef.current = false
    setFollow(false)
    if (!reveal) return
    revealIdRef.current = record.id
    setCollapsedTurns(current => {
      const next = new Set(current)
      next.delete(record.turn)
      return next
    })
    setCollapsedCalls(current => {
      const next = new Set(current)
      next.delete(`${String(record.turn)}:${String(record.step)}`)
      return next
    })
  }

  const handleExportLog = async () => {
    if (onExport === undefined || exporting) return
    setExporting(true)
    setNotice('')
    try {
      const result = await onExport()
      if (result.status === 'saved') setNotice(`已导出 ${result.fileName}`)
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : '会话日志导出失败')
    } finally {
      setExporting(false)
    }
  }

  return {
    query,
    setQuery,
    actualDuration,
    setActualDuration,
    collapsedTurns,
    setCollapsedTurns,
    collapsedCalls,
    setCollapsedCalls,
    range,
    setRange,
    selectedId,
    setSelectedId,
    exporting,
    notice,
    follow,
    setFollow,
    viewport,
    setViewport,
    scrollRef,
    followRef,
    turns,
    records,
    selectedRecord,
    callGroups,
    rows,
    selectRecord,
    handleExportLog,
  }
}

function TrajectoryNoticeBanner({
  notice,
  error,
}: {
  readonly notice: string
  readonly error: string | undefined
}) {
  if (!notice && !error) return null
  return (
    <p className={styles.notice} role={error ? 'alert' : 'status'}>
      {error ? `无法读取轨迹：${error}` : notice}
    </p>
  )
}

/** 渲染会话执行轨迹时间轴、可虚拟滚动的轮次明细表与单条记录检查器。 */
export function TrajectoryView({
  history,
  loading = false,
  error,
  running = false,
  hasMore = false,
  loadingOlder = false,
  onLoadOlder,
  canExport = false,
  onExport,
}: TrajectoryViewProps) {
  const state = useTrajectoryState({ history, running, loading, onExport })

  if (loading && state.records.length === 0) {
    return (
      <div className={`workspace-view ${styles.state}`} role="status">
        正在读取轨迹…
      </div>
    )
  }

  if (state.records.length === 0 && !hasMore) {
    return (
      <section
        id="trajectory-view"
        className={`workspace-view ${styles.view} ${styles.emptyView}`}
        aria-label="会话轨迹"
      >
        <TrajectoryNoticeBanner notice={state.notice} error={error} />
        <div className={`${styles.state} ${styles.emptyStage}`} role="status">
          <strong>这个对话还没有轨迹</strong>
          <span>开始对话后，这里会按轮次记录输入、模型与工具。</span>
        </div>
      </section>
    )
  }

  return (
    <section id="trajectory-view" className={`workspace-view ${styles.view}`} aria-label="会话轨迹">
      <TrajectoryToolbar
        query={state.query}
        actualDuration={state.actualDuration}
        turns={state.turns}
        callGroups={state.callGroups}
        records={state.records}
        collapsedTurns={state.collapsedTurns}
        collapsedCalls={state.collapsedCalls}
        canExport={canExport}
        exporting={state.exporting}
        hasExportHandler={onExport !== undefined}
        onQueryChange={nextQuery => {
          state.setQuery(nextQuery)
          if (state.scrollRef.current !== null) state.scrollRef.current.scrollTop = 0
        }}
        onToggleDuration={() => state.setActualDuration(current => !current)}
        onToggleAllTurns={() => {
          state.setCollapsedTurns(
            state.collapsedTurns.size === state.turns.length
              ? new Set()
              : new Set(state.turns.map(turn => turn.turn)),
          )
        }}
        onToggleAllCalls={() => {
          state.setCollapsedCalls(
            state.collapsedCalls.size === state.callGroups.length
              ? new Set()
              : new Set(state.callGroups),
          )
        }}
        onExport={() => {
          void state.handleExportLog()
        }}
      />
      <TraceTimeline
        records={state.records}
        actualDuration={state.actualDuration}
        selected={state.selectedId}
        range={state.range}
        onRange={state.setRange}
        onSelect={record => state.selectRecord(record, true)}
      />
      <TrajectoryNoticeBanner notice={state.notice} error={error} />
      <div className={styles.workspace} data-inspector={state.selectedRecord !== null}>
        <TrajectoryLedger
          rows={state.rows}
          recordCount={state.records.length}
          selectedId={state.selectedId}
          collapsedTurns={state.collapsedTurns}
          collapsedCalls={state.collapsedCalls}
          viewport={state.viewport}
          scrollRef={state.scrollRef}
          hasMore={hasMore}
          loadingOlder={loadingOlder}
          follow={state.follow}
          onLoadOlder={() => {
            void onLoadOlder?.()
          }}
          onScrollChange={(top, height, atBottom) => {
            state.followRef.current = atBottom
            state.setFollow(atBottom)
            state.setViewport({ top, height })
          }}
          onFollowLatest={() => {
            state.followRef.current = true
            state.setFollow(true)
            if (state.scrollRef.current !== null) {
              state.scrollRef.current.scrollTop = state.scrollRef.current.scrollHeight
            }
          }}
          onSelectRecord={state.selectRecord}
          onToggleTurn={turn => state.setCollapsedTurns(current => toggleSetEntry(current, turn))}
          onToggleCalls={groupKey =>
            state.setCollapsedCalls(current => toggleSetEntry(current, groupKey))
          }
        />
        {state.selectedRecord !== null && (
          <TraceInspector
            key={state.selectedRecord.id}
            record={state.selectedRecord}
            onClose={() => {
              const closingId = state.selectedRecord!.id
              state.setSelectedId(null)
              document.querySelector<HTMLElement>(`[data-record-id="${closingId}"]`)?.focus()
            }}
          />
        )}
      </div>
    </section>
  )
}

/** 默认导出轨迹视图组件，便于按需异步加载。 */
export default TrajectoryView
