/**
 * 输入区底部的子代理集中入口胶囊与液态玻璃浮层：运行在 renderer。
 * 仅展示当前正在运行中的原生、跨引擎编排或 ACP 内部子代理，全部结束后自动收起不占底部空间；
 * 展开后展示运行模型、耗时与工具数，支持点击打开顶栏子代理观察标签与二次确认停止。
 */
import { Bot, ChevronRight, Cpu, LoaderCircle, Square } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { NativeSubagentSummary } from '../../../../shared/multi-agent.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AnchoredPanel } from '../../shared/ui/AnchoredPanel.tsx'
import type { AcpSessionSummary, AcpTimelineItem } from '../acp/acp-types.ts'
import { formatJobElapsed } from '../command-watch/ansi-render.ts'
import styles from '../command-watch/BackgroundJobsPill.module.css'
import { ReadingPill } from '../composer/ComposerReadingsPrimitives.tsx'
import { useOptionalOrchestration } from '../orchestration/OrchestrationProvider.tsx'
import {
  extractAcpSubagentTasks,
  nativeSummaryToUnified,
  orchestratedRunToUnified,
  type SubagentDisplayStatus,
  type UnifiedSubagentSummary,
} from './subagent-extractor.ts'
import { useOptionalSubagentWatch } from './SubagentWatchProvider.tsx'

const NATIVE_POLL_MS = 2_000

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

function resolvePanelSummary(activeCount: number, totalCount: number): string {
  if (activeCount === 0) return `共 ${String(totalCount)} 项`
  if (activeCount === totalCount) return `${String(activeCount)} 项运行中`
  return `${String(activeCount)} 运行中 · 共 ${String(totalCount)} 项`
}

/** 轮询并缓存指定原生父会话名下的全部原生子代理摘要（无运行态时仅按需拉取一次）。 */
export function useNativeSubagentSummaries(
  sessionId: string | null | undefined,
  sessionRunning: boolean,
  panelOpen = false,
): {
  readonly items: readonly NativeSubagentSummary[]
  readonly refresh: () => Promise<void>
} {
  const [items, setItems] = useState<readonly NativeSubagentSummary[]>([])

  const refresh = useCallback(async () => {
    const api = window.dshDesktop?.orchestration
    if (!sessionId || typeof api?.listNativeSubagents !== 'function') {
      setItems([])
      return
    }
    try {
      const next = await api.listNativeSubagents(sessionId)
      setItems(Array.isArray(next) ? next : [])
    } catch {
      // 静默忽略瞬时 IPC 抖动，避免干扰输入区读数条渲染。
    }
  }, [sessionId])

  useEffect(() => {
    if (!sessionId) {
      setItems([])
      return
    }
    void refresh()
  }, [refresh, sessionId])

  const hasRunning = items.some(item => item.status === 'running')
  useEffect(() => {
    if (!sessionId || (!sessionRunning && !hasRunning && !panelOpen)) return
    const timer = window.setInterval(() => {
      void refresh()
    }, NATIVE_POLL_MS)
    return () => {
      window.clearInterval(timer)
    }
  }, [hasRunning, panelOpen, refresh, sessionId, sessionRunning])

  return { items, refresh }
}

/** 聚合 ACP 会话名下的内部子代理与跨引擎编排子代理摘要，供底部读数条隐藏判断与胶囊共用。 */
export function useAcpSubagentSummaries(
  sessionId: string | null | undefined,
  summary: AcpSessionSummary | undefined,
  timeline: readonly AcpTimelineItem[] | undefined,
): readonly UnifiedSubagentSummary[] {
  const orchestration = useOptionalOrchestration()
  const acpTasks = useMemo(() => extractAcpSubagentTasks(timeline, summary), [summary, timeline])
  const orchestratedRuns = useMemo(() => {
    if (!sessionId || !orchestration) return []
    const direct = orchestration.runsForParent(sessionId)
    const bridged = orchestration.runsForParent(`acp-bridge:${sessionId}`)
    const merged = [...direct]
    for (const run of bridged) {
      if (!merged.some(item => item.runId === run.runId)) merged.push(run)
    }
    return merged.map(run => orchestratedRunToUnified(run, summary?.projectId))
  }, [orchestration, sessionId, summary?.projectId])

  return useMemo(() => {
    const combined = [...orchestratedRuns, ...acpTasks]
    const active = combined
      .filter(item => item.status === 'running')
      .toSorted((left, right) => right.startedAt - left.startedAt)
    const settled = combined
      .filter(item => item.status !== 'running')
      .toSorted((left, right) => right.startedAt - left.startedAt)
    return [...active, ...settled]
  }, [acpTasks, orchestratedRuns])
}

