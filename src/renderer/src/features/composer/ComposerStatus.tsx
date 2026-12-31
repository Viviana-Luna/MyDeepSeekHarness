/**
 * 输入卡片下方的会话读数组：展示上下文占用、输出速度统计、累计 Token 用量与后台命令入口，
 * 点击任意读数胶囊后通过 `AnchoredPanel` 向上展开明细面板。
 * 运行在 renderer；仅消费核心投影数据，不推算账单也不持有跨会话状态。
 */
import { Database, Gauge, LoaderCircle } from 'lucide-react'
import { useCallback, useMemo, useState, type ReactNode } from 'react'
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
} from '../../domain/session-hub.ts'
import { PluginActions } from '../../plugins/react.tsx'
import { AnchoredPanel } from '../../shared/ui/AnchoredPanel.tsx'
import { StackedMeter } from '../../shared/ui/StackedMeter.tsx'
import { isActiveJobStatus } from '../../../../shared/command-jobs.ts'
import { BackgroundJobsPill } from '../command-watch/BackgroundJobsPill.tsx'
import { useOptionalCommandWatch } from '../command-watch/CommandWatchProvider.tsx'
import { useOptionalOrchestration } from '../orchestration/OrchestrationProvider.tsx'
import {
  mergeNativeAndOrchestratedSubagents,
  SubagentJobsPill,
  useNativeSubagentSummaries,
} from '../subagent-watch/SubagentJobsPill.tsx'
import { useOptionalSubagentWatch } from '../subagent-watch/SubagentWatchProvider.tsx'
import { ContextRing, ReadingPill } from './ComposerReadingsPrimitives.tsx'
import styles from './ComposerStatus.module.css'

/** 原生会话输入区读数条属性。 */
export interface ComposerStatusProps {
  readonly sessionId?: string | null | undefined
  readonly usage: HubTokenUsage | null
  readonly context: HubContext
  readonly breakdown?: HubContextBreakdown | null
  readonly stats: HubStats | null
  /** 会话是否正在产出，用于区分“尚无读数”与“统计中”。 */
  readonly running: boolean
  /** 面板关闭时归还焦点给输入区。 */
  readonly onRestoreFocus: () => void
}

type ReadingPanelKind = 'context' | 'stats' | 'usage'

interface OpenedPanelState {
  readonly kind: ReadingPanelKind
  readonly anchor: HTMLButtonElement
}

function formatContextPillText(context: HubContext): string {
  if (context.awaitingUsage) return '等待更新'
  if (context.percent === null) return '上下文'
  return `${String(context.percent)}%`
}

function formatContextPillLabel(context: HubContext): string {
  if (context.awaitingUsage) return '请求占用等待更新'
  if (context.percent === null) return '上下文占用未知'
  return `上下文占用 ${String(context.percent)}%`
}

function formatContextPillTitle(context: HubContext): string {
  if (context.awaitingUsage) {
    return '等待后续成功请求报告有效占用；旧读数不代表压缩后的请求'
  }
  if (context.percent === null) return '上下文占用：等待运行核心报告用量'
  const overLimitNote = context.percent > 100 ? '，超过标称窗口' : ''
  const capacityNote =
    context.window === null ? '' : `，容量 ${formatHubTokens(context.window)} tok`
  return `上下文占用 ${String(context.percent)}%${overLimitNote}${capacityNote}`
}

function panelAccessibleLabel(kind: ReadingPanelKind | null): string {
  if (kind === 'stats') return '会话统计'
  if (kind === 'context') return '上下文占用'
  return 'Token 用量'
}

function hasAnyContextReading(context: HubContext): boolean {
  return (
    context.awaitingUsage === true ||
    context.percent !== null ||
    context.projectedTokens !== null ||
    context.window !== null
  )
}

function SessionStatsDetail({ stats }: { readonly stats: HubStats }) {
  const averageTtft = stats.ttftSteps > 0 ? formatHubDuration(stats.ttftMs / stats.ttftSteps) : '—'
  return (
    <>
      <header className={styles.panelHead}>
        <Gauge size={14} aria-hidden="true" />
        <strong>会话统计</strong>
      </header>
      <div className={styles.panelRule} aria-hidden="true" />
      <dl className={styles.panelRows}>
        <dt>模型用时</dt>
        <dd>{formatHubDuration(stats.llmMs)}</dd>
        <dt>工具调用用时</dt>
        <dd>{formatHubDuration(stats.toolMs)}</dd>
        <dt>首 token 平均（TTFT）</dt>
        <dd>{averageTtft}</dd>
        <dt>输出速度（TPS）</dt>
        <dd>{formatHubSpeed(stats.speed?.tokensPerSecond ?? null)}</dd>
      </dl>
    </>
  )
}

