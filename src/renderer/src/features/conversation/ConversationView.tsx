import {
  ArrowDown,
  AlertCircle,
  BookOpen,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  Globe,
  ListChecks,
  Search,
  Sparkles,
  TerminalSquare,
  ThumbsDown,
  ThumbsUp,
  Wrench,
} from 'lucide-react'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type UIEventHandler,
} from 'react'
import { PluginToolResult, useHasPluginToolResult } from '../../plugins/react.tsx'
import { GlassBubbleLayer } from '../../shared/ui/GlassControlSurface.tsx'
import { CompactionCard } from './CompactionCard.tsx'
import { MessageMarkdown, type MessageMarkdownProps } from './MessageMarkdown.tsx'
import { writeClipboard } from './clipboard.ts'

import {
  normalizeSessionEvents,
  projectConversation,
} from '../../../../shared/session-projection.js'
import type {
  DesktopMessageFeedbackItem,
  DesktopMessageFeedbackList,
  DesktopMessageFeedbackMutationResult,
  DesktopMessageFeedbackRating,
} from '../../../../shared/message-feedback.js'
import type {
  ConversationAssistantContentBlock,
  ConversationContextItem,
  ConversationCommandItem,
  ConversationProjectionItem,
  ConversationRetryState,
  ConversationToolItem,
} from '../../../../shared/session-projection.js'
import type {
  DesktopQueueSnapshot,
  DesktopSessionQueueAction,
} from '../../../../shared/session-live.ts'
import { EMPTY_DESKTOP_QUEUE_SNAPSHOT } from '../../../../shared/session-live.ts'
import { QueueDock } from './QueueDock.tsx'
import { SessionImage } from './SessionImage.tsx'
import { PixelMatrix } from './PixelMatrix.tsx'
import { useRotatingLoadingQuip } from './loading-quips.ts'
import { AnimatedSummary } from './AnimatedSummary.tsx'
import { CrossfadeText } from './CrossfadeText.tsx'
import { extractThinkingPreview } from './tool-summary.ts'
import { ToolPatchPreview } from './ToolPatchPreview.tsx'
import {
  shouldHideExpandedToolSummary,
  ToolCardBody,
  ToolCardHeaderActions,
} from './tool-card/ToolCardBody.tsx'
import { useToolScrollLock } from './tool-card/useToolScrollLock.ts'
import toolCardStyles from './tool-card/ToolCard.module.css'
import { buildNativeToolViewModel } from './tool-card/tool-view-model.ts'
import { useConversationScroll, type ConversationScrollPosition } from './useConversationScroll.ts'
import { useDynamicVirtualList, type VirtualItemDescriptor } from './useDynamicVirtualList.ts'
import {
  conversationItemKey,
  useStableConversationProjection,
} from './useStableConversationProjection.ts'
import { ConversationNavigator } from './ConversationNavigator.tsx'
import styles from './ConversationView.module.css'
import { planFromTool, planSummary } from '../plan/plan-review.ts'
import planStyles from '../plan/PlanReview.module.css'

export interface ConversationViewProps {
  readonly pendingSend?: boolean
  readonly emptyState?: ReactNode
  readonly onOpenPlan?: (id: string, text: string) => void
  readonly history: unknown
  readonly turnOutline?: unknown
  readonly sessionId?: string | null
  readonly scrollPositions?: Map<string, ConversationScrollPosition>
  readonly queue?: DesktopQueueSnapshot
  readonly running?: boolean
  readonly loading?: boolean
  readonly loadingOlder?: boolean
  readonly hasMore?: boolean
  readonly error?: string
  readonly onLoadOlder?: () => Promise<boolean>
  readonly queueUpdatingIds?: readonly string[]
  readonly onUpdateQueue?: (itemId: string, action: DesktopSessionQueueAction) => Promise<boolean>
  readonly onListMessageFeedback?: (sessionId: string) => Promise<DesktopMessageFeedbackList>
  readonly onPutMessageFeedback?: (
    sessionId: string,
    messageId: string,
    rating: DesktopMessageFeedbackRating,
    ifVersion: string | null,
  ) => Promise<DesktopMessageFeedbackMutationResult>
  readonly onDeleteMessageFeedback?: (
    sessionId: string,
    messageId: string,
    ifVersion: string,
  ) => Promise<DesktopMessageFeedbackMutationResult>
  readonly projectCwd?: string | undefined
  readonly onOpenFile?: (relativePath: string, line?: number) => void | Promise<void>
  readonly onOpenFileInMain?: (relativePath: string, line?: number) => void | Promise<void>
  readonly viewportHeightOverride?: number | undefined
}

const OLDER_HISTORY_PRELOAD_THRESHOLD = 160

type MessageFeedbackStatus = 'cold' | 'loading' | 'ready' | 'unavailable'

interface MessageActionNotice {
  readonly messageKey: string
  readonly text: string
}

const TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

function formatTime(time: number): string {
  try {
    return TIME_FORMATTER.format(time)
  } catch {
    return '时间未知'
  }
}

function isoTime(time: number): string | undefined {
  try {
    return new Date(time).toISOString()
  } catch {
    return undefined
  }
}

interface CompletedTurnInfo {
  readonly firstSeq: number
  readonly answerSeq: number
  readonly label: string | null
}

type VisibleConversationRow =
  | {
      readonly kind: 'process-toggle'
      readonly key: string
      readonly turn: number
      readonly seq: number
      readonly label: string
      readonly expanded: boolean
    }
  | {
      readonly kind: 'item'
      readonly key: string
      readonly item: ConversationProjectionItem
      readonly completedTurn: CompletedTurnInfo | undefined
      readonly process: CompletedTurnInfo | undefined
      readonly expanded: boolean
    }

function estimateNativeRowHeight(row: VisibleConversationRow): number {
  if (row.kind === 'process-toggle') return 36
  const { item } = row
  if (item.type === 'user') {
    const imageHeight = (item.images?.length ?? 0) > 0 ? 140 : 0
    return 56 + Math.min(220, Math.ceil(item.text.length / 60) * 24) + imageHeight
  }
  if (item.type === 'assistant') {
    return 64 + Math.min(480, Math.ceil(item.text.length / 70) * 24)
  }
  return 38
}

function buildVisibleConversationRows(
  items: readonly ConversationProjectionItem[],
  completed: ReadonlyMap<number, CompletedTurnInfo>,
  expandedProcesses: ReadonlySet<number>,
): VisibleConversationRow[] {
  const rows: VisibleConversationRow[] = []
  for (const item of items) {
    const completedTurn = item.turn === null ? undefined : completed.get(item.turn)
    const process = completedTurn?.label ? completedTurn : undefined
    const expanded = item.turn !== null && expandedProcesses.has(item.turn)
    if (process?.firstSeq === item.seq && item.turn !== null && process.label !== null) {
      rows.push({
        kind: 'process-toggle',
        key: `process-${String(item.turn)}`,
        turn: item.turn,
        seq: item.seq,
        label: process.label,
        expanded,
      })
    }
    if (
      process !== undefined &&
      !expanded &&
      (item.type === 'tool' || item.type === 'assistant') &&
      item.seq !== process.answerSeq
    ) {
      continue
    }
    rows.push({
      kind: 'item',
      key: conversationItemKey(item),
      item,
      completedTurn,
      process,
      expanded,
    })
  }
  return rows
}

