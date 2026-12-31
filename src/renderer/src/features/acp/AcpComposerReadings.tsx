/**
 * ACP 输入区下方读数条：复用原生 `ComposerStatus` 的独立圆角胶囊与 `AnchoredPanel` 向上浮层，
 * 在外部 ACP 引擎返回真实上下文占用、Token 用量、费用或账号/模型额度时呈现一致的 24px 状态行，
 * 并允许点开任意胶囊查看完整明细与刷新账号额度。
 * 运行在 renderer；仅维护当前展开面板状态，外层按会话标识重新挂载避免跨会话残留。
 */
import { BatteryMedium, Coins, Database, RefreshCw } from 'lucide-react'
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import { formatHubExactTokens, formatHubTokens } from '../../domain/session-hub.ts'
import { AnchoredPanel } from '../../shared/ui/AnchoredPanel.tsx'
import { StackedMeter } from '../../shared/ui/StackedMeter.tsx'
import { ContextRing, ReadingPill } from '../composer/ComposerReadingsPrimitives.tsx'
import styles from '../composer/ComposerStatus.module.css'
import {
  formatQuotaResetLabel,
  localizeQuotaBucketLabel,
  localizeQuotaGroupName,
  orderQuotaGroupsForModel,
  quotaGroupMatchesModel,
  resolveQuotaBucketTone,
  summarizeActiveQuota,
} from './acp-quota-format.ts'
import {
  formatAcpQuotaBadge,
  formatAcpQuotaTooltip,
  type AcpAccountQuotaBucket,
  type AcpAccountQuotaGroup,
  type AcpAccountQuotaSnapshot,
  type AcpOptionItem,
  type AcpSessionUsage,
} from './acp-types.ts'

/** ACP 输入区下方读数条属性。 */
export interface AcpComposerReadingsProps {
  readonly usage: AcpSessionUsage | null | undefined
  readonly quota?: AcpAccountQuotaSnapshot | null | undefined
  readonly currentModelName?: string | null | undefined
  readonly models?: readonly AcpOptionItem[] | undefined
  readonly quotaLoading?: boolean | undefined
  readonly trailing?: ReactNode
  readonly onRefreshQuota?: (() => void) | undefined
  readonly onRestoreFocus?: (() => void) | undefined
}

type AcpPanelKind = 'usage' | 'context' | 'quota'

function formatCost(amount: number, currency: string | null): string {
  const unit = (currency ?? 'USD').toUpperCase()
  if (unit === 'USD') return `$${amount.toFixed(amount < 0.01 ? 4 : 2)}`
  return `${amount.toFixed(2)} ${unit}`
}

function resolveTotalTokens(usage: AcpSessionUsage): number | null {
  if (usage.totalTokens !== null) return usage.totalTokens
  if (usage.inputTokens !== null && usage.outputTokens !== null) {
    return usage.inputTokens + usage.outputTokens
  }
  return null
}

function resolveContextTitle(input: {
  readonly contextUsed: number | null
  readonly contextSize: number | null
  readonly contextPercent: number | null
}): string {
  const { contextUsed, contextSize, contextPercent } = input
  if (contextPercent !== null && contextUsed !== null && contextSize !== null) {
    const overLimit = contextPercent > 100 ? '，超过标称窗口' : ''
    return `上下文占用 ${String(contextPercent)}%（${formatHubExactTokens(contextUsed)} / ${formatHubExactTokens(contextSize)} tok${overLimit}），点开查看详情`
  }
  if (contextUsed !== null) {
    return `已用上下文 ${formatHubExactTokens(contextUsed)} tok，点开查看详情`
  }
  return '上下文占用：点开查看详情'
}

function resolveUsagePillLabel(totalTokens: number | null, costText: string | null): string {
  if (totalTokens !== null) {
    const base = `Token 用量：共 ${formatHubExactTokens(totalTokens)} tok`
    return costText === null ? base : `${base}，费用 ${costText}`
  }
  return `会话费用：${costText ?? ''}`
}

function resolvePanelLabel(panel: AcpPanelKind | null, hasAccountGroups: boolean): string {
  if (panel === 'context') return '上下文占用'
  if (panel === 'usage') return 'Token 用量'
  return hasAccountGroups ? '账号额度' : '模型额度'
}