function SubagentPillRow({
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
  return (
    <li className={styles.row} data-active={active ? 'true' : 'false'} data-status={dotStatus}>
      <div className={styles.rowMain}>
        <button
          type="button"
          className={styles.openButton}
          title={`在子代理观察标签页查看：${item.title}（${item.modelLabel}）`}
          onClick={onOpen}
        >
          <span className={styles.statusDot} data-status={dotStatus} aria-hidden="true" />
          <span className={styles.rowText}>
            <span className={styles.rowLabel} title={item.title}>
              {item.title}
            </span>
            <span className={styles.rowSub}>
              <span className={styles.statusText} data-status={dotStatus}>
                {statusText(item.status)}
              </span>
              <span className={styles.metaSep} aria-hidden="true">
                ·
              </span>
              <Cpu size={10} aria-hidden="true" />
              <span title={item.modelLabel}>{item.modelLabel}</span>
              <span className={styles.metaSep} aria-hidden="true">
                ·
              </span>
              <span>{formatJobElapsed(item.startedAt, item.endedAt, now)}</span>
              {item.toolCallCount !== undefined && item.toolCallCount > 0 && (
                <>
                  <span className={styles.metaSep} aria-hidden="true">
                    ·
                  </span>
                  <span>{String(item.toolCallCount)} 工具</span>
                </>
              )}
            </span>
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

/** 底部子代理集中入口胶囊属性。 */
export interface SubagentJobsPillProps {
  readonly items: readonly UnifiedSubagentSummary[]
  readonly projectId?: string | null | undefined
  readonly canCancelTurn?: boolean | undefined
  readonly onCancelTurn?: (() => void) | undefined
  readonly onRefreshNative?: (() => Promise<void>) | undefined
  readonly onOpenChange?: ((open: boolean) => void) | undefined
  readonly onRestoreFocus?: (() => void) | undefined
}

/** 渲染输入区底部的「子代理」集中入口胶囊与液态玻璃浮层列表。 */
export function SubagentJobsPill({
  items,
  projectId,
  canCancelTurn = false,
  onCancelTurn,
  onRefreshNative,
  onOpenChange,
  onRestoreFocus,
}: SubagentJobsPillProps) {
  const subagentWatch = useOptionalSubagentWatch()
  const orchestration = useOptionalOrchestration()
  const store = useWorkspaceStore()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const activeItems = useMemo(() => items.filter(item => item.status === 'running'), [items])
  const activeCount = activeItems.length

  useEffect(() => {
    onOpenChange?.(anchor !== null)
  }, [anchor, onOpenChange])

  useEffect(() => {
    if (anchor === null || activeCount === 0) return
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [activeCount, anchor])

  const dismiss = useCallback(() => {
    setAnchor(null)
    setConfirmId(null)
    onRestoreFocus?.()
  }, [onRestoreFocus])

  if (subagentWatch === null || activeCount === 0) return null

  const fallbackProjectId =
    projectId && projectId !== 'unassigned' ? projectId : store.selectedProject()?.id
  const labelText = `子代理 · ${String(activeCount)} 运行中`
  const pillTitle =
    activeItems[0] !== undefined
      ? `正在运行：${activeItems[0].title}（${activeItems[0].modelLabel}）`
      : '查看当前会话正在运行的子代理及其模型与执行过程'
  const summaryText = resolvePanelSummary(activeCount, activeCount)

  const stopItem = async (item: UnifiedSubagentSummary) => {
    setConfirmId(null)
    if (item.source === 'orchestrated' && item.runId && orchestration) {
      await orchestration.cancelRun(item.runId)
      return
    }
    if (item.source === 'native-child' && item.parentSessionId && item.childSessionId) {
      await window.dshDesktop?.orchestration?.interruptNativeSubagent?.(
        item.parentSessionId,
        item.childSessionId,
      )
      await onRefreshNative?.()
      return
    }
    if (item.source === 'acp-tool' && canCancelTurn && onCancelTurn) {
      onCancelTurn()
      dismiss()
    }
  }

  return (
    <>
      <ReadingPill
        icon={
          <LoaderCircle className={`spin ${styles.runningIcon}`} size={13} aria-hidden="true" />
        }
        label={labelText}
        title={pillTitle}
        open={anchor !== null}
        onClick={event => {
          if (anchor === event.currentTarget) {
            setAnchor(null)
            setConfirmId(null)
            return
          }
          setNow(Date.now())
          setAnchor(event.currentTarget)
        }}
      >
        {labelText}
      </ReadingPill>
      <AnchoredPanel
        open={anchor !== null}
        anchor={anchor}
        side="top"
        align="end"
        motion="morph"
        className={styles.panel}
        label="子代理任务列表"
        onDismiss={dismiss}
      >
        <header className={styles.panelHead}>
          <span className={styles.panelTitle}>
            <Bot size={14} aria-hidden="true" />
            <strong>子代理</strong>
          </span>
          <span className={styles.panelBadge} data-active="true">
            {summaryText}
          </span>
        </header>
        <div className={styles.panelRule} aria-hidden="true" />
        <ul className={styles.list}>
          {activeItems.map(item => {
            const rowCanStop =
              item.status === 'running' &&
              (item.source === 'orchestrated' ||
                item.source === 'native-child' ||
                (item.source === 'acp-tool' && canCancelTurn && onCancelTurn !== undefined))
            return (
              <SubagentPillRow
                key={item.id}
                item={item}
                now={now}
                canStop={rowCanStop}
                confirming={confirmId === item.id}
                onOpen={() => {
                  subagentWatch.openSubagentTab({
                    summary: {
                      ...item,
                      ...(item.projectId || !fallbackProjectId
                        ? {}
                        : { projectId: fallbackProjectId }),
                    },
                  })
                  dismiss()
                }}
                onRequestConfirm={() =>
                  setConfirmId(current => (current === item.id ? null : item.id))
                }
                onCancelConfirm={() => setConfirmId(null)}
                onConfirmStop={() => {
                  void stopItem(item)
                }}
              />
            )
          })}
        </ul>
        <footer className={styles.panelFoot}>
          点击任意子代理在顶栏打开观察标签，查看模型与执行过程；关闭标签不会中止子代理。
        </footer>
      </AnchoredPanel>
    </>
  )
}

/** 构造原生会话下的统一子代理列表（原生子代理 + 跨引擎编排子代理）。 */
export function mergeNativeAndOrchestratedSubagents(
  nativeItems: readonly NativeSubagentSummary[],
  orchestratedRuns: ReturnType<
    NonNullable<ReturnType<typeof useOptionalOrchestration>>['runsForParent']
  >,
  projectId?: string,
): readonly UnifiedSubagentSummary[] {
  const nativeUnified = nativeItems.map(item => nativeSummaryToUnified(item, projectId))
  const seenChildIds = new Set(nativeItems.map(item => item.childSessionId))
  const orchUnified = orchestratedRuns
    .filter(run => !run.childSessionId || !seenChildIds.has(run.childSessionId))
    .map(run => orchestratedRunToUnified(run, projectId))
  const combined = [...nativeUnified, ...orchUnified]
  const active = combined
    .filter(item => item.status === 'running')
    .toSorted((left, right) => right.startedAt - left.startedAt)
  const settled = combined
    .filter(item => item.status !== 'running')
    .toSorted((left, right) => right.startedAt - left.startedAt)
  return [...active, ...settled]
}