function itemKey(item: ConversationProjectionItem): string {
  return conversationItemKey(item)
}

function itemRevision(item: ConversationProjectionItem): number {
  return item.type === 'assistant' || item.type === 'tool' || item.type === 'command'
    ? item.latestSeq
    : item.seq
}

function ReplyActivity({ waiting, retry }: { waiting: boolean; retry?: ConversationRetryState }) {
  const quip = useRotatingLoadingQuip(retry === undefined)
  if (retry)
    return (
      <div
        className={styles.retryStatus}
        data-model-retry={retry.started ? 'requesting' : 'waiting'}
      >
        <span role="status" aria-live="polite">
          <PixelMatrix />
          正在重试请求（{retry.attempt}
          {retry.maxAttempts === undefined ? '' : ` / ${retry.maxAttempts}`}）
        </span>
        <span>
          {retry.started ? '已重新发送，正在等待响应。' : `将在 ${formatTime(retry.nextAt)} 重试。`}
          可使用停止按钮取消。
        </span>
        <details>
          <summary>查看上次失败原因</summary>
          <p>{retry.message}</p>
        </details>
      </div>
    )
  return (
    <span className={styles.replyActivity} role="status" aria-live="polite">
      <PixelMatrix />
      <span className="visually-hidden">{waiting ? '正在构思回复…' : '生成中'}</span>
      <CrossfadeText text={quip} className={styles.replyText} dataLoadingQuip />
    </span>
  )
}

const ThinkingDisclosure = memo(function ThinkingDisclosure({
  text,
  active,
  ...markdown
}: { active: boolean } & MessageMarkdownProps) {
  const [open, setOpen] = useState(false)
  const preview = extractThinkingPreview(text, active)

  return (
    <details
      className={styles.thinking}
      data-active={String(active)}
      data-thinking-disclosure="true"
      onToggle={event => {
        setOpen(event.currentTarget.open)
      }}
    >
      <summary title={preview}>
        <span className={styles.disclosureLeading} aria-hidden="true">
          {active ? <PixelMatrix variant="star" /> : <Sparkles size={14} />}
        </span>
        <span className={styles.thinkingLabel}>Think</span>
        <span className={styles.disclosureSeparator} aria-hidden="true" />
        <span className={styles.thinkingPreview} data-thinking-preview="">
          {preview}
        </span>
        <ChevronRight className={styles.trailingChevron} size={13} aria-hidden="true" />
        {active ? (
          <span className="visually-hidden" role="status" aria-live="polite">
            正在思考…
          </span>
        ) : (
          <span className="visually-hidden">思考完成</span>
        )}
      </summary>
      {open && (
        <div className={styles.thinkingBody}>
          <MessageMarkdown text={text} {...markdown} streaming={active} />
        </div>
      )}
    </details>
  )
})

const CONTEXT_TEXT_LIMIT = 20_000
const CONTEXT_ENTRY_LIMIT = 200

function ToolScrollScope({ children }: { readonly children: ReactNode }) {
  const { ref, active, hasOverflow, scopeProps } = useToolScrollLock<HTMLDivElement>()
  return (
    <div ref={ref} className={styles.toolScrollScope} {...scopeProps}>
      {children}
      {!active && hasOverflow && (
        <span className={styles.toolScrollHint} aria-hidden="true">
          点击后可滚动
        </span>
      )}
    </div>
  )
}

function boundedContextText(text: string): string {
  return text.length <= CONTEXT_TEXT_LIMIT
    ? text
    : `${text.slice(0, CONTEXT_TEXT_LIMIT)}\n内容过长，已显示前 ${String(CONTEXT_TEXT_LIMIT)} 个字符。`
}

function ContextBody({ item }: { item: ConversationContextItem }) {
  if (item.form === 'snapshot' && item.sections !== undefined) {
    return (
      <div className={styles.contextBody} data-tool-scroll-viewport="true">
        <p className={styles.contextCaption}>这份完整快照取代此前的运行时上下文。</p>
        <dl className={styles.contextSections}>
          {item.sections.map((section, index) => (
            <div key={`${section.name}-${String(index)}`}>
              <dt>{section.name}</dt>
              <dd>{boundedContextText(section.text)}</dd>
            </div>
          ))}
        </dl>
      </div>
    )
  }

  if (item.form === 'catalog' && item.entries !== undefined) {
    const shown = item.entries.slice(0, CONTEXT_ENTRY_LIMIT)
    return (
      <div className={styles.contextBody} data-tool-scroll-viewport="true">
        <ul className={styles.contextEntries}>
          {shown.map((entry, index) => (
            <li key={`${entry.name}-${String(index)}`}>
              <code>{entry.name}</code>
              <span>{entry.description}</span>
            </li>
          ))}
        </ul>
        {shown.length < item.entries.length && (
          <p className={styles.contextCaption}>
            另有 {String(item.entries.length - shown.length)} 项未展开显示。
          </p>
        )}
      </div>
    )
  }

  return (
    <div className={styles.contextBody} data-tool-scroll-viewport="true">
      {item.paths !== undefined && item.paths.length > 0 && (
        <p className={styles.contextCaption}>{item.paths.join('、')}</p>
      )}
      <pre>{boundedContextText(item.text)}</pre>
    </div>
  )
}

const ContextDisclosure = memo(function ContextDisclosure({
  item,
}: {
  item: ConversationContextItem
}) {
  const [open, setOpen] = useState(false)
  if (item.sourceLabel === 'compact') {
    const details = item.text.trim().length > 0 ? item.text : null
    return (
      <CompactionCard
        status="success"
        summary={item.summary ?? '已自动压缩历史上下文'}
        details={details}
      />
    )
  }
  const title = item.role === 'recall' ? '上下文回忆' : '上下文注入'
  return (
    <details
      className={`${styles.eventDisclosure} ${styles.contextDisclosure}`}
      data-context-disclosure="true"
      onToggle={event => {
        setOpen(event.currentTarget.open)
      }}
    >
      <summary
        title={item.sourceLabel ?? title}
        onClick={event => {
          // <details> 的 toggle 事件按规范异步派发，点击 summary 时先同步更新，避免首帧闪烁与测试竞态。
          const details = event.currentTarget.parentElement
          if (!event.defaultPrevented && details instanceof HTMLDetailsElement)
            setOpen(!details.open)
        }}
      >
        <span className={styles.disclosureLeading} aria-hidden="true">
          <BookOpen className={styles.disclosureIcon} size={14} />
          <ChevronRight className={styles.disclosureChevron} size={14} />
        </span>
        <span className={styles.disclosureTitle}>{title}</span>
        {item.sourceLabel !== null && (
          <>
            <span className={styles.disclosureSeparator} aria-hidden="true" />
            <span className={styles.disclosureSummary}>{item.sourceLabel}</span>
          </>
        )}
        {item.summary !== null && (
          <>
            <span className={styles.disclosureSeparator} aria-hidden="true" />
            <span className={styles.disclosureSummary}>{item.summary}</span>
          </>
        )}
      </summary>
      {open && (
        <ToolScrollScope>
          <ContextBody item={item} />
        </ToolScrollScope>
      )}
    </details>
  )
})