function AcpUsagePanel({
  usage,
  totalTokens,
  costText,
}: {
  readonly usage: AcpSessionUsage
  readonly totalTokens: number | null
  readonly costText: string | null
}) {
  const headlineValue =
    totalTokens !== null ? `${formatHubExactTokens(totalTokens)} tok` : (costText ?? '—')
  return (
    <>
      <header className={styles.panelHead}>
        <Database size={14} aria-hidden="true" />
        <strong>Token 用量</strong>
        <span>{headlineValue}</span>
      </header>
      <div className={styles.panelRule} aria-hidden="true" />
      <dl className={styles.panelRows}>
        <dt>输入</dt>
        <dd>
          {usage.inputTokens === null ? '—' : `${formatHubExactTokens(usage.inputTokens)} tok`}
        </dd>
        {usage.cachedReadTokens !== null && usage.cachedReadTokens > 0 && (
          <>
            <dt>缓存读取</dt>
            <dd>{formatHubExactTokens(usage.cachedReadTokens)} tok</dd>
          </>
        )}
        <dt>输出</dt>
        <dd>
          {usage.outputTokens === null ? '—' : `${formatHubExactTokens(usage.outputTokens)} tok`}
        </dd>
        {totalTokens !== null && (
          <>
            <dt>累计合计</dt>
            <dd>{formatHubExactTokens(totalTokens)} tok</dd>
          </>
        )}
        {costText !== null && (
          <>
            <dt>累计费用</dt>
            <dd>{costText}</dd>
          </>
        )}
      </dl>
    </>
  )
}

function AcpContextPanel({
  contextUsed,
  contextSize,
  contextPercent,
}: {
  readonly contextUsed: number | null
  readonly contextSize: number | null
  readonly contextPercent: number | null
}) {
  const percentText = contextPercent === null ? '—' : `${String(contextPercent)}%`
  const usedText = contextUsed === null ? '—' : formatHubTokens(contextUsed)
  const sizeText = contextSize === null ? '—' : formatHubTokens(contextSize)
  const capacity = Math.max(contextSize ?? 0, contextUsed ?? 0, 1)
  const segments =
    contextUsed !== null && contextUsed > 0
      ? [{ id: 'used', kind: 'used', label: '已用上下文', value: contextUsed }]
      : []
  const freeTokens =
    contextSize !== null && contextSize > 0 ? Math.max(0, contextSize - (contextUsed ?? 0)) : null

  return (
    <>
      <header className={styles.panelHead}>
        <strong>上下文已用 {percentText}</strong>
        <span>
          {usedText} / {sizeText}
        </span>
      </header>
      {(contextPercent ?? 0) > 100 && <p className={styles.panelNote}>超过标称窗口</p>}
      <StackedMeter
        size="compact"
        segments={segments}
        capacity={capacity}
        fallbackPercent={contextPercent}
        title="当前上下文占用比例"
      />
      <dl className={styles.panelRows}>
        <div className={styles.contextRow}>
          <dt>
            <i className={styles.contextSwatch} data-kind="used" aria-hidden="true" />
            已用上下文
          </dt>
          <dd>{contextUsed === null ? '—' : `${formatHubExactTokens(contextUsed)} tok`}</dd>
        </div>
        {contextSize !== null && contextSize > 0 && (
          <>
            <dt>窗口容量</dt>
            <dd>{formatHubExactTokens(contextSize)} tok</dd>
          </>
        )}
        {freeTokens !== null && (
          <div className={styles.contextRow}>
            <dt>
              <i className={styles.contextSwatch} data-kind="free" aria-hidden="true" />
              可用空间
            </dt>
            <dd>{formatHubExactTokens(freeTokens)} tok</dd>
          </div>
        )}
      </dl>
    </>
  )
}

