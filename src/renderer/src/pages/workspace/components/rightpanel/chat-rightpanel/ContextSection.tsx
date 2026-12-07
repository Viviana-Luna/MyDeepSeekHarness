/**
 * 右侧浮岛「上下文」分区：展示上下文占比、像素预算多色分段条、按占比降序的等宽明细清单，
 * 以及可按需展开的 Token 用量与耗时速度子项（同时兼容原生会话与 ACP 会话读数）。
 * 运行在 renderer；仅维护分段悬停与子项展开态，无外部副作用。
 */
import { ChevronRight } from 'lucide-react'
import { useId, useMemo, useState, type ReactNode } from 'react'
import {
  formatHubDuration,
  formatHubExactTokens,
  formatHubSpeed,
  formatHubTokens,
  hubCacheHitPercent,
  hubHasUsage,
  hubTotalTokens,
  type HubContext,
  type HubContextBreakdown,
  type HubStats,
  type HubTokenUsage,
} from '../../../../../domain/session-hub.ts'
import type { AcpSessionUsage } from '../../../../../features/acp/acp-types.ts'
import { RailSection } from '../../../../../shared/ui/RailSection.tsx'
import { StackedMeter } from '../../../../../shared/ui/StackedMeter.tsx'
import type { StackedMeterSegment } from '../../../../../shared/ui/stacked-meter.ts'
import styles from './ChatRightPanel.module.css'

interface ContextRowModel {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly value: number
  readonly muted?: boolean | undefined
}

function formatPercentColumn(value: number, capacity: number | null): string {
  if (capacity === null || capacity <= 0) return '—'
  const raw = (value / capacity) * 100
  if (raw >= 100) return `${String(Math.round(raw))}%`
  return `${raw.toFixed(1)}%`
}

function formatAcpCost(amount: number, currency: string | null): string {
  const unit = (currency ?? 'USD').toUpperCase()
  if (unit === 'USD') return `$${amount.toFixed(amount < 0.01 ? 4 : 2)}`
  return `${amount.toFixed(2)} ${unit}`
}

function resolveContextPercent(
  context: HubContext,
  projected: number | null,
  windowSize: number | null,
): number | null {
  if (context.awaitingUsage === true) return null
  if (projected !== null && windowSize !== null && windowSize > 0) {
    return Math.max(0, Math.round((projected / windowSize) * 100))
  }
  return context.percent
}

function resolveContextHeadline(awaitingUsage: boolean, percent: number | null): string {
  if (awaitingUsage) return '等待更新'
  if (percent === null) return '—'
  return `${String(percent)}% 已用`
}

function resolveRatioText(projected: number | null, windowSize: number | null): string {
  if (projected !== null && windowSize !== null) {
    return `${formatHubTokens(projected)} / ${formatHubTokens(windowSize)}`
  }
  if (projected !== null) return formatHubTokens(projected)
  return '—'
}

function resolveUsageSummary(
  usage: HubTokenUsage | null,
  acpUsage: AcpSessionUsage | null,
): string {
  if (acpUsage !== null) {
    const total =
      acpUsage.totalTokens ??
      (acpUsage.inputTokens !== null && acpUsage.outputTokens !== null
        ? acpUsage.inputTokens + acpUsage.outputTokens
        : null)
    const parts: string[] = []
    if (total !== null) parts.push(formatHubTokens(total))
    if (acpUsage.costAmount !== null) {
      parts.push(formatAcpCost(acpUsage.costAmount, acpUsage.costCurrency))
    }
    return parts.length > 0 ? parts.join(' · ') : '—'
  }
  if (usage === null || !hubHasUsage(usage)) return '—'
  const total = formatHubTokens(hubTotalTokens(usage))
  const hit = hubCacheHitPercent(usage)
  return hit === null ? total : `${total} · 命中 ${String(hit)}%`
}

function resolveSpeedSummary(stats: HubStats | null): string {
  if (stats?.speed) return formatHubSpeed(stats.speed.tokensPerSecond)
  if (stats !== null) return formatHubDuration(stats.llmMs)
  return '—'
}

