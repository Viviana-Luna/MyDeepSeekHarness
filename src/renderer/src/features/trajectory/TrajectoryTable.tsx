/**
 * 会话轨迹工具栏与虚拟化轮次记录表子组件：运行在 renderer。
 * 承担轨迹关键词与区间过滤、行集合构造、顶部工具栏渲染以及大列表窗口切片表格呈现，
 * 不持有持久外部资源。
 */
import { ArrowDownToLine, ChevronRight, Clock3, Download, FoldVertical, Search } from 'lucide-react'
import type { RefObject } from 'react'
import type { TraceRange } from './TraceTimeline.tsx'
import {
  formatTraceDuration,
  recordLabels,
  traceDuration,
  traceSummary,
  type TraceRecord,
  type TraceTurn,
} from './trajectory-model.ts'
import styles from './TrajectoryView.module.css'

/** 轨迹表中的单行投影类型：轮次分组头或单条记录行。 */
export type TrajectoryTableRow =
  | { kind: 'turn'; id: string; turn: number; duration: number | null; count: number }
  | { kind: 'record'; id: string; record: TraceRecord }

/** 轨迹表每行固定像素高度，供虚拟窗口计算与定位滚动共用。 */
export const TRAJECTORY_ROW_HEIGHT = 30

const VIRTUAL_THRESHOLD = 150
const VIRTUAL_OVERSCAN_ROWS = 12
const BOTTOM_FOLLOW_THRESHOLD_PX = 8

function recordMatchesRange(options: {
  readonly record: TraceRecord
  readonly range: TraceRange
  readonly actualDuration: boolean
  readonly recordIndex: number
}): boolean {
  const { record, range, actualDuration, recordIndex } = options
  const start = actualDuration ? (record.startedAt ?? record.endedAt) : recordIndex
  const end = actualDuration ? (record.endedAt ?? start) : recordIndex + 1
  return start !== null && end !== null && start <= range[1] && end >= range[0]
}

/** 按搜索词、时间轴筛选区间以及轮次/调用折叠状态计算当前可见表格行序列。 */
export function buildVisibleTraceRows(options: {
  readonly turns: readonly TraceTurn[]
  readonly records: readonly TraceRecord[]
  readonly query: string
  readonly range: TraceRange | null
  readonly actualDuration: boolean
  readonly collapsedTurns: ReadonlySet<number>
  readonly collapsedCalls: ReadonlySet<string>
}): TrajectoryTableRow[] {
  const { turns, records, query, range, actualDuration, collapsedTurns, collapsedCalls } = options
  const rows: TrajectoryTableRow[] = []
  const keyword = query.trim().toLocaleLowerCase()
  const recordIndexes = new Map(records.map((record, index) => [record.id, index]))

  for (const turn of turns) {
    const matched = turn.records.filter(record => {
      const searchable = `${recordLabels[record.kind]} ${record.text} ${record.thinking ?? ''} 第 ${String(turn.turn)} 轮`
      const textMatched = keyword === '' || searchable.toLocaleLowerCase().includes(keyword)
      if (!textMatched || range === null) return textMatched
      return recordMatchesRange({
        record,
        range,
        actualDuration,
        recordIndex: recordIndexes.get(record.id) ?? 0,
      })
    })
    if (matched.length === 0) continue

    const turnDuration =
      turn.startedAt === null || turn.endedAt === null
        ? null
        : Math.max(0, turn.endedAt - turn.startedAt)
    rows.push({
      kind: 'turn',
      id: `turn-${String(turn.turn)}`,
      turn: turn.turn,
      count: matched.length,
      duration: turnDuration,
    })
    if (keyword === '' && collapsedTurns.has(turn.turn)) continue

    for (const record of matched) {
      const callGroupKey = `${String(record.turn)}:${String(record.step)}`
      if (keyword === '' && record.kind === 'tool' && collapsedCalls.has(callGroupKey)) continue
      rows.push({ kind: 'record', id: record.id, record })
    }
  }
  return rows
}