function AcpQuotaBucketRow({ bucket }: { readonly bucket: AcpAccountQuotaBucket }) {
  const tone = resolveQuotaBucketTone(bucket)
  const reset = formatQuotaResetLabel(bucket.resetAt)
  const fillPercent = bucket.disabled ? 0 : Math.max(0, Math.min(100, bucket.remainingPercent ?? 0))
  let valueLabel = '—'
  if (bucket.disabled) valueLabel = '暂不可用'
  else if (bucket.remainingPercent === 0) valueLabel = '0% · 已用尽'
  else if (bucket.remainingPercent !== null) valueLabel = `${String(bucket.remainingPercent)}%`

  return (
    <li
      className={styles.quotaBucket}
      data-quota-tone={tone}
      title={bucket.description ?? undefined}
    >
      <div className={styles.quotaBucketHead}>
        <span className={styles.quotaBucketLabel}>{localizeQuotaBucketLabel(bucket)}</span>
        <span className={styles.quotaBucketValue}>{valueLabel}</span>
      </div>
      <div className={styles.quotaTrack} aria-hidden="true">
        <i className={styles.quotaFill} style={{ width: `${String(fillPercent)}%` }} />
      </div>
      {reset !== null && (
        <span
          className={styles.quotaReset}
          title={reset.exact ? `预计重置时间：${reset.exact}` : undefined}
        >
          {reset.short}
        </span>
      )}
    </li>
  )
}