function ToolIcon({
  category,
  status,
}: {
  readonly category: ReturnType<typeof buildNativeToolViewModel>['category']
  readonly status: ConversationToolItem['status']
}) {
  if (status === 'running') {
    return <PixelMatrix variant={category === 'search' || category === 'web' ? 'scan' : 'wave'} />
  }
  if (status === 'error' || status === 'interrupted') return <AlertCircle size={14} />
  if (category === 'search') return <Search size={14} />
  if (category === 'web') return <Globe size={14} />
  if (category === 'read') return <FileText size={14} />
  if (category === 'edit') return <FileCode2 size={14} />
  if (category === 'terminal') return <TerminalSquare size={14} />
  return <Wrench size={14} />
}

const ToolDisclosure = memo(function ToolDisclosure({
  item,
  sessionId,
  projectCwd,
  onOpenPlan,
  onOpenFile,
}: {
  item: ConversationToolItem
  sessionId: string | null
  projectCwd?: string | undefined
  onOpenPlan?: ConversationViewProps['onOpenPlan']
  onOpenFile?: ConversationViewProps['onOpenFile']
}) {
  const [open, setOpen] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const hasPluginResult = useHasPluginToolResult(item.name)
  const model = useMemo(
    () => buildNativeToolViewModel(item, projectCwd, { includeDetails: open }),
    [item, open, projectCwd],
  )
  const plan = planFromTool(item)
  if (plan !== null && onOpenPlan !== undefined)
    return (
      <button
        className={planStyles.history}
        type="button"
        data-plan-history={item.callId ?? String(item.seq)}
        aria-label={`查看计划：${planSummary(plan).title}`}
        onClick={() => {
          onOpenPlan(item.callId ?? String(item.seq), plan)
        }}
      >
        <BookOpen size={16} aria-hidden="true" />
        <span>{planSummary(plan).title}</span>
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    )
  const hasLegacyDetails = item.argumentsText !== null || item.resultText !== null
  const scopeKey = `${sessionId ?? 'no-session'}:${item.callId ?? String(item.seq)}`
  const pluginResultNode =
    item.resultText !== null && (hasPluginResult || model.outputText !== null) ? (
      <PluginToolResult
        item={item}
        scopeKey={scopeKey}
        fallback={model.outputText ?? item.resultText}
      />
    ) : undefined
  const hideSummary =
    open && !model.preserveLegacyPatchPreview && shouldHideExpandedToolSummary(model)
  return (
    <details
      className={`${styles.eventDisclosure} ${styles.toolDisclosure}`}
      data-state={item.status}
      data-error={item.isError || undefined}
      data-tool-disclosure="true"
      onToggle={event => {
        setOpen(event.currentTarget.open)
      }}
    >
      <summary
        title={model.summary}
        onClick={event => {
          if (event.defaultPrevented) return
          // <details> 的 toggle 事件按规范异步派发，点击 summary 时先同步更新，避免展开首帧空白。
          const details = event.currentTarget.parentElement
          if (details instanceof HTMLDetailsElement) {
            setOpen(!details.open)
          }
        }}
      >
        <span className={styles.disclosureLeading} aria-hidden="true">
          <ToolIcon category={model.category} status={item.status} />
        </span>
        <span className={styles.disclosureTitle}>{model.label}</span>
        {hideSummary ? (
          <span className={toolCardStyles.headerSpacer} aria-hidden="true" />
        ) : (
          <>
            <span className={styles.disclosureSeparator} aria-hidden="true" />
            <span className={styles.disclosureSummary}>
              <AnimatedSummary text={model.summary} active={item.status === 'running'} />
            </span>
          </>
        )}
        {model.badges.length > 0 && (
          <span className={toolCardStyles.badges}>
            {model.badges.map((badge, index) => (
              <span
                key={`${badge.text}:${String(index)}`}
                className={toolCardStyles.badge}
                data-tone={badge.tone}
              >
                {badge.text}
              </span>
            ))}
          </span>
        )}
        {open && !model.preserveLegacyPatchPreview && (
          <ToolCardHeaderActions
            model={model}
            showRaw={showRaw}
            onToggleRaw={() => setShowRaw(value => !value)}
            hasPluginResult={pluginResultNode !== undefined}
          />
        )}
        <ChevronRight className={styles.trailingChevron} size={13} aria-hidden="true" />
        {item.status === 'running' && (
          <span className="visually-hidden" role="status" aria-live="polite">
            工具正在运行
          </span>
        )}
      </summary>
      {open &&
        (model.preserveLegacyPatchPreview ? (
          <ToolScrollScope>
            <ToolPatchPreview toolName={item.name} argumentsText={item.argumentsText} />
            {hasLegacyDetails ? (
              <dl className={styles.toolBody} data-tool-scroll-viewport="true">
                {item.argumentsText !== null && (
                  <div>
                    <dt>输入</dt>
                    <dd>{item.argumentsText}</dd>
                  </div>
                )}
                {item.resultText !== null && (
                  <div>
                    <dt>输出</dt>
                    <dd
                      className={styles.toolResult}
                      data-tool-result="true"
                      data-error={item.isError || undefined}
                    >
                      <PluginToolResult
                        item={item}
                        scopeKey={scopeKey}
                        fallback={item.resultText}
                      />
                    </dd>
                  </div>
                )}
              </dl>
            ) : (
              <p className={styles.toolEmpty}>这个调用没有可展开的输入或输出。</p>
            )}
          </ToolScrollScope>
        ) : (
          <ToolCardBody
            model={model}
            onOpenFile={onOpenFile}
            pluginResult={pluginResultNode}
            showRaw={showRaw}
            onToggleRaw={() => setShowRaw(value => !value)}
            headerActionsInSummary
          />
        ))}
    </details>
  )
})

function isPlanModeToggleItem(item: ConversationProjectionItem): boolean {
  return item.type === 'command' && item.name === 'plan' && item.status !== 'error'
}

/** 过滤空会话首条消息之前仅由 Plan 模式开关产生的提示事件，避免空白新会话丢失预设与 ACP 入口。 */
function trimLeadingPlanModeToggles(
  items: readonly ConversationProjectionItem[],
): readonly ConversationProjectionItem[] {
  const firstSubstantiveIndex = items.findIndex(item => !isPlanModeToggleItem(item))
  if (firstSubstantiveIndex < 0) return []
  return firstSubstantiveIndex === 0 ? items : items.slice(firstSubstantiveIndex)
}

function resolvePlanModeEventLabel(
  status: ConversationCommandItem['status'],
  summary: string,
): {
  readonly label: string
  readonly planState: 'on' | 'off' | undefined
} {
  // 后端开启 Plan 模式的文案常为 "Plan mode on. Use /plan off to leave."，须先匹配开启态再判退出态。
  const isOn = /\bplan\s+mode\s+on\b|已?进入.*(?:plan|计划)/iu.test(summary)
  const isOff = !isOn && /\bplan\s+mode\s+off\b|已?退出.*(?:plan|计划)|\boff\b/iu.test(summary)
  const planState = isOn ? 'on' : isOff ? 'off' : undefined
  if (status === 'running') return { label: '正在切换 Plan 模式…', planState }
  if (isOn) return { label: '已进入 Plan 模式', planState }
  if (isOff) return { label: '已退出 Plan 模式', planState }
  return { label: summary.split(/\r?\n/u)[0] ?? 'Plan 模式已更新', planState }
}