/** 切换不可变集合中的单个键值，用于轮次与步骤调用组折叠状态更新。 */
export function toggleSetEntry<T>(source: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(source)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

function findNextRecordRow(
  rows: readonly TrajectoryTableRow[],
  startIndex: number,
  direction: 1 | -1,
): Extract<TrajectoryTableRow, { kind: 'record' }> | null {
  let cursor = startIndex + direction
  while (rows[cursor]?.kind === 'turn') cursor += direction
  const candidate = rows[cursor]
  return candidate?.kind === 'record' ? candidate : null
}

/** 渲染轨迹视图顶部搜索栏、模式/折叠按钮、统计指标与日志导出按钮。 */
export function TrajectoryToolbar({
  query,
  actualDuration,
  turns,
  callGroups,
  records,
  collapsedTurns,
  collapsedCalls,
  canExport,
  exporting,
  hasExportHandler,
  onQueryChange,
  onToggleDuration,
  onToggleAllTurns,
  onToggleAllCalls,
  onExport,
}: {
  readonly query: string
  readonly actualDuration: boolean
  readonly turns: readonly TraceTurn[]
  readonly callGroups: readonly string[]
  readonly records: readonly TraceRecord[]
  readonly collapsedTurns: ReadonlySet<number>
  readonly collapsedCalls: ReadonlySet<string>
  readonly canExport: boolean
  readonly exporting: boolean
  readonly hasExportHandler: boolean
  readonly onQueryChange: (value: string) => void
  readonly onToggleDuration: () => void
  readonly onToggleAllTurns: () => void
  readonly onToggleAllCalls: () => void
  readonly onExport: () => void
}) {
  const allTurnsCollapsed = collapsedTurns.size === turns.length
  const allCallsCollapsed = collapsedCalls.size === callGroups.length
  const turnCount = turns.filter(turn => turn.turn > 0).length
  const toolCount = records.filter(record => record.kind === 'tool').length

  return (
    <header className={styles.toolbar}>
      <label className={styles.search}>
        <Search size={13} />
        <input
          type="search"
          aria-label="搜索轨迹"
          placeholder="搜索轨迹"
          value={query}
          onChange={event => onQueryChange(event.target.value)}
        />
      </label>
      <div className={styles.toolbarActions} role="toolbar" aria-label="轨迹控制">
        <button
          type="button"
          aria-label="按真实时长显示"
          aria-pressed={actualDuration}
          onClick={onToggleDuration}
        >
          <Clock3 size={13} />
          时长
        </button>
        <button
          type="button"
          aria-label={allTurnsCollapsed ? '展开全部轮次' : '折叠全部轮次'}
          aria-pressed={allTurnsCollapsed && turns.length > 0}
          onClick={onToggleAllTurns}
        >
          <FoldVertical size={13} />
          轮次
        </button>
        <button
          type="button"
          aria-label={allCallsCollapsed ? '展开全部调用' : '折叠全部调用'}
          aria-pressed={allCallsCollapsed && callGroups.length > 0}
          onClick={onToggleAllCalls}
        >
          <FoldVertical size={13} />
          调用
        </button>
        <dl className={styles.metrics} aria-label="轨迹指标">
          <div>
            <dt>轮次</dt>
            <dd>{turnCount}</dd>
          </div>
          <div>
            <dt>调用</dt>
            <dd>{toolCount}</dd>
          </div>
        </dl>
      </div>
      <button
        type="button"
        className={styles.exportButton}
        aria-label={exporting ? '正在导出日志' : '导出日志'}
        title="导出日志"
        disabled={!canExport || !hasExportHandler || exporting}
        onClick={onExport}
      >
        <Download size={14} />
      </button>
    </header>
  )
}

function TurnHeaderRow({
  row,
  rowIndex,
  collapsed,
  onToggle,
}: {
  readonly row: Extract<TrajectoryTableRow, { kind: 'turn' }>
  readonly rowIndex: number
  readonly collapsed: boolean
  readonly onToggle: () => void
}) {
  return (
    <div className={styles.turnHeader} role="row" aria-rowindex={rowIndex}>
      <h2>
        <button type="button" aria-expanded={!collapsed} onClick={onToggle}>
          <ChevronRight size={12} />
          {row.turn > 0 ? `第 ${String(row.turn)} 轮` : '轮次之间'}
        </button>
      </h2>
      <span>
        {row.count} 条记录 · {formatTraceDuration(row.duration)}
      </span>
    </div>
  )
}

function TraceRecordRow({
  row,
  rowIndex,
  selected,
  callsCollapsed,
  onSelect,
  onNavigate,
  onToggleCalls,
}: {
  readonly row: Extract<TrajectoryTableRow, { kind: 'record' }>
  readonly rowIndex: number
  readonly selected: boolean
  readonly callsCollapsed: boolean
  readonly onSelect: () => void
  readonly onNavigate: (direction: 1 | -1) => void
  readonly onToggleCalls: () => void
}) {
  const { record } = row
  const summary = traceSummary(record)
  const isModelWithStep = record.kind === 'model' && record.step !== null
  const timeTitle = record.status === 'running' ? '正在运行' : `第 ${record.step ?? '—'} 步`
  const timeText =
    record.status === 'running' ? '进行中' : formatTraceDuration(traceDuration(record))

  return (
    <div
      className={styles.recordRow}
      role="row"
      aria-rowindex={rowIndex}
      aria-selected={selected}
      tabIndex={0}
      data-record-id={row.id}
      data-kind={record.kind}
      data-status={record.status}
      data-nested={record.parentCallId !== null}
      onClick={onSelect}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect()
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          onNavigate(event.key === 'ArrowDown' ? 1 : -1)
        }
      }}
    >
      <span className={styles.step} role="gridcell">
        {isModelWithStep ? (
          <button
            type="button"
            aria-label={`折叠或展开第 ${String(record.step)} 步调用`}
            aria-expanded={!callsCollapsed}
            onClick={event => {
              event.stopPropagation()
              onToggleCalls()
            }}
          >
            <ChevronRight size={11} />
          </button>
        ) : (
          <i />
        )}
      </span>
      <span className={styles.kind} role="gridcell" data-kind={record.kind}>
        {recordLabels[record.kind]}
      </span>
      <span className={styles.recordText} role="gridcell" title={summary}>
        {summary}
      </span>
      <span className={styles.rowTime} role="gridcell" title={timeTitle}>
        {timeText}
      </span>
    </div>
  )
}