function AcpModelQuotaRows({ models }: { readonly models: readonly AcpOptionItem[] }) {
  return (
    <ul className={styles.quotaBucketList} aria-label="模型剩余额度">
      {models.map(model => {
        const badge = formatAcpQuotaBadge(model.quota)
        const tip = formatAcpQuotaTooltip(model.quota)
        const percent = model.quota?.remainingPercent ?? null
        let tone: 'danger' | 'warning' | 'ok' = 'ok'
        if (percent !== null && percent <= 15) tone = 'danger'
        else if (percent !== null && percent <= 40) tone = 'warning'
        return (
          <li
            key={model.id}
            className={styles.quotaBucket}
            data-quota-tone={tone}
            title={tip ?? undefined}
          >
            <div className={styles.quotaBucketHead}>
              <span className={styles.quotaBucketLabel}>{model.name}</span>
              <span className={styles.quotaBucketValue}>{badge ?? '—'}</span>
            </div>
            {percent !== null && (
              <div className={styles.quotaTrack} aria-hidden="true">
                <i
                  className={styles.quotaFill}
                  style={{ width: `${String(Math.max(0, Math.min(100, percent)))}%` }}
                />
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function AcpQuotaPanel({
  orderedGroups,
  modelsWithQuota,
  currentModelName,
  quotaError,
  loading,
  onRefresh,
}: {
  readonly orderedGroups: readonly AcpAccountQuotaGroup[]
  readonly modelsWithQuota: readonly AcpOptionItem[]
  readonly currentModelName: string | null | undefined
  readonly quotaError: string | null
  readonly loading: boolean
  readonly onRefresh: (() => void) | undefined
}) {
  const hasAccountGroups = orderedGroups.length > 0
  return (
    <>
      <header className={styles.panelHead}>
        <BatteryMedium size={14} aria-hidden="true" />
        <strong>{hasAccountGroups ? '账号额度' : '模型额度'}</strong>
        {hasAccountGroups && onRefresh !== undefined && (
          <button
            type="button"
            className={styles.panelRefreshButton}
            aria-label="刷新额度"
            title="刷新账号额度"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw
              size={13}
              className={loading ? styles.panelRefreshSpin : undefined}
              aria-hidden="true"
            />
          </button>
        )}
      </header>
      <div className={styles.panelRule} aria-hidden="true" />
      {hasAccountGroups ? (
        <div className={styles.quotaGroups}>
          {orderedGroups.map(group => {
            const isCurrent = quotaGroupMatchesModel(group, currentModelName)
            return (
              <div
                key={group.name}
                className={styles.quotaGroup}
                data-quota-current={isCurrent ? 'true' : undefined}
              >
                <div className={styles.quotaGroupHead} title={group.description ?? undefined}>
                  <span className={styles.quotaGroupTitle}>
                    {localizeQuotaGroupName(group.name)}
                  </span>
                  {isCurrent && <span className={styles.quotaCurrentBadge}>当前</span>}
                </div>
                <ul className={styles.quotaBucketList}>
                  {group.buckets.map(bucket => (
                    <AcpQuotaBucketRow key={bucket.id} bucket={bucket} />
                  ))}
                </ul>
              </div>
            )
          })}
        </div>
      ) : (
        <AcpModelQuotaRows models={modelsWithQuota} />
      )}
      {quotaError && <p className={styles.panelNote}>{quotaError}</p>}
    </>
  )
}

interface AcpUsageMetrics {
  readonly contextUsed: number | null
  readonly contextSize: number | null
  readonly hasContext: boolean
  readonly contextPercent: number | null
  readonly totalTokens: number | null
  readonly costText: string | null
  readonly hasUsagePill: boolean
}

function resolveAcpUsageMetrics(usage: AcpSessionUsage | null | undefined): AcpUsageMetrics {
  const contextUsed = usage?.contextUsed ?? null
  const contextSize =
    usage?.contextSize !== null && usage?.contextSize !== undefined && usage.contextSize > 0
      ? usage.contextSize
      : null
  const hasContext = contextUsed !== null || contextSize !== null
  const contextPercent =
    contextUsed !== null && contextSize !== null
      ? Math.max(0, Math.round((contextUsed / contextSize) * 100))
      : null
  const totalTokens = usage ? resolveTotalTokens(usage) : null
  const costText =
    usage?.costAmount !== null && usage?.costAmount !== undefined
      ? formatCost(usage.costAmount, usage.costCurrency)
      : null
  const hasUsagePill =
    usage !== null && usage !== undefined && (totalTokens !== null || costText !== null)
  return {
    contextUsed,
    contextSize,
    hasContext,
    contextPercent,
    totalTokens,
    costText,
    hasUsagePill,
  }
}

function AcpReadingsPanelContent(props: {
  readonly panel: AcpPanelKind | null
  readonly usage: AcpSessionUsage | null | undefined
  readonly metrics: AcpUsageMetrics
  readonly orderedGroups: readonly AcpAccountQuotaGroup[]
  readonly modelsWithQuota: readonly AcpOptionItem[]
  readonly currentModelName: string | null | undefined
  readonly quotaError: string | null
  readonly quotaLoading: boolean
  readonly hasQuotaSummary: boolean
  readonly onRefreshQuota: (() => void) | undefined
}) {
  const {
    panel,
    usage,
    metrics,
    orderedGroups,
    modelsWithQuota,
    currentModelName,
    quotaError,
    quotaLoading,
    hasQuotaSummary,
    onRefreshQuota,
  } = props
  if (panel === 'usage' && metrics.hasUsagePill && usage) {
    return (
      <AcpUsagePanel usage={usage} totalTokens={metrics.totalTokens} costText={metrics.costText} />
    )
  }
  if (panel === 'context' && metrics.hasContext) {
    return (
      <AcpContextPanel
        contextUsed={metrics.contextUsed}
        contextSize={metrics.contextSize}
        contextPercent={metrics.contextPercent}
      />
    )
  }
  if (panel === 'quota' && hasQuotaSummary) {
    return (
      <AcpQuotaPanel
        orderedGroups={orderedGroups}
        modelsWithQuota={modelsWithQuota}
        currentModelName={currentModelName}
        quotaError={quotaError}
        loading={quotaLoading}
        onRefresh={onRefreshQuota}
      />
    )
  }
  return null
}

function AcpUsageReadingPill({
  totalTokens,
  costText,
  open,
  onToggle,
}: {
  readonly totalTokens: number | null
  readonly costText: string | null
  readonly open: boolean
  readonly onToggle: (anchor: HTMLButtonElement) => void
}) {
  return (
    <ReadingPill
      icon={
        totalTokens !== null ? (
          <Database size={14} aria-hidden="true" />
        ) : (
          <Coins size={14} aria-hidden="true" />
        )
      }
      label={resolveUsagePillLabel(totalTokens, costText)}
      title={
        totalTokens !== null
          ? '点开查看输入、输出、缓存读取与费用明细'
          : '点开查看当前会话费用与用量明细'
      }
      open={open}
      onClick={event => {
        onToggle(event.currentTarget)
      }}
    >
      {totalTokens !== null ? (
        <>
          {formatHubTokens(totalTokens)} tok
          {costText !== null && <span className={styles.secondaryReading}> · {costText}</span>}
        </>
      ) : (
        costText
      )}
    </ReadingPill>
  )
}

const EMPTY_MODELS: readonly AcpOptionItem[] = []

/** 渲染与原生会话一致的 ACP 底部读数胶囊组，并支持点开各胶囊查看用量、上下文与额度明细。 */
export const AcpComposerReadings = memo(function AcpComposerReadings({
  usage,
  quota,
  currentModelName,
  models = EMPTY_MODELS,
  quotaLoading = false,
  trailing,
  onRefreshQuota,
  onRestoreFocus,
}: AcpComposerReadingsProps) {
  const [opened, setOpened] = useState<{ kind: AcpPanelKind; anchor: HTMLButtonElement } | null>(
    null,
  )
  const [lastKind, setLastKind] = useState<AcpPanelKind | null>(null)
  if (opened !== null && opened.kind !== lastKind) setLastKind(opened.kind)
  const panel = opened?.kind ?? null
  const panelKey = panel ?? lastKind ?? 'closed'
  const clearLastKind = useCallback(() => {
    setLastKind(null)
  }, [])
  const dismiss = useCallback(() => {
    setOpened(null)
    onRestoreFocus?.()
  }, [onRestoreFocus])
  const toggle = (kind: AcpPanelKind, anchor: HTMLButtonElement) => {
    setOpened(value => (value?.anchor === anchor ? null : { kind, anchor }))
  }

  const metrics = resolveAcpUsageMetrics(usage)
  const modelsWithQuota = useMemo(() => models.filter(item => item.quota != null), [models])
  const orderedGroups = useMemo(
    () => orderQuotaGroupsForModel(quota?.groups ?? [], currentModelName),
    [currentModelName, quota?.groups],
  )
  const quotaSummary = useMemo(
    () => summarizeActiveQuota(quota, currentModelName, modelsWithQuota),
    [currentModelName, modelsWithQuota, quota],
  )

  const hasTrailing = trailing !== undefined && trailing !== null && trailing !== false
  if (!metrics.hasUsagePill && !metrics.hasContext && quotaSummary === null && !hasTrailing) {
    return null
  }

  const {
    contextUsed,
    contextSize,
    hasContext,
    contextPercent,
    totalTokens,
    costText,
    hasUsagePill,
  } = metrics
  const hasAccountGroups = orderedGroups.length > 0
  const panelAvailable =
    (panel === 'usage' && hasUsagePill) ||
    (panel === 'context' && hasContext) ||
    (panel === 'quota' && quotaSummary !== null)
  const quotaShortText = quotaSummary?.fullText.replace(/^额度\s+/u, '') ?? ''

  return (
    <div className={styles.readings} data-composer-readings="true" aria-label="ACP 会话用量读数">
      {hasUsagePill && usage && (
        <AcpUsageReadingPill
          totalTokens={totalTokens}
          costText={costText}
          open={panel === 'usage'}
          onToggle={anchor => {
            toggle('usage', anchor)
          }}
        />
      )}
      {hasContext && (
        <ReadingPill
          icon={<ContextRing percent={contextPercent} />}
          label={
            contextPercent === null ? '上下文占用未知' : `上下文占用 ${String(contextPercent)}%`
          }
          title={resolveContextTitle({ contextUsed, contextSize, contextPercent })}
          open={panel === 'context'}
          onClick={event => {
            toggle('context', event.currentTarget)
          }}
        >
          {contextPercent === null ? '上下文' : `${String(contextPercent)}%`}
        </ReadingPill>
      )}
      {quotaSummary !== null && (
        <ReadingPill
          icon={<BatteryMedium size={14} aria-hidden="true" />}
          label={
            quotaSummary.kind === 'account'
              ? `账号额度：${quotaShortText}`
              : `模型额度：${quotaShortText}`
          }
          title={`${quotaSummary.title}；点开查看全部模型额度与重置时间`}
          open={panel === 'quota'}
          onClick={event => {
            toggle('quota', event.currentTarget)
          }}
        >
          {quotaSummary.primaryText}
          {quotaSummary.secondaryText !== null && (
            <span className={styles.secondaryReading}>{quotaSummary.secondaryText}</span>
          )}
        </ReadingPill>
      )}
      {trailing}
      <AnchoredPanel
        key={panelKey}
        open={panelAvailable}
        anchor={opened?.anchor ?? null}
        side="top"
        align="end"
        motion="morph"
        onExited={clearLastKind}
        className={styles.panel}
        label={resolvePanelLabel(panel, hasAccountGroups)}
        onDismiss={dismiss}
      >
        <AcpReadingsPanelContent
          panel={panel}
          usage={usage}
          metrics={metrics}
          orderedGroups={orderedGroups}
          modelsWithQuota={modelsWithQuota}
          currentModelName={currentModelName}
          quotaError={quota?.error ?? null}
          quotaLoading={quotaLoading}
          hasQuotaSummary={quotaSummary !== null}
          onRefreshQuota={onRefreshQuota}
        />
      </AnchoredPanel>
    </div>
  )
})