function buildBreakdownRows(input: {
  readonly breakdown: HubContextBreakdown | null
  readonly projected: number | null
  readonly windowSize: number | null
}): {
  readonly activeRows: readonly ContextRowModel[]
  readonly freeRow: ContextRowModel | null
  readonly capacity: number
} {
  const { breakdown, projected, windowSize } = input
  let activeRows: ContextRowModel[] = []
  if (breakdown !== null) {
    activeRows = [
      { id: 'system', kind: 'system', label: '系统提示词', value: breakdown.systemTokens },
      { id: 'tools', kind: 'tools', label: '工具定义', value: breakdown.toolsTokens },
      { id: 'messages', kind: 'messages', label: '对话消息', value: breakdown.messageTokens },
    ].toSorted((left, right) => right.value - left.value)
  } else if (projected !== null && projected > 0) {
    activeRows = [{ id: 'used', kind: 'used', label: '已用上下文', value: projected }]
  }

  const activeSum = activeRows.reduce((total, row) => total + row.value, 0)
  const effectiveUsed = projected ?? activeSum
  const capacity = Math.max(windowSize ?? 0, activeSum, effectiveUsed, 1)
  const freeValue =
    windowSize !== null && windowSize > 0 ? Math.max(0, windowSize - effectiveUsed) : 0
  const freeRow: ContextRowModel | null =
    freeValue > 0 && activeRows.length > 0
      ? { id: 'free', kind: 'free', label: '可用空间', value: freeValue, muted: true }
      : null

  return { activeRows, freeRow, capacity }
}

function InlineDisclosure({
  title,
  summary,
  defaultOpen = false,
  children,
}: {
  readonly title: string
  readonly summary: string
  readonly defaultOpen?: boolean | undefined
  readonly children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()
  return (
    <div>
      <button
        type="button"
        className={styles.subToggle}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen(previous => !previous)
        }}
      >
        <ChevronRight size={13} className={styles.subChevron} aria-hidden="true" />
        <span className={styles.subTitle}>{title}</span>
        <span className={styles.subCount}>{summary}</span>
      </button>
      {open && <div id={panelId}>{children}</div>}
    </div>
  )
}

function UsageDetailsContent({
  usage,
  acpUsage,
}: {
  readonly usage: HubTokenUsage | null
  readonly acpUsage?: AcpSessionUsage | null | undefined
}) {
  if (acpUsage) {
    const total =
      acpUsage.totalTokens ??
      (acpUsage.inputTokens !== null && acpUsage.outputTokens !== null
        ? acpUsage.inputTokens + acpUsage.outputTokens
        : null)
    return (
      <dl className={styles.detailList}>
        <dt>输入</dt>
        <dd>{acpUsage.inputTokens === null ? '—' : formatHubExactTokens(acpUsage.inputTokens)}</dd>
        <dt>输出</dt>
        <dd>
          {acpUsage.outputTokens === null ? '—' : formatHubExactTokens(acpUsage.outputTokens)}
        </dd>
        <dt>合计</dt>
        <dd>{total === null ? '—' : formatHubExactTokens(total)}</dd>
        {acpUsage.costAmount !== null && (
          <>
            <dt>费用</dt>
            <dd>{formatAcpCost(acpUsage.costAmount, acpUsage.costCurrency)}</dd>
          </>
        )}
      </dl>
    )
  }
  const cacheHit = usage === null ? null : hubCacheHitPercent(usage)
  return (
    <dl className={styles.detailList}>
      <dt>未缓存输入</dt>
      <dd>{usage === null ? '—' : formatHubExactTokens(usage.uncachedInput)}</dd>
      <dt>缓存读取</dt>
      <dd>{usage === null ? '—' : formatHubExactTokens(usage.cacheRead)}</dd>
      {usage !== null && usage.cacheWrite > 0 && (
        <>
          <dt>缓存写入</dt>
          <dd>{formatHubExactTokens(usage.cacheWrite)}</dd>
        </>
      )}
      <dt>输出</dt>
      <dd>{usage === null ? '—' : formatHubExactTokens(usage.output)}</dd>
      {cacheHit !== null && (
        <>
          <dt>缓存命中</dt>
          <dd>{cacheHit}%</dd>
        </>
      )}
    </dl>
  )
}

function StatsDetailsContent({ stats }: { readonly stats: HubStats | null }) {
  return (
    <dl className={styles.detailList}>
      <dt>输出速度</dt>
      <dd>{formatHubSpeed(stats?.speed?.tokensPerSecond ?? null)}</dd>
      <dt>模型耗时</dt>
      <dd>{stats === null ? '—' : formatHubDuration(stats.llmMs)}</dd>
      <dt>工具耗时</dt>
      <dd>{stats === null ? '—' : formatHubDuration(stats.toolMs)}</dd>
      <dt>平均首字</dt>
      <dd>
        {stats === null || stats.ttftSteps === 0
          ? '—'
          : formatHubDuration(stats.ttftMs / stats.ttftSteps)}
      </dd>
    </dl>
  )
}

/** 右侧浮岛「上下文」分区属性。 */
export interface ContextSectionProps {
  readonly context: HubContext
  readonly breakdown: HubContextBreakdown | null
  readonly usage: HubTokenUsage | null
  readonly stats: HubStats | null
  readonly acpUsage?: AcpSessionUsage | null | undefined
}