const CommandDisclosure = memo(function CommandDisclosure({
  item,
}: {
  item: ConversationCommandItem
}) {
  const [open, setOpen] = useState(false)
  const summary =
    item.summary ??
    (item.status === 'running'
      ? item.name === 'compact'
        ? '正在压缩…'
        : '执行中…'
      : item.status === 'error'
        ? '执行失败'
        : '已完成')
  if (item.name === 'compact') {
    return (
      <CompactionCard
        commandId={item.commandId}
        status={item.status}
        summary={summary}
        details={item.details}
      />
    )
  }
  if (item.name === 'plan' && item.status !== 'error') {
    const { label, planState } = resolvePlanModeEventLabel(item.status, summary)
    return (
      <div
        className={styles.planModeEvent}
        data-command-id={item.commandId}
        data-command-name={item.name}
        data-state={item.status}
        data-plan-state={planState}
      >
        <span className={styles.planModeEventRule} aria-hidden="true" />
        <span className={styles.planModeEventPill}>
          <ListChecks size={13} aria-hidden="true" />
          <span>{label}</span>
        </span>
        <span className={styles.planModeEventRule} aria-hidden="true" />
      </div>
    )
  }
  return (
    <div
      className={styles.commandDisclosure}
      data-command-id={item.commandId}
      data-command-name={item.name}
      data-state={item.status}
      data-error={item.status === 'error' || undefined}
    >
      <button
        type="button"
        className={styles.commandRow}
        aria-expanded={item.details === null ? undefined : open}
        aria-disabled={item.details === null}
        title={summary}
        onClick={() => {
          if (item.details !== null) setOpen(value => !value)
        }}
      >
        <span className={styles.disclosureLeading} aria-hidden="true">
          {item.status === 'error' ? <AlertCircle size={14} /> : <TerminalSquare size={14} />}
        </span>
        <span className={styles.disclosureTitle}>{item.name ?? '命令'}</span>
        <span className={styles.disclosureSeparator} aria-hidden="true" />
        <span className={styles.disclosureSummary}>{summary.split(/\r?\n/u)[0]}</span>
        {item.details !== null && (
          <ChevronRight
            size={14}
            className={open ? styles.commandChevronOpen : undefined}
            aria-hidden="true"
          />
        )}
      </button>
      {open && item.details !== null && (
        <ToolScrollScope>
          <pre className={styles.commandBody} data-tool-scroll-viewport="true">
            {item.details}
          </pre>
        </ToolScrollScope>
      )}
    </div>
  )
})

function assistantBlocks(
  item: Extract<ConversationProjectionItem, { readonly type: 'assistant' }>,
): readonly ConversationAssistantContentBlock[] {
  return (
    item.blocks ??
    (item.text.length === 0
      ? []
      : [{ type: 'text', index: 0, text: item.text, complete: item.status !== 'streaming' }])
  )
}

/** 正常结束后确定最终回答；中间回复没有消息操作，有过程内容时才提供折叠入口。 */
function completedTurns(
  normalizedEvents: ReturnType<typeof normalizeSessionEvents>,
  items: readonly ConversationProjectionItem[],
) {
  const completed = new Set<number>()
  for (const event of normalizedEvents) {
    const data = event.data as { turn?: number; reason?: { kind?: string } } | null
    if (
      event.type === 'turn/end' &&
      typeof data?.turn === 'number' &&
      data.reason?.kind === 'completed'
    ) {
      completed.add(data.turn)
    }
  }
  const turns = new Map<
    number,
    (ConversationToolItem | Extract<ConversationProjectionItem, { type: 'assistant' }>)[]
  >()
  for (const item of items) {
    if (
      item.turn === null ||
      !completed.has(item.turn) ||
      (item.type !== 'tool' && item.type !== 'assistant')
    )
      continue
    const members = turns.get(item.turn) ?? []
    members.push(item)
    turns.set(item.turn, members)
  }
  const result = new Map<number, { firstSeq: number; answerSeq: number; label: string | null }>()
  for (const [turn, members] of turns) {
    const last = members.at(-1)
    const answer =
      last?.type === 'assistant' && last.status === 'settled' && last.text.trim() !== ''
        ? last
        : null
    if (answer === null) continue
    const tools = members.filter(item => item.type === 'tool').length
    const messages = members.filter(item => item.type === 'assistant' && item !== answer).length
    const label =
      [
        tools > 0 ? `${String(tools)} 次工具调用` : '',
        messages > 0 ? `${String(messages)} 条消息` : '',
      ]
        .filter(Boolean)
        .join(' · ') ||
      (answer.blocks?.some(block => block.type === 'reasoning') ? '思考过程' : null)
    result.set(turn, { firstSeq: members[0]!.seq, answerSeq: answer.seq, label })
  }
  return result
}