/** 渲染可虚拟滚动的轨迹记录表、更早历史加载按钮与「回到最新」悬浮按钮。 */
export function TrajectoryLedger({
  rows,
  recordCount,
  selectedId,
  collapsedTurns,
  collapsedCalls,
  viewport,
  scrollRef,
  hasMore,
  loadingOlder,
  follow,
  onLoadOlder,
  onScrollChange,
  onFollowLatest,
  onSelectRecord,
  onToggleTurn,
  onToggleCalls,
}: {
  readonly rows: readonly TrajectoryTableRow[]
  readonly recordCount: number
  readonly selectedId: string | null
  readonly collapsedTurns: ReadonlySet<number>
  readonly collapsedCalls: ReadonlySet<string>
  readonly viewport: { readonly top: number; readonly height: number }
  readonly scrollRef: RefObject<HTMLDivElement | null>
  readonly hasMore: boolean
  readonly loadingOlder: boolean
  readonly follow: boolean
  readonly onLoadOlder: () => void
  readonly onScrollChange: (top: number, height: number, atBottom: boolean) => void
  readonly onFollowLatest: () => void
  readonly onSelectRecord: (record: TraceRecord, reveal?: boolean) => void
  readonly onToggleTurn: (turn: number) => void
  readonly onToggleCalls: (groupKey: string) => void
}) {
  const useVirtualWindow = rows.length > VIRTUAL_THRESHOLD
  const sliceStart = useVirtualWindow
    ? Math.max(0, Math.floor(viewport.top / TRAJECTORY_ROW_HEIGHT) - VIRTUAL_OVERSCAN_ROWS)
    : 0
  const sliceEnd = useVirtualWindow
    ? Math.min(
        rows.length,
        Math.ceil((viewport.top + viewport.height) / TRAJECTORY_ROW_HEIGHT) + VIRTUAL_OVERSCAN_ROWS,
      )
    : rows.length

  return (
    <div className={styles.ledger}>
      {hasMore && (
        <button
          className={styles.loadOlder}
          type="button"
          disabled={loadingOlder}
          onClick={onLoadOlder}
        >
          {loadingOlder ? '正在加载更早记录…' : '加载更早记录'}
        </button>
      )}
      <div
        className={styles.tableScroll}
        ref={scrollRef}
        role="grid"
        aria-label="轨迹记录表"
        aria-rowcount={rows.length}
        onScroll={event => {
          const element = event.currentTarget
          const atBottom =
            element.scrollHeight - element.scrollTop - element.clientHeight <
            BOTTOM_FOLLOW_THRESHOLD_PX
          onScrollChange(element.scrollTop, element.clientHeight, atBottom)
        }}
      >
        {rows.length === 0 ? (
          <div className={styles.state} role="status">
            <strong>{recordCount === 0 ? '这个对话还没有轨迹' : '没有匹配的轨迹'}</strong>
            <span>
              {recordCount === 0
                ? '开始对话后，这里会按轮次记录输入、模型与工具。'
                : '清空搜索或时间区间后查看全部记录。'}
            </span>
          </div>
        ) : (
          <div style={{ height: rows.length * TRAJECTORY_ROW_HEIGHT, position: 'relative' }}>
            <div
              style={{ transform: `translateY(${String(sliceStart * TRAJECTORY_ROW_HEIGHT)}px)` }}
            >
              {rows.slice(sliceStart, sliceEnd).map((row, offset) => {
                const absoluteIndex = sliceStart + offset
                if (row.kind === 'turn') {
                  return (
                    <TurnHeaderRow
                      key={row.id}
                      row={row}
                      rowIndex={absoluteIndex + 1}
                      collapsed={collapsedTurns.has(row.turn)}
                      onToggle={() => onToggleTurn(row.turn)}
                    />
                  )
                }
                const groupKey = `${String(row.record.turn)}:${String(row.record.step)}`
                return (
                  <TraceRecordRow
                    key={row.id}
                    row={row}
                    rowIndex={absoluteIndex + 1}
                    selected={row.id === selectedId}
                    callsCollapsed={collapsedCalls.has(groupKey)}
                    onSelect={() => onSelectRecord(row.record)}
                    onNavigate={direction => {
                      const target = findNextRecordRow(rows, absoluteIndex, direction)
                      if (target === null) return
                      onSelectRecord(target.record, true)
                      requestAnimationFrame(() =>
                        document
                          .querySelector<HTMLElement>(`[data-record-id="${target.id}"]`)
                          ?.focus(),
                      )
                    }}
                    onToggleCalls={() => onToggleCalls(groupKey)}
                  />
                )
              })}
            </div>
          </div>
        )}
      </div>
      {!follow && recordCount > 0 && (
        <button className={styles.follow} type="button" onClick={onFollowLatest}>
          <ArrowDownToLine size={13} />
          回到最新
        </button>
      )}
    </div>
  )
}
