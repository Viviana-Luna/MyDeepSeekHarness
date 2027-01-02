/**
 * 右侧浮岛「子代理」独立页签与状态指示图标：运行在 renderer。
 * 统一展示当前原生或 ACP 会话的全部子代理（运行中与历史记录），点击条目直接在顶栏打开子代理观察标签页，
 * 并在右侧页签图标上呈现运行中状态脉冲提示；自身仅持有秒级计时器，卸载时清理。
 */
import { Bot, ChevronRight, Cpu, RefreshCw, Square } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { IslandPresentationProps, PluginIcon } from '../../plugins/registry.ts'
import { formatJobElapsed } from '../command-watch/ansi-render.ts'
import type { SubagentDisplayStatus, UnifiedSubagentSummary } from './subagent-extractor.ts'
import { useOptionalSessionSubagents, useOptionalSubagentWatch } from './subagent-watch-context.ts'
import styles from './SubagentsRightPanel.module.css'

function toDotStatus(status: SubagentDisplayStatus): 'running' | 'completed' | 'failed' | 'killed' {
  if (status === 'running') return 'running'
  if (status === 'completed') return 'completed'
  if (status === 'aborted' || status === 'timeout') return 'killed'
  return 'failed'
}

function statusText(status: SubagentDisplayStatus): string {
  if (status === 'running') return '运行中'
  if (status === 'completed') return '已完成'
  if (status === 'aborted') return '已中止'
  if (status === 'timeout') return '已超时'
  return '执行失败'
}

function resolveCountBadgeText(runningCount: number, totalCount: number): string {
  if (totalCount === 0) return '0'
  if (runningCount === 0) return `共 ${String(totalCount)} 项`
  if (runningCount === totalCount) return `${String(runningCount)} 运行中`
  return `${String(runningCount)} 运行中 · 共 ${String(totalCount)}`
}

function SubagentRightRow({
  item,
  now,
  canStop,
  confirming,
  onOpen,
  onRequestConfirm,
  onCancelConfirm,
  onConfirmStop,
}: {
  readonly item: UnifiedSubagentSummary
  readonly now: number
  readonly canStop: boolean
  readonly confirming: boolean
  readonly onOpen: () => void
  readonly onRequestConfirm: () => void
  readonly onCancelConfirm: () => void
  readonly onConfirmStop: () => void
}) {
  const active = item.status === 'running'
  const dotStatus = toDotStatus(item.status)
  const previewText = item.latestActivity || item.prompt

  return (
    <li className={styles.row} data-subagent-item={item.id} data-active={active ? 'true' : 'false'}>
      <div className={styles.rowMain}>
        <button
          type="button"
          className={styles.openButton}
          title={`点击在顶栏打开详情：${item.title}（${item.modelLabel}）`}
          onClick={onOpen}
        >
          <span className={styles.statusDot} data-status={dotStatus} aria-hidden="true" />
          <span className={styles.rowText}>
            <span className={styles.titleLine}>
              <span className={styles.rowLabel}>{item.title}</span>
              <span className={styles.elapsed}>
                {formatJobElapsed(item.startedAt, item.endedAt, now)}
              </span>
            </span>
            <span className={styles.metaRow}>
              <span className={styles.statusText} data-status={dotStatus}>
                {statusText(item.status)}
              </span>
              <span className={styles.metaSep} aria-hidden="true">
                ·
              </span>
              <span>{item.engineLabel}</span>
              {item.toolCallCount !== undefined && item.toolCallCount > 0 && (
                <>
                  <span className={styles.metaSep} aria-hidden="true">
                    ·
                  </span>
                  <span>{String(item.toolCallCount)} 工具</span>
                </>
              )}
            </span>
            <span className={styles.metaRow}>
              <span className={styles.modelTag} title={item.modelLabel}>
                <Cpu size={10} aria-hidden="true" />
                <span className={styles.modelTagText}>{item.modelLabel}</span>
              </span>
            </span>
            {previewText && <p className={styles.activity}>{previewText}</p>}
          </span>
          <ChevronRight className={styles.openHint} size={14} aria-hidden="true" />
        </button>
        {active && canStop && (
          <button
            type="button"
            className={styles.stopButton}
            aria-label={`停止子代理 ${item.title}`}
            aria-pressed={confirming}
            title={
              item.source === 'acp-tool'
                ? '中断当前 ACP 轮次以停止该子代理'
                : '中止该运行中的子代理'
            }
            onClick={onRequestConfirm}
          >
            <Square size={11} aria-hidden="true" />
          </button>
        )}
      </div>
      {confirming && active && canStop && (
        <div className={styles.confirmRow} role="alertdialog" aria-label="确认停止子代理">
          <span>
            {item.source === 'acp-tool'
              ? '确认中断当前 ACP 执行以停止该子代理？'
              : '确认立即中止该子代理？'}
          </span>
          <div className={styles.confirmButtons}>
            <button type="button" className={styles.confirmCancel} onClick={onCancelConfirm}>
              取消
            </button>
            <button type="button" className={styles.confirmDanger} onClick={onConfirmStop}>
              确认停止
            </button>
          </div>
        </div>
      )}
    </li>
  )
}