/** 渲染右侧浮岛的上下文占比、多色分段条、分类明细与可展开用量/耗时区。 */
export function ContextSection({
  context,
  breakdown,
  usage,
  stats,
  acpUsage = null,
}: ContextSectionProps) {
  const [activeId, setActiveId] = useState<string | null>(null)
  const projected =
    acpUsage !== null && acpUsage.contextUsed !== null
      ? acpUsage.contextUsed
      : context.projectedTokens
  const windowSize =
    acpUsage !== null && acpUsage.contextSize !== null && acpUsage.contextSize > 0
      ? acpUsage.contextSize
      : context.window
  const percent = resolveContextPercent(context, projected, windowSize)

  const { activeRows, freeRow, capacity } = useMemo(
    () => buildBreakdownRows({ breakdown: acpUsage ? null : breakdown, projected, windowSize }),
    [acpUsage, breakdown, projected, windowSize],
  )

  const meterSegments = useMemo<readonly StackedMeterSegment[]>(
    () =>
      activeRows.map(row => ({
        id: row.id,
        kind: row.kind,
        label: row.label,
        value: row.value,
        detail: `${formatHubTokens(row.value)} (${formatPercentColumn(row.value, windowSize ?? capacity)})`,
      })),
    [activeRows, capacity, windowSize],
  )

  const headline = resolveContextHeadline(context.awaitingUsage === true, percent)
  const ratioText = resolveRatioText(projected, windowSize)
  const collapsedSummary =
    percent !== null && ratioText !== '—' ? `${String(percent)}% · ${ratioText}` : headline
  const usageSummary = resolveUsageSummary(usage, acpUsage)
  const speedSummary = resolveSpeedSummary(stats)

  return (
    <RailSection id="context" title="上下文" summary={collapsedSummary} defaultOpen>
      <div className={styles.contextSummary}>
        <strong className={styles.contextPercent} data-context-percent="true">
          {headline}
        </strong>
        <span
          className={styles.contextRatio}
          title={
            projected !== null && windowSize !== null
              ? `${formatHubExactTokens(projected)} / ${formatHubExactTokens(windowSize)} tokens`
              : undefined
          }
        >
          {ratioText}
        </span>
      </div>
      <StackedMeter
        segments={meterSegments}
        capacity={capacity}
        fallbackPercent={percent}
        activeId={activeId}
        onActiveIdChange={setActiveId}
        showReadout
        title="上下文占比构成"
      />
      {(percent ?? 0) > 100 && (
        <p className={`${styles.contextNote} ${styles.contextWarning}`}>超过标称窗口</p>
      )}
      {context.nativeCompaction && (
        <p className={styles.contextNote}>已使用原生压缩，本地历史不等于请求占用。</p>
      )}
      {activeRows.length > 0 ? (
        <ul className={styles.breakdownList} aria-label="上下文构成明细">
          {activeRows.map(row => (
            <li
              key={row.id}
              className={styles.breakdownRow}
              data-active={activeId === row.id ? 'true' : undefined}
              onPointerEnter={() => {
                setActiveId(row.id)
              }}
              onPointerLeave={() => {
                setActiveId(null)
              }}
            >
              <i className={styles.swatch} data-kind={row.kind} aria-hidden="true" />
              <span className={styles.rowLabel}>{row.label}</span>
              <span className={styles.rowValue} title={`${formatHubExactTokens(row.value)} tokens`}>
                {formatHubTokens(row.value)}
              </span>
              <span className={styles.rowPercent}>
                {formatPercentColumn(row.value, windowSize ?? capacity)}
              </span>
            </li>
          ))}
          {freeRow !== null && (
            <>
              <li className={styles.breakdownDivider} aria-hidden="true" />
              <li className={styles.breakdownRow} data-muted="true">
                <i className={styles.swatch} data-kind={freeRow.kind} aria-hidden="true" />
                <span className={styles.rowLabel}>{freeRow.label}</span>
                <span
                  className={styles.rowValue}
                  title={`${formatHubExactTokens(freeRow.value)} tokens`}
                >
                  {formatHubTokens(freeRow.value)}
                </span>
                <span className={styles.rowPercent}>
                  {formatPercentColumn(freeRow.value, windowSize ?? capacity)}
                </span>
              </li>
            </>
          )}
        </ul>
      ) : (
        <p className={styles.contextNote}>
          {context.awaitingUsage ? '等待后续成功请求更新占用。' : '暂无上下文使用信息'}
        </p>
      )}
      <div className={styles.subDisclosures}>
        <InlineDisclosure title="Token 用量" summary={usageSummary}>
          <UsageDetailsContent usage={usage} acpUsage={acpUsage} />
        </InlineDisclosure>
        {acpUsage === null && (
          <InlineDisclosure title="耗时与速度" summary={speedSummary}>
            <StatsDetailsContent stats={stats} />
          </InlineDisclosure>
        )}
      </div>
    </RailSection>
  )
}
