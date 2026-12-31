/**
 * 右侧浮岛「额度」分区：展示外部 ACP 引擎（如 Antigravity）的账号级模型分组剩余额度、
 * 进度条与重置倒计时，并在自定义引擎仅上报单模型额度时平滑退回展示模型级剩余额度。
 * 运行在 renderer；纯展示组件，仅通过回调触发手动刷新。
 */
import { RefreshCw } from 'lucide-react'
import { memo, useMemo } from 'react'
import {
  formatQuotaResetLabel,
  localizeQuotaBucketLabel,
  localizeQuotaGroupName,
  orderQuotaGroupsForModel,
  quotaGroupMatchesModel,
  resolveQuotaBucketTone,
  shortQuotaBucketTag,
} from '../../../../../features/acp/acp-quota-format.ts'
import {
  formatAcpQuotaBadge,
  formatAcpQuotaTooltip,
  type AcpAccountQuotaBucket,
  type AcpAccountQuotaGroup,
  type AcpAccountQuotaSnapshot,
  type AcpOptionItem,
} from '../../../../../features/acp/acp-types.ts'
import { RailSection } from '../../../../../shared/ui/RailSection.tsx'
import styles from './ChatRightPanel.module.css'

export { formatQuotaResetLabel } from '../../../../../features/acp/acp-quota-format.ts'

/** 右侧浮岛「额度」分区属性。 */
export interface QuotaSectionProps {
  readonly quota: AcpAccountQuotaSnapshot | null | undefined
  readonly loading?: boolean | undefined
  readonly supported?: boolean | undefined
  readonly currentModelName?: string | null | undefined
  readonly models?: readonly AcpOptionItem[] | undefined
  readonly onRefresh?: (() => void) | undefined
}

function buildCollapsedQuotaSummary(
  groups: readonly AcpAccountQuotaGroup[],
  loading: boolean,
): string | undefined {
  const primary = groups[0]
  if (!primary) return loading ? '读取中…' : undefined
  const parts = primary.buckets
    .filter(bucket => !bucket.disabled && bucket.remainingPercent !== null)
    .slice(0, 2)
    .map(bucket => `${shortQuotaBucketTag(bucket)} ${String(bucket.remainingPercent)}%`)
  if (parts.length > 0) return parts.join(' · ')
  return primary.buckets.some(bucket => bucket.disabled) ? '已限额' : undefined
}

function QuotaBucketRow({ bucket }: { readonly bucket: AcpAccountQuotaBucket }) {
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

function ModelQuotaFallbackList({ models }: { readonly models: readonly AcpOptionItem[] }) {
  return (
    <ul className={styles.quotaModelList} aria-label="模型剩余额度">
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

function QuotaGroupsList({
  groups,
  currentModelName,
}: {
  readonly groups: readonly AcpAccountQuotaGroup[]
  readonly currentModelName: string | null
}) {
  return (
    <div className={styles.quotaGroups}>
      {groups.map(group => {
        const isCurrent = quotaGroupMatchesModel(group, currentModelName)
        return (
          <div
            key={group.name}
            className={styles.quotaGroup}
            data-quota-current={isCurrent ? 'true' : undefined}
          >
            <div className={styles.quotaGroupHead} title={group.description ?? undefined}>
              <span className={styles.quotaGroupTitle}>{localizeQuotaGroupName(group.name)}</span>
              {isCurrent && <span className={styles.quotaCurrentBadge}>当前</span>}
            </div>
            <ul className={styles.quotaBucketList}>
              {group.buckets.map(bucket => (
                <QuotaBucketRow key={bucket.id} bucket={bucket} />
              ))}
            </ul>
          </div>
        )
      })}
    </div>
  )
}

function QuotaSectionBody({
  orderedGroups,
  modelsWithQuota,
  currentModelName,
  loading,
  error,
  onRefresh,
}: {
  readonly orderedGroups: readonly AcpAccountQuotaGroup[]
  readonly modelsWithQuota: readonly AcpOptionItem[]
  readonly currentModelName: string | null
  readonly loading: boolean
  readonly error: string | null
  readonly onRefresh: (() => void) | undefined
}) {
  if (orderedGroups.length > 0) {
    return <QuotaGroupsList groups={orderedGroups} currentModelName={currentModelName} />
  }
  if (modelsWithQuota.length > 0) {
    return <ModelQuotaFallbackList models={modelsWithQuota} />
  }
  if (loading) {
    return <p className={styles.contextNote}>正在读取账号额度…</p>
  }
  if (error) {
    return (
      <div className={styles.quotaErrorRow}>
        <p className={styles.contextNote}>{error}</p>
        {onRefresh && (
          <button type="button" className={styles.quotaRetryLink} onClick={onRefresh}>
            重试
          </button>
        )}
      </div>
    )
  }
  return <p className={styles.contextNote}>暂无账号额度信息</p>
}

/** 渲染右侧浮岛的 ACP 账号/模型剩余额度与重置倒计时分区。 */
export const QuotaSection = memo(function QuotaSection({
  quota,
  loading = false,
  supported = false,
  currentModelName = null,
  models = [],
  onRefresh,
}: QuotaSectionProps) {
  const modelsWithQuota = useMemo(() => models.filter(item => item.quota != null), [models])
  const orderedGroups = useMemo(
    () => orderQuotaGroupsForModel(quota?.groups ?? [], currentModelName),
    [currentModelName, quota?.groups],
  )

  const showAccountMode = supported || quota?.supported === true
  if (!showAccountMode && modelsWithQuota.length === 0) return null

  const summary = buildCollapsedQuotaSummary(orderedGroups, loading)
  const trailing =
    showAccountMode && onRefresh !== undefined ? (
      <button
        type="button"
        className={styles.quotaRefreshButton}
        aria-label="刷新额度"
        title="刷新账号额度"
        disabled={loading}
        onClick={onRefresh}
      >
        <RefreshCw
          size={13}
          className={loading ? styles.quotaRefreshSpin : undefined}
          aria-hidden="true"
        />
      </button>
    ) : undefined

  return (
    <RailSection id="quota" title="额度" summary={summary} trailing={trailing} defaultOpen>
      <QuotaSectionBody
        orderedGroups={orderedGroups}
        modelsWithQuota={modelsWithQuota}
        currentModelName={currentModelName}
        loading={loading}
        error={quota?.error ?? null}
        onRefresh={onRefresh}
      />
    </RailSection>
  )
})