function MessageActions({
  messageKey,
  text,
  time,
  copied,
  notice,
  feedback,
  feedbackStatus,
  feedbackItem,
  feedbackUpdating,
  onCopy,
  onEnsureFeedback,
  onToggleFeedback,
}: {
  messageKey: string
  text: string
  time: number
  copied: boolean
  notice: string | null
  feedback?: { readonly messageId: string }
  feedbackStatus: MessageFeedbackStatus
  feedbackItem: DesktopMessageFeedbackItem | undefined
  feedbackUpdating: boolean
  onCopy(messageKey: string, text: string): Promise<void>
  onEnsureFeedback(): Promise<boolean>
  onToggleFeedback(
    messageKey: string,
    messageId: string,
    rating: DesktopMessageFeedbackRating,
  ): void
}) {
  const feedbackReady = feedback !== undefined && feedbackStatus === 'ready'
  const likeLabel = feedbackItem?.rating === 'positive' ? '取消标记' : '好的回答'
  const dislikeLabel = feedbackItem?.rating === 'negative' ? '取消标记' : '有问题的回答'
  const ensureFeedback =
    feedback === undefined
      ? undefined
      : () => {
          void onEnsureFeedback()
        }
  return (
    <div
      className={styles.messageActions}
      aria-label="消息操作"
      {...(ensureFeedback === undefined
        ? {}
        : { onMouseEnter: ensureFeedback, onFocusCapture: ensureFeedback })}
    >
      <button
        className={styles.messageAction}
        type="button"
        aria-label={copied ? '已复制' : '复制'}
        title={copied ? '已复制' : '复制'}
        onClick={() => {
          void onCopy(messageKey, text)
        }}
      >
        {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
      </button>
      {feedbackReady && feedback !== undefined && (
        <>
          <button
            className={styles.messageAction}
            type="button"
            aria-label={likeLabel}
            title={likeLabel}
            aria-pressed={feedbackItem?.rating === 'positive'}
            disabled={feedbackUpdating}
            onClick={() => {
              onToggleFeedback(messageKey, feedback.messageId, 'positive')
            }}
          >
            <ThumbsUp size={16} aria-hidden="true" />
          </button>
          <button
            className={styles.messageAction}
            type="button"
            aria-label={dislikeLabel}
            title={dislikeLabel}
            aria-pressed={feedbackItem?.rating === 'negative'}
            disabled={feedbackUpdating}
            onClick={() => {
              onToggleFeedback(messageKey, feedback.messageId, 'negative')
            }}
          >
            <ThumbsDown size={16} aria-hidden="true" />
          </button>
        </>
      )}
      {notice !== null && (
        <span className={styles.messageActionNotice} role="status">
          {notice}
        </span>
      )}
      <time className={styles.messageTime} dateTime={isoTime(time)}>
        {formatTime(time)}
      </time>
    </div>
  )
}

export function ConversationView({
  emptyState,
  pendingSend = false,
  onOpenPlan,
  history,
  turnOutline,
  sessionId = null,
  scrollPositions,
  queue = EMPTY_DESKTOP_QUEUE_SNAPSHOT,
  running = false,
  loading = false,
  loadingOlder = false,
  hasMore = false,
  error,
  onLoadOlder,
  queueUpdatingIds = [],
  onUpdateQueue = async () => false,
  onListMessageFeedback,
  onPutMessageFeedback,
  onDeleteMessageFeedback,
  projectCwd,
  onOpenFile,
  onOpenFileInMain,
  viewportHeightOverride,
}: ConversationViewProps) {
  const normalizedHistory = useMemo(() => normalizeSessionEvents(history), [history])
  const projectedItems = useMemo(
    () => trimLeadingPlanModeToggles(projectConversation(normalizedHistory, { running })),
    [normalizedHistory, running],
  )
  const items = useStableConversationProjection(projectedItems)
  const completed = useMemo(
    () => completedTurns(normalizedHistory, items),
    [normalizedHistory, items],
  )
  const [expandedProcesses, setExpandedProcesses] = useState<ReadonlySet<number>>(() => new Set())
  const listRef = useRef<HTMLOListElement>(null)
  const visibleRows = useMemo(
    () => buildVisibleConversationRows(items, completed, expandedProcesses),
    [completed, expandedProcesses, items],
  )
  const isCompactProcessRow = (row: VisibleConversationRow | undefined): boolean => {
    if (row === undefined) return false
    if (row.kind === 'process-toggle') return true
    const { item } = row
    if (
      item.type !== 'user' &&
      item.type !== 'assistant' &&
      item.type !== 'error' &&
      item.type !== 'warning'
    ) {
      return true
    }
    if (item.type !== 'assistant' || item.status === 'waiting' || item.status === 'interrupted') {
      return false
    }
    const allBlocks = assistantBlocks(item)
    const blocks =
      row.process !== undefined && !row.expanded
        ? allBlocks.filter(block => block.type !== 'reasoning')
        : allBlocks
    return (
      !blocks.some(block => block.type === 'text' && block.text.length > 0) &&
      blocks.some(block => block.type === 'reasoning' && block.text.length > 0)
    )
  }
  const virtualDescriptors = useMemo<readonly VirtualItemDescriptor[]>(
    () =>
      visibleRows.map((row, index) => {
        const nextRow = visibleRows[index + 1]
        const currentIsEvent = isCompactProcessRow(row)
        const nextIsEvent = isCompactProcessRow(nextRow)
        return {
          key: row.key,
          estimatedHeight: estimateNativeRowHeight(row),
          gapAfter: currentIsEvent && nextIsEvent ? 5 : 16,
        }
      }),
    [visibleRows],
  )
  const visibleQueue = queue.items.filter(item => item.placement !== 'context')
  const headVersion = normalizedHistory[0]?.seq ?? null
  const latestRevision = items.reduce((latest, item) => Math.max(latest, itemRevision(item)), -1)
  const lastItem = items.at(-1)
  const latestUserSeq = items.findLast(item => item.type === 'user')?.seq ?? null
  const pendingBridge = useRef<{
    sessionId: string | null
    armed: boolean
    waiting: boolean
    userSeq: number | null
  }>({ sessionId, armed: false, waiting: false, userSeq: latestUserSeq })
  if (pendingBridge.current.sessionId !== sessionId)
    pendingBridge.current = { sessionId, armed: false, waiting: false, userSeq: latestUserSeq }
  if (pendingSend && !pendingBridge.current.armed) {
    pendingBridge.current.armed = true
    pendingBridge.current.waiting = true
    pendingBridge.current.userSeq = latestUserSeq
  }
  if (pendingBridge.current.waiting && pendingBridge.current.userSeq !== latestUserSeq)
    pendingBridge.current.waiting = false
  if (!pendingSend) {
    pendingBridge.current.armed = false
    if (!running) pendingBridge.current.waiting = false
  }
  const showPending =
    pendingBridge.current.waiting &&
    !items.some(
      item =>
        (item.type === 'assistant' && (item.status === 'waiting' || item.status === 'streaming')) ||
        ((item.type === 'tool' || item.type === 'command') && item.status === 'running'),
    )
  const tailVersion = `${String(latestRevision)}:${lastItem === undefined ? 'none' : itemKey(lastItem)}:${
    lastItem?.type === 'assistant' || lastItem?.type === 'tool' ? lastItem.status : 'settled'
  }:${String(showPending)}:${visibleQueue.map(item => `${item.id}:${item.placement}:${item.preview}`).join('|')}`
  const scroll = useConversationScroll({
    sessionKey: sessionId,
    headVersion,
    tailVersion,
    ...(scrollPositions === undefined ? {} : { positions: scrollPositions }),
  })
  const virtual = useDynamicVirtualList({
    containerRef: scroll.scrollRef,
    listRef,
    items: virtualDescriptors,
    sessionKey: sessionId,
    pinTail: scroll.isAtBottom,
    viewportHeightOverride,
    onPinBottom: scroll.pinToBottomIfFollowing,
    onAdjustScroll: scroll.adjustScroll,
    onRevealScroll: scroll.scrollToOffset,
  })
  const revealTurn = useCallback(
    (turn: number) => {
      const index = visibleRows.findIndex(row =>
        row.kind === 'process-toggle' ? row.turn === turn : row.item.turn === turn,
      )
      if (index < 0) return false
      virtual.revealIndex(index)
      return true
    },
    [virtual, visibleRows],
  )
  const loadingOlderRef = useRef(false)
  const paginationGenerationRef = useRef(0)
  const copiedTimeoutRef = useRef<number | null>(null)
  const messageNoticeTimeoutRef = useRef<number | null>(null)
  const copyEpochRef = useRef(0)
  const copyPendingRef = useRef<Set<string>>(new Set())
  const feedbackLoadRef = useRef<Promise<boolean> | null>(null)
  const feedbackLoadedRef = useRef(false)
  const feedbackUnavailableRef = useRef(false)
  const feedbackSessionRef = useRef<string | null>(sessionId)
  const feedbackGenerationRef = useRef(0)
  const feedbackOperationTailRef = useRef<Promise<void>>(Promise.resolve())
  const feedbackItemsRef = useRef<ReadonlyMap<string, DesktopMessageFeedbackItem>>(new Map())
  const [copiedMessageKey, setCopiedMessageKey] = useState<string | null>(null)
  const [messageActionNotice, setMessageActionNotice] = useState<MessageActionNotice | null>(null)
  const [feedbackStatus, setFeedbackStatus] = useState<MessageFeedbackStatus>('cold')
  const [feedbackItems, setFeedbackItems] = useState<
    ReadonlyMap<string, DesktopMessageFeedbackItem>
  >(() => new Map())
  const [feedbackUpdating, setFeedbackUpdating] = useState(false)
  const feedbackConfigured =
    onListMessageFeedback !== undefined &&
    onPutMessageFeedback !== undefined &&
    onDeleteMessageFeedback !== undefined
  const feedbackBelongsToCurrentSession = feedbackSessionRef.current === sessionId

  const replaceFeedbackItems = useCallback(
    (feedbackList: readonly DesktopMessageFeedbackItem[]) => {
      const next = new Map(feedbackList.map(item => [item.messageId, item]))
      feedbackItemsRef.current = next
      setFeedbackItems(next)
    },
    [],
  )

  const replaceFeedbackItem = useCallback(
    (messageId: string, item: DesktopMessageFeedbackItem | null): boolean => {
      if (item !== null && item.messageId !== messageId) return false
      const next = new Map(feedbackItemsRef.current)
      if (item === null) next.delete(messageId)
      else next.set(messageId, item)
      feedbackItemsRef.current = next
      setFeedbackItems(next)
      return true
    },
    [],
  )

  const showMessageActionNotice = useCallback((messageKey: string, text: string) => {
    if (messageNoticeTimeoutRef.current !== null)
      window.clearTimeout(messageNoticeTimeoutRef.current)
    setMessageActionNotice({ messageKey, text })
    messageNoticeTimeoutRef.current = window.setTimeout(() => {
      setMessageActionNotice(current => (current?.messageKey === messageKey ? null : current))
      messageNoticeTimeoutRef.current = null
    }, 2_400)
  }, [])

  const copyMessage = useCallback(async (messageKey: string, text: string): Promise<void> => {
    if (copyPendingRef.current.has(messageKey)) return
    const epoch = copyEpochRef.current
    copyPendingRef.current.add(messageKey)
    let copied = false
    try {
      copied = await writeClipboard(text)
    } catch {
      copied = false
    } finally {
      copyPendingRef.current.delete(messageKey)
    }
    if (!copied || epoch !== copyEpochRef.current) return
    if (copiedTimeoutRef.current !== null) window.clearTimeout(copiedTimeoutRef.current)
    setCopiedMessageKey(messageKey)
    copiedTimeoutRef.current = window.setTimeout(() => {
      setCopiedMessageKey(current => (current === messageKey ? null : current))
      copiedTimeoutRef.current = null
    }, 1_000)
  }, [])

  const ensureFeedback = useCallback(async (): Promise<boolean> => {
    if (sessionId === null || !feedbackConfigured || onListMessageFeedback === undefined)
      return false
    if (feedbackSessionRef.current !== sessionId) {
      feedbackSessionRef.current = sessionId
      feedbackGenerationRef.current += 1
      feedbackLoadRef.current = null
      feedbackLoadedRef.current = false
      feedbackUnavailableRef.current = false
      feedbackOperationTailRef.current = Promise.resolve()
      replaceFeedbackItems([])
      setFeedbackStatus('cold')
      setFeedbackUpdating(false)
    }
    if (feedbackLoadedRef.current) return true
    if (feedbackUnavailableRef.current) return false
    if (feedbackLoadRef.current !== null) return feedbackLoadRef.current

    const generation = feedbackGenerationRef.current
    setFeedbackStatus('loading')
    const request = onListMessageFeedback(sessionId)
      .then(result => {
        if (
          generation !== feedbackGenerationRef.current ||
          feedbackSessionRef.current !== sessionId
        )
          return false
        replaceFeedbackItems(result.items)
        feedbackLoadedRef.current = true
        setFeedbackStatus('ready')
        return true
      })
      .catch(() => {
        if (
          generation !== feedbackGenerationRef.current ||
          feedbackSessionRef.current !== sessionId
        )
          return false
        feedbackUnavailableRef.current = true
        setFeedbackStatus('unavailable')
        return false
      })
      .finally(() => {
        if (
          generation === feedbackGenerationRef.current &&
          feedbackSessionRef.current === sessionId
        ) {
          feedbackLoadRef.current = null
        }
      })
    feedbackLoadRef.current = request
    return request
  }, [feedbackConfigured, onListMessageFeedback, replaceFeedbackItems, sessionId])

  const toggleFeedback = useCallback(
    (messageKey: string, messageId: string, rating: DesktopMessageFeedbackRating) => {
      const requestedSessionId = sessionId
      if (
        requestedSessionId === null ||
        !feedbackConfigured ||
        onPutMessageFeedback === undefined ||
        onDeleteMessageFeedback === undefined
      )
        return
      const generation = feedbackGenerationRef.current
      const operation = async (): Promise<void> => {
        const available = await ensureFeedback()
        if (
          !available ||
          generation !== feedbackGenerationRef.current ||
          feedbackSessionRef.current !== requestedSessionId
        )
          return
        setFeedbackUpdating(true)
        try {
          const observed = feedbackItemsRef.current.get(messageId)
          const result =
            observed?.rating === rating
              ? await onDeleteMessageFeedback(requestedSessionId, messageId, observed.version)
              : await onPutMessageFeedback(
                  requestedSessionId,
                  messageId,
                  rating,
                  observed?.version ?? null,
                )
          if (
            generation !== feedbackGenerationRef.current ||
            feedbackSessionRef.current !== requestedSessionId
          )
            return
          if (result.kind === 'committed') {
            if (!replaceFeedbackItem(messageId, result.item)) {
              showMessageActionNotice(messageKey, '反馈未保存，请重试')
              return
            }
            showMessageActionNotice(
              messageKey,
              result.item === null
                ? '已取消反馈'
                : result.item.rating === 'positive'
                  ? '已标记为好的回答'
                  : '已标记为有问题的回答',
            )
            return
          }
          if (!replaceFeedbackItem(messageId, result.current)) {
            showMessageActionNotice(messageKey, '反馈状态已更新，请重试')
            return
          }
          showMessageActionNotice(messageKey, '反馈状态已更新，请再次选择')
        } catch {
          if (
            generation === feedbackGenerationRef.current &&
            feedbackSessionRef.current === requestedSessionId
          ) {
            showMessageActionNotice(messageKey, '反馈未保存，请重试')
          }
        } finally {
          if (
            generation === feedbackGenerationRef.current &&
            feedbackSessionRef.current === requestedSessionId
          ) {
            setFeedbackUpdating(false)
          }
        }
      }
      const scheduled = feedbackOperationTailRef.current.then(operation, operation)
      feedbackOperationTailRef.current = scheduled.then(
        () => undefined,
        () => undefined,
      )
    },
    [
      ensureFeedback,
      feedbackConfigured,
      onDeleteMessageFeedback,
      onPutMessageFeedback,
      replaceFeedbackItem,
      sessionId,
      showMessageActionNotice,
    ],
  )

  useEffect(() => {
    feedbackGenerationRef.current += 1
    feedbackSessionRef.current = sessionId
    feedbackLoadRef.current = null
    feedbackLoadedRef.current = false
    feedbackUnavailableRef.current = false
    feedbackOperationTailRef.current = Promise.resolve()
    replaceFeedbackItems([])
    copyEpochRef.current += 1
    copyPendingRef.current.clear()
    if (copiedTimeoutRef.current !== null) window.clearTimeout(copiedTimeoutRef.current)
    if (messageNoticeTimeoutRef.current !== null)
      window.clearTimeout(messageNoticeTimeoutRef.current)
    copiedTimeoutRef.current = null
    messageNoticeTimeoutRef.current = null
    setCopiedMessageKey(null)
    setMessageActionNotice(null)
    setExpandedProcesses(new Set())
    setFeedbackStatus('cold')
    setFeedbackUpdating(false)
  }, [replaceFeedbackItems, sessionId])

  useEffect(
    () => () => {
      copyEpochRef.current += 1
      copyPendingRef.current.clear()
      if (copiedTimeoutRef.current !== null) window.clearTimeout(copiedTimeoutRef.current)
      if (messageNoticeTimeoutRef.current !== null)
        window.clearTimeout(messageNoticeTimeoutRef.current)
    },
    [],
  )

  useLayoutEffect(() => {
    paginationGenerationRef.current += 1
    loadingOlderRef.current = false
    scroll.cancelPrependAnchor()
  }, [loading, scroll.cancelPrependAnchor, sessionId])

  const loadOlder = useCallback(async () => {
    if (onLoadOlder === undefined || loading || loadingOlder || !hasMore || loadingOlderRef.current)
      return false
    const generation = paginationGenerationRef.current
    loadingOlderRef.current = true
    const scrollport = scroll.scrollRef.current
    const scrollRect = scrollport?.getBoundingClientRect()
    const anchor =
      scrollport === null || scrollport === undefined || scrollRect === undefined
        ? null
        : ([...scrollport.querySelectorAll<HTMLElement>('[data-conversation-seq]')].find(
            element => element.getBoundingClientRect().bottom >= scrollRect.top + 1,
          ) ?? null)
    scroll.capturePrependAnchor(anchor)
    try {
      const loaded = await onLoadOlder()
      if (generation !== paginationGenerationRef.current) return false
      if (!loaded) scroll.cancelPrependAnchor()
      return loaded
    } finally {
      if (generation === paginationGenerationRef.current) loadingOlderRef.current = false
    }
  }, [
    hasMore,
    loading,
    loadingOlder,
    onLoadOlder,
    scroll.cancelPrependAnchor,
    scroll.capturePrependAnchor,
    scroll.scrollRef,
  ])

  const onScroll = useCallback<UIEventHandler<HTMLElement>>(
    event => {
      scroll.onScroll(event)
      if (error === undefined && event.currentTarget.scrollTop <= OLDER_HISTORY_PRELOAD_THRESHOLD) {
        void loadOlder()
      }
    },
    [error, loadOlder, scroll.onScroll],
  )

  useEffect(() => {
    const scrollport = scroll.scrollRef.current
    if (
      scrollport === null ||
      scrollport.clientHeight <= 0 ||
      scrollport.scrollHeight > scrollport.clientHeight + OLDER_HISTORY_PRELOAD_THRESHOLD ||
      error !== undefined
    )
      return
    void loadOlder()
  }, [error, headVersion, loadOlder, scroll.scrollRef])

  if (loading && items.length === 0 && !showPending) {
    return (
      <div className={`workspace-view ${styles.state}`} role="status" aria-busy="true">
        <PixelMatrix /> 正在读取对话…
      </div>
    )
  }

  if (error !== undefined && items.length === 0 && visibleQueue.length === 0) {
    return (
      <div className={`workspace-view ${styles.state} ${styles.error}`} role="alert">
        无法读取对话：{error}
      </div>
    )
  }

  if (items.length === 0 && visibleQueue.length === 0 && !showPending) {
    if (emptyState !== undefined) return emptyState
    return (
      <div className={`workspace-view ${styles.state}`} role="status">
        <strong>这个对话还没有消息</strong>
        <span>发送第一条消息后，内容会显示在这里。</span>
      </div>
    )
  }

  return (
    <div className={styles.content}>
      {scroll.showLatestButton && (
        <button className={styles.latestButton} type="button" onClick={scroll.scrollToBottom}>
          <ArrowDown size={14} aria-hidden="true" />
          {scroll.hasUnread ? '有新内容，回到最新' : '回到最新'}
        </button>
      )}
      <section
        id="conversation-view"
        ref={scroll.scrollRef}
        className={`workspace-view ${styles.view}`}
        aria-label="会话对话"
        data-following-latest={String(scroll.isAtBottom)}
        data-virtualized={virtual.virtualized ? 'true' : undefined}
        onScroll={onScroll}
      >
        {loadingOlder && (
          <div className={styles.loadingOlder} role="status">
            正在加载更早消息…
          </div>
        )}
        {error !== undefined && (
          <div className={styles.paginationError} role="alert">
            <span>无法加载更早消息：{error}</span>
            {hasMore && onLoadOlder !== undefined && (
              <button
                className={styles.retryOlder}
                type="button"
                onClick={() => {
                  void loadOlder()
                }}
              >
                重试加载
              </button>
            )}
          </div>
        )}
        {(items.length > 0 || showPending) && (
          <ol
            ref={listRef}
            className={styles.list}
            data-virtualized={virtual.virtualized ? 'true' : undefined}
            style={
              virtual.virtualized
                ? {
                    paddingTop: `${String(virtual.paddingTop)}px`,
                    paddingBottom: `${String(virtual.paddingBottom)}px`,
                  }
                : undefined
            }
          >
            {(virtual.virtualized
              ? visibleRows.slice(virtual.startIndex, virtual.endIndex)
              : visibleRows
            ).map(row => {
              if (row.kind === 'process-toggle') {
                return (
                  <li
                    key={row.key}
                    className={styles.eventRow}
                    data-virtual-key={row.key}
                    data-conversation-turn={row.turn}
                    data-conversation-seq={row.seq}
                    data-row-status="settled"
                  >
                    <button
                      type="button"
                      className={styles.processToggle}
                      aria-expanded={row.expanded}
                      data-turn-process={row.turn}
                      onClick={() => {
                        setExpandedProcesses(current => {
                          const next = new Set(current)
                          if (next.has(row.turn)) next.delete(row.turn)
                          else next.add(row.turn)
                          return next
                        })
                      }}
                    >
                      {row.label}
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                  </li>
                )
              }

              const { item, completedTurn, process, expanded } = row
              if (item.type === 'context') {
                return (
                  <li
                    className={styles.eventRow}
                    key={row.key}
                    data-virtual-key={row.key}
                    data-conversation-seq={item.seq}
                    data-conversation-turn={item.turn ?? undefined}
                    data-row-status="settled"
                  >
                    <ContextDisclosure item={item} />
                  </li>
                )
              }

              if (item.type === 'user' || item.type === 'assistant') {
                const waiting = item.type === 'assistant' && item.status === 'waiting'
                const streaming = item.type === 'assistant' && item.status === 'streaming'
                const interrupted = item.type === 'assistant' && item.status === 'interrupted'
                const allBlocks: readonly ConversationAssistantContentBlock[] =
                  item.type === 'assistant'
                    ? assistantBlocks(item)
                    : [{ type: 'text', index: 0, text: item.text, complete: true }]
                const blocks =
                  process !== undefined && !expanded
                    ? allBlocks.filter(block => block.type !== 'reasoning')
                    : allBlocks
                const lastBlock = blocks.at(-1)
                const hasVisibleTextBlock = blocks.some(
                  block => block.type === 'text' && block.text.length > 0,
                )
                const reasoningOnly =
                  item.type === 'assistant' &&
                  !waiting &&
                  !interrupted &&
                  !hasVisibleTextBlock &&
                  blocks.some(block => block.type === 'reasoning' && block.text.length > 0)
                const hasStreamingText =
                  streaming && lastBlock?.type === 'text' && lastBlock.text.length > 0
                const activeThinkingIndex =
                  streaming && lastBlock?.type === 'reasoning' && !lastBlock.complete
                    ? lastBlock.index
                    : null
                const messageKey = row.key
                const showActions =
                  item.type === 'user' ||
                  (item.status === 'settled' &&
                    (item.turn === null ? !running : item.seq === completedTurn?.answerSeq))
                const feedback =
                  item.type === 'assistant' &&
                  item.status === 'settled' &&
                  item.messageId !== undefined &&
                  feedbackConfigured
                    ? { messageId: item.messageId }
                    : undefined
                return (
                  <li
                    className={`${styles.message} ${styles[item.type]}`}
                    key={row.key}
                    data-virtual-key={row.key}
                    data-conversation-seq={item.seq}
                    data-conversation-turn={item.turn ?? undefined}
                    data-message-status={item.status}
                    data-reasoning-only={reasoningOnly ? 'true' : undefined}
                    aria-busy={
                      (waiting || streaming) && !(item.type === 'assistant' && item.retry)
                        ? 'true'
                        : undefined
                    }
                  >
                    {waiting ? (
                      <ReplyActivity
                        waiting
                        {...(item.type === 'assistant' && item.retry ? { retry: item.retry } : {})}
                      />
                    ) : (
                      <div
                        className={styles.messageBody}
                        data-glass-host={item.type === 'user' ? '' : undefined}
                      >
                        {item.type === 'user' && <GlassBubbleLayer />}
                        {item.type === 'user' &&
                          sessionId &&
                          item.images?.map(image => (
                            <SessionImage
                              key={image.attachmentId}
                              sessionId={sessionId}
                              {...image}
                            />
                          ))}
                        {item.type === 'user' &&
                          item.fileAttachments?.map(file => (
                            <div className="message-file-attachment" key={file.attachmentId}>
                              <FileText size={16} />
                              <span>{file.name}</span>
                              <small>{Math.max(1, Math.ceil(file.bytes / 1024))} KB</small>
                            </div>
                          ))}
                        {blocks.map((block, blockPosition) =>
                          block.text.length === 0 ? null : block.type === 'reasoning' ? (
                            <ThinkingDisclosure
                              key={`reasoning-${String(block.index)}-${String(blockPosition)}`}
                              text={block.text}
                              active={activeThinkingIndex === block.index}
                              projectCwd={projectCwd}
                              onOpenFile={onOpenFile}
                              onOpenFileInMain={onOpenFileInMain}
                            />
                          ) : (
                            <MessageMarkdown
                              key={`text-${String(block.index)}-${String(blockPosition)}`}
                              text={block.text}
                              projectCwd={projectCwd}
                              streaming={streaming}
                              showCursor={hasStreamingText && blockPosition === blocks.length - 1}
                              files={item.type === 'assistant' ? item.files : undefined}
                              onOpenFile={onOpenFile}
                              onOpenFileInMain={onOpenFileInMain}
                            />
                          ),
                        )}
                        {streaming &&
                          activeThinkingIndex === null &&
                          (hasStreamingText ? (
                            <span className="visually-hidden" role="status" aria-live="polite">
                              生成中
                            </span>
                          ) : (
                            <ReplyActivity waiting={false} />
                          ))}
                        {interrupted && <span className={styles.interrupted}>回复已停止</span>}
                      </div>
                    )}
                    {showActions && item.text.length > 0 && (
                      <MessageActions
                        messageKey={messageKey}
                        text={item.text}
                        time={item.time}
                        copied={copiedMessageKey === messageKey}
                        notice={
                          messageActionNotice?.messageKey === messageKey
                            ? messageActionNotice.text
                            : null
                        }
                        {...(feedback === undefined ? {} : { feedback })}
                        feedbackStatus={feedbackBelongsToCurrentSession ? feedbackStatus : 'cold'}
                        feedbackItem={
                          feedbackBelongsToCurrentSession &&
                          item.type === 'assistant' &&
                          item.messageId !== undefined
                            ? feedbackItems.get(item.messageId)
                            : undefined
                        }
                        feedbackUpdating={feedbackUpdating}
                        onCopy={copyMessage}
                        onEnsureFeedback={ensureFeedback}
                        onToggleFeedback={toggleFeedback}
                      />
                    )}
                  </li>
                )
              }

              if (item.type === 'command')
                return (
                  <li
                    className={styles.eventRow}
                    key={row.key}
                    data-virtual-key={row.key}
                    data-conversation-seq={item.seq}
                    data-conversation-turn={item.turn ?? undefined}
                    data-row-status={item.status === 'running' ? 'active' : 'settled'}
                  >
                    <CommandDisclosure item={item} />
                  </li>
                )

              // 运行失败与输出截断留在对应轮次，避免被后续操作的瞬时提示覆盖。
              if (item.type !== 'tool') {
                return (
                  <li
                    className={styles.errorRow}
                    key={row.key}
                    data-virtual-key={row.key}
                    data-conversation-seq={item.seq}
                    data-conversation-turn={item.turn ?? undefined}
                    data-severity={item.type}
                    role="status"
                  >
                    <span className={styles.errorDot} aria-hidden="true" />
                    <span className={styles.errorCopy}>
                      <strong>
                        {item.type === 'warning' ? '回复达到输出上限' : '本轮运行失败'}
                      </strong>
                      <span>{item.message}</span>
                    </span>
                    {item.code !== undefined && (
                      <code className={styles.errorCode}>{item.code}</code>
                    )}
                  </li>
                )
              }

              return (
                <li
                  className={styles.eventRow}
                  key={row.key}
                  data-virtual-key={row.key}
                  data-conversation-seq={item.seq}
                  data-conversation-turn={item.turn ?? undefined}
                  data-row-status={item.status === 'running' ? 'active' : 'settled'}
                >
                  <ToolDisclosure
                    item={item}
                    sessionId={sessionId}
                    projectCwd={projectCwd}
                    onOpenPlan={onOpenPlan}
                    onOpenFile={onOpenFile}
                  />
                </li>
              )
            })}
            {showPending && (
              <li className={`${styles.message} ${styles.assistant}`}>
                <ReplyActivity waiting />
              </li>
            )}
          </ol>
        )}
        <QueueDock
          queue={queue}
          running={running}
          updatingIds={queueUpdatingIds}
          onUpdate={onUpdateQueue}
        />
      </section>
      <ConversationNavigator
        key={sessionId}
        history={history}
        normalizedEvents={normalizedHistory}
        items={items}
        outline={turnOutline}
        scrollRef={scroll.scrollRef}
        isAtBottom={scroll.isAtBottom}
        hasMore={hasMore}
        loadingOlder={loadingOlder}
        onLoadOlder={loadOlder}
        onJump={scroll.scrollToElement}
        onRevealTurn={revealTurn}
      />
    </div>
  )
}

export default ConversationView