function TokenUsageDetail({ usage }: { readonly usage: HubTokenUsage }) {
  const cacheHit = hubCacheHitPercent(usage)
  return (
    <>
      <header className={styles.panelHead}>
        <Database size={14} aria-hidden="true" />
        <strong>Token 用量</strong>
        <span>{formatHubExactTokens(hubTotalTokens(usage))} tok</span>
      </header>
      <div className={styles.panelRule} aria-hidden="true" />
      <dl className={styles.panelRows}>
        <dt>缓存命中</dt>
        <dd>{cacheHit === null ? '—' : `${String(cacheHit)}%`}</dd>
        <dt>未缓存输入</dt>
        <dd>{formatHubExactTokens(usage.uncachedInput)} tok</dd>
        <dt>缓存读取</dt>
        <dd>{formatHubExactTokens(usage.cacheRead)} tok</dd>
        {usage.cacheWrite > 0 && (
          <>
            <dt>缓存写入</dt>
            <dd>{formatHubExactTokens(usage.cacheWrite)} tok</dd>
          </>
        )}
        <dt>输出</dt>
        <dd>{formatHubExactTokens(usage.output)} tok</dd>
      </dl>
    </>
  )
}

function ContextUsageDetail({
  context,
  breakdown,
}: {
  readonly context: HubContext
  readonly breakdown: HubContextBreakdown | null
}) {
  const segments =
    breakdown === null
      ? []
      : [
          { id: 'system', kind: 'system', label: '系统提示词', value: breakdown.systemTokens },
          { id: 'tools', kind: 'tools', label: '工具定义', value: breakdown.toolsTokens },
          { id: 'messages', kind: 'messages', label: '对话消息', value: breakdown.messageTokens },
        ]
  const segmentSum = segments.reduce((sum, segment) => sum + segment.value, 0)
  const meterCapacity = Math.max(context.window ?? 0, segmentSum, 1)
  const percentText = context.percent === null ? '—' : `${String(context.percent)}%`
  const heading = context.awaitingUsage ? '请求占用：等待更新' : `上下文已用 ${percentText}`
  const projectedText =
    context.projectedTokens === null ? '—' : `~${formatHubTokens(context.projectedTokens)}`
  const windowText = context.window === null ? '—' : formatHubTokens(context.window)

  return (
    <>
      <header className={styles.panelHead}>
        <strong>{heading}</strong>
        <span>
          {projectedText} / {windowText}
        </span>
      </header>
      {(context.percent ?? 0) > 100 && <p className={styles.panelNote}>超过标称窗口</p>}
      {context.nativeCompaction && (
        <p className={styles.panelNote}>
          已使用原生压缩；后续请求从压缩结果继续，本地历史不会全部重发。
          {context.awaitingUsage && '等待后续成功请求更新占用。'}
        </p>
      )}
      {context.nativeCompaction && segments.length > 0 && (
        <p className={styles.panelNote}>本地保留历史与配置（估算，非请求占用）</p>
      )}
      <StackedMeter
        size="compact"
        segments={segments}
        capacity={meterCapacity}
        fallbackPercent={context.percent}
        title="各部分为估算值"
      />
      {segments.length > 0 ? (
        <dl className={styles.panelRows}>
          {segments.map(segment => (
            <div className={styles.contextRow} key={segment.kind}>
              <dt>
                <i className={styles.contextSwatch} data-kind={segment.kind} />
                {segment.label}
              </dt>
              <dd>~{formatHubTokens(segment.value)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className={styles.panelNote}>
          {context.percent === null ? '等待上下文用量。' : '暂无上下文构成明细。'}
        </p>
      )}
    </>
  )
}

function renderPanelBody(options: {
  readonly panel: ReadingPanelKind | null
  readonly statsVisible: boolean
  readonly stats: HubStats | null
  readonly context: HubContext
  readonly breakdown: HubContextBreakdown | null
  readonly usage: HubTokenUsage | null
}): ReactNode {
  const { panel, statsVisible, stats, context, breakdown, usage } = options
  if (panel === 'stats' && statsVisible && stats !== null) {
    return <SessionStatsDetail stats={stats} />
  }
  if (panel === 'context') {
    return <ContextUsageDetail context={context} breakdown={breakdown} />
  }
  if (panel === 'usage' && usage !== null) {
    return <TokenUsageDetail usage={usage} />
  }
  return null
}

/** 渲染输入卡片下方的会话读数胶囊组，无任何读数且未运行时整条隐藏不占位。 */
export function ComposerStatus({
  sessionId,
  usage,
  context,
  breakdown = null,
  stats,
  running,
  onRestoreFocus,
}: ComposerStatusProps) {
  const commandWatch = useOptionalCommandWatch()
  const subagentWatch = useOptionalSubagentWatch()
  const orchestration = useOptionalOrchestration()
  const [subagentPanelOpen, setSubagentPanelOpen] = useState(false)
  const nativeSubagents = useNativeSubagentSummaries(
    subagentWatch !== null ? sessionId : null,
    running,
    subagentPanelOpen,
  )
  const orchestratedRuns = useMemo(
    () => (sessionId && orchestration ? orchestration.runsForParent(sessionId) : []),
    [orchestration, sessionId],
  )
  const subagentItems = useMemo(
    () => mergeNativeAndOrchestratedSubagents(nativeSubagents.items, orchestratedRuns),
    [nativeSubagents.items, orchestratedRuns],
  )
  const [opened, setOpened] = useState<OpenedPanelState | null>(null)
  const [lastOpenedKind, setLastOpenedKind] = useState<ReadingPanelKind | null>(null)

  if (opened !== null && opened.kind !== lastOpenedKind) {
    setLastOpenedKind(opened.kind)
  }

  const activePanel = opened?.kind ?? null
  const panelKey = activePanel ?? lastOpenedKind ?? 'closed'

  const handlePanelExited = useCallback(() => {
    setLastOpenedKind(null)
  }, [])

  const handleDismiss = useCallback(() => {
    setOpened(null)
    onRestoreFocus()
  }, [onRestoreFocus])

  const togglePanel = (kind: ReadingPanelKind, anchor: HTMLButtonElement) => {
    setOpened(current => (current?.anchor === anchor ? null : { kind, anchor }))
  }

  const hasUsage = usage !== null && hubHasUsage(usage)
  const statsVisible = stats !== null && stats.steps > 0
  const hasContext = hasAnyContextReading(context)
  const hasJobs = (commandWatch?.jobs ?? []).some(
    job =>
      isActiveJobStatus(job.status) &&
      (!sessionId || job.owner === undefined || job.owner === sessionId),
  )
  const hasSubagents =
    subagentWatch !== null && subagentItems.some(item => item.status === 'running')

  if (!hasUsage && !statsVisible && !hasContext && !running && !hasJobs && !hasSubagents) {
    return null
  }

  const speed = stats?.speed?.tokensPerSecond ?? null
  const cacheHit = usage === null ? null : hubCacheHitPercent(usage)

  return (
    <div className={styles.readings} data-composer-readings="true">
      {statsVisible && stats !== null && (
        <ReadingPill
          icon={<Gauge size={14} aria-hidden="true" />}
          label={speed === null ? '耗时统计' : `输出速度 ${formatHubSpeed(speed)}`}
          title="点开查看模型与工具耗时、输出速度"
          open={activePanel === 'stats'}
          onClick={event => {
            togglePanel('stats', event.currentTarget)
          }}
        >
          <span className={styles.secondaryReading}>
            {stats.turns} 轮 {stats.steps} 步 ·{' '}
          </span>
          {speed === null ? '耗时统计' : formatHubSpeed(speed)}
        </ReadingPill>
      )}
      {!statsVisible && running && (
        <ReadingPill
          icon={<LoaderCircle className="spin" size={14} aria-hidden="true" />}
          label="输出速度正在统计"
          title="完成第一个步骤后开始统计"
        >
          统计中…
        </ReadingPill>
      )}
      {hasUsage && usage !== null && (
        <ReadingPill
          icon={<Database size={14} aria-hidden="true" />}
          label={`Token 用量：共 ${formatHubExactTokens(hubTotalTokens(usage))} tok`}
          title="点开查看未缓存输入、缓存读取、缓存写入与输出"
          open={activePanel === 'usage'}
          onClick={event => {
            togglePanel('usage', event.currentTarget)
          }}
        >
          {formatHubTokens(hubTotalTokens(usage))} tok
          {cacheHit !== null && (
            <span className={styles.secondaryReading}> · 缓存命中 {cacheHit}%</span>
          )}
        </ReadingPill>
      )}
      <ReadingPill
        icon={<ContextRing percent={context.percent} />}
        label={formatContextPillLabel(context)}
        title={formatContextPillTitle(context)}
        open={activePanel === 'context'}
        onClick={event => {
          togglePanel('context', event.currentTarget)
        }}
      >
        {formatContextPillText(context)}
      </ReadingPill>
      <BackgroundJobsPill sessionId={sessionId} onRestoreFocus={onRestoreFocus} />
      {hasSubagents && (
        <SubagentJobsPill
          items={subagentItems}
          onRefreshNative={nativeSubagents.refresh}
          onOpenChange={setSubagentPanelOpen}
          onRestoreFocus={onRestoreFocus}
        />
      )}
      <PluginActions name="composer.readings" />
      <AnchoredPanel
        key={panelKey}
        open={activePanel !== null}
        anchor={opened?.anchor ?? null}
        side="top"
        align="end"
        motion="morph"
        onExited={handlePanelExited}
        className={styles.panel}
        label={panelAccessibleLabel(activePanel)}
        onDismiss={handleDismiss}
      >
        {renderPanelBody({
          panel: activePanel,
          statsVisible,
          stats,
          context,
          breakdown,
          usage,
        })}
      </AnchoredPanel>
    </div>
  )
}