function SubagentListGroup({
  title,
  items,
  now,
  canCancelAcpTurn,
  confirmId,
  onOpenItem,
  onToggleConfirm,
  onCancelConfirm,
  onConfirmStop,
}: {
  readonly title?: string | undefined
  readonly items: readonly UnifiedSubagentSummary[]
  readonly now: number
  readonly canCancelAcpTurn: boolean
  readonly confirmId: string | null
  readonly onOpenItem: (item: UnifiedSubagentSummary) => void
  readonly onToggleConfirm: (id: string) => void
  readonly onCancelConfirm: () => void
  readonly onConfirmStop: (item: UnifiedSubagentSummary) => void
}) {
  if (items.length === 0) return null
  return (
    <section className={styles.group} aria-label={title ?? '子代理列表'}>
      {title && <h3 className={styles.groupTitle}>{title}</h3>}
      <ul className={styles.list}>
        {items.map(item => {
          const canStop =
            item.status === 'running' &&
            (item.source === 'orchestrated' ||
              item.source === 'native-child' ||
              (item.source === 'acp-tool' && canCancelAcpTurn))
          return (
            <SubagentRightRow
              key={item.id}
              item={item}
              now={now}
              canStop={canStop}
              confirming={confirmId === item.id}
              onOpen={() => onOpenItem(item)}
              onRequestConfirm={() => onToggleConfirm(item.id)}
              onCancelConfirm={onCancelConfirm}
              onConfirmStop={() => onConfirmStop(item)}
            />
          )
        })}
      </ul>
    </section>
  )
}

/** 右侧浮岛顶栏的「子代理」图标组件；存在运行中子代理时叠加脉冲状态指示点。 */
export const SubagentIslandIcon: PluginIcon = ({
  size = 18,
  strokeWidth = 1.8,
  'aria-hidden': ariaHidden = true,
}) => {
  const sessionSubagents = useOptionalSessionSubagents()
  const runningCount = sessionSubagents?.runningCount ?? 0
  return (
    <>
      <Bot size={size} strokeWidth={strokeWidth} aria-hidden={ariaHidden} />
      {runningCount > 0 && (
        <span
          className="right-island-tab-dot"
          data-subagent-running-count={runningCount}
          aria-hidden="true"
        />
      )}
    </>
  )
}

/** 渲染右侧浮岛「子代理」独立面板：聚合当前会话全部子代理并支持一键打开顶部观察标签页。 */
export function SubagentsRightPanel({ visibility }: IslandPresentationProps) {
  const subagentWatch = useOptionalSubagentWatch()
  const sessionSubagents = useOptionalSessionSubagents()
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const items = sessionSubagents?.items ?? []
  const runningItems = items.filter(item => item.status === 'running')
  const settledItems = items.filter(item => item.status !== 'running')
  const runningCount = runningItems.length
  const totalCount = items.length

  useEffect(() => {
    if (visibility !== 'foreground' || runningCount === 0) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [runningCount, visibility])

  const openDetail = (item: UnifiedSubagentSummary) => {
    if (!subagentWatch) return
    const fallbackProjectId = sessionSubagents?.projectId
    subagentWatch.openSubagentTab({
      summary: {
        ...item,
        ...(item.projectId || !fallbackProjectId ? {} : { projectId: fallbackProjectId }),
      },
    })
  }

  const handleConfirmStop = (item: UnifiedSubagentSummary) => {
    setConfirmId(null)
    void sessionSubagents?.stopSubagent(item)
  }

  const showGroupHeadings = runningItems.length > 0 && settledItems.length > 0

  return (
    <div className={styles.panel} data-subagents-right-panel="true">
      <header className={styles.header}>
        <span className={styles.heading}>
          <h2 className={styles.headingTitle}>子代理</h2>
          <span className={styles.countBadge} data-active={runningCount > 0 ? 'true' : 'false'}>
            {resolveCountBadgeText(runningCount, totalCount)}
          </span>
        </span>
        {sessionSubagents?.mode === 'native' && sessionSubagents.sessionId !== null && (
          <button
            type="button"
            className={styles.refreshButton}
            aria-label="刷新子代理列表"
            title="刷新子代理状态"
            disabled={sessionSubagents.refreshing}
            onClick={() => {
              void sessionSubagents.refresh()
            }}
          >
            <RefreshCw
              size={13}
              className={sessionSubagents.refreshing ? 'spin' : undefined}
              aria-hidden="true"
            />
          </button>
        )}
      </header>
      {totalCount === 0 ? (
        <div className={styles.empty} role="status">
          <span className={styles.emptyIcon} aria-hidden="true">
            <Bot size={16} />
          </span>
          <strong>当前会话还没有子代理</strong>
          <p>主代理派生原生、跨引擎或 ACP 子代理后会实时列在这里，点击可在顶部查看详情。</p>
        </div>
      ) : (
        <>
          <div className={styles.body}>
            <SubagentListGroup
              title={showGroupHeadings ? '运行中' : undefined}
              items={runningItems}
              now={now}
              canCancelAcpTurn={sessionSubagents?.canCancelAcpTurn === true}
              confirmId={confirmId}
              onOpenItem={openDetail}
              onToggleConfirm={id => setConfirmId(current => (current === id ? null : id))}
              onCancelConfirm={() => setConfirmId(null)}
              onConfirmStop={handleConfirmStop}
            />
            <SubagentListGroup
              title={showGroupHeadings ? '历史记录' : undefined}
              items={settledItems}
              now={now}
              canCancelAcpTurn={sessionSubagents?.canCancelAcpTurn === true}
              confirmId={confirmId}
              onOpenItem={openDetail}
              onToggleConfirm={id => setConfirmId(current => (current === id ? null : id))}
              onCancelConfirm={() => setConfirmId(null)}
              onConfirmStop={handleConfirmStop}
            />
          </div>
          <footer className={styles.footerHint}>
            点击任意子代理在顶栏打开观察标签页查看完整过程；关闭标签不影响运行。
          </footer>
        </>
      )}
    </div>
  )
}
