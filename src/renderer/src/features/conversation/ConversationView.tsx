import {
  ArrowDown,
  AlertCircle,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  Globe,
  ListChecks,
  RotateCw,
  Search,
  Sparkles,
  TerminalSquare,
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
import { extractAttachedFolderBlocks } from '../../../../shared/chat-assets.ts'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import type { OptimisticUserMessage } from '../../models/workspace/store.ts'
import { PluginToolResult, useHasPluginToolResult } from '../../plugins/react.tsx'
import { resolveContextMenuPoint, useContextMenu } from '../../shared/ui/AppContextMenu.tsx'
import { ImagePreviewLightbox } from '../../shared/ui/ImagePreviewLightbox.tsx'
import { SettingsButton } from '../settings/SettingsPrimitives.tsx'
import { ChatMediaGallery, type ChatMediaSource } from './ChatInlineImage.tsx'
import { CompactionCard } from './CompactionCard.tsx'
import { buildConversationContextMenuItems } from './conversation-context-menu.tsx'
import { MessageMarkdown, type MessageMarkdownProps } from './MessageMarkdown.tsx'
import { imageAttachmentToDataUrl } from './session-image-cache.ts'
import { writeClipboard } from './clipboard.ts'

import {
  normalizeSessionEvents,
  projectConversation,
} from '../../../../shared/session-projection.js'
import type {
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
import { SubagentRunCards } from '../orchestration/SubagentRunCards.tsx'
import { SessionImage } from './SessionImage.tsx'
import { PixelMatrix } from './PixelMatrix.tsx'
import { OpticalPulse } from './OpticalPulse.tsx'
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
import { useOptionalCommandWatch } from '../command-watch/CommandWatchProvider.tsx'
import { useOptionalOrchestration } from '../orchestration/OrchestrationProvider.tsx'
import {
  nativeSummaryToUnified,
  orchestratedRunToUnified,
  type UnifiedSubagentSummary,
} from '../subagent-watch/subagent-extractor.ts'
import { useOptionalSubagentWatch } from '../subagent-watch/SubagentWatchProvider.tsx'
import { isActiveJobStatus } from '../../../../shared/command-jobs.ts'
import { useConversationScroll, type ConversationScrollPosition } from './useConversationScroll.ts'
import { useDynamicVirtualList, type VirtualItemDescriptor } from './useDynamicVirtualList.ts'
import {
  conversationItemKey,
  useStableConversationProjection,
} from './useStableConversationProjection.ts'
import { ConversationNavigator } from './ConversationNavigator.tsx'
import {
  buildVisibleConversationRows,
  computeCompletedTurns,
  estimateNativeRowHeight,
  isCompactProcessRow,
} from './conversation-rows.ts'
import styles from './ConversationView.module.css'
import { planFromTool, planSummary } from '../plan/plan-review.ts'
import planStyles from '../plan/PlanReview.module.css'

export interface ConversationViewProps {
  readonly pendingSend?: boolean
  readonly optimisticMessages?: readonly OptimisticUserMessage[] | undefined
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
  readonly projectCwd?: string | undefined
  readonly onOpenFile?: (relativePath: string, line?: number) => void | Promise<void>
  readonly onOpenFileInMain?: (relativePath: string, line?: number) => void | Promise<void>
  readonly onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
  readonly onQuoteMessage?: ((quoted: string) => void) | undefined
  readonly onRetryTurn?: (() => Promise<boolean>) | undefined
  readonly viewportHeightOverride?: number | undefined
}

const OLDER_HISTORY_PRELOAD_THRESHOLD = 160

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

function itemKey(item: ConversationProjectionItem): string {
  return conversationItemKey(item)
}

function itemRevision(item: ConversationProjectionItem): number {
  return item.type === 'assistant' || item.type === 'tool' || item.type === 'command'
    ? item.latestSeq
    : item.seq
}

function ReplyActivity({
  waiting,
  subtle = false,
  retry,
}: {
  waiting: boolean
  subtle?: boolean
  retry?: ConversationRetryState
}) {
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
    <span
      className={styles.replyActivity}
      data-subtle={subtle ? 'true' : undefined}
      role="status"
      aria-live="polite"
    >
      {!subtle && <OpticalPulse />}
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
      open={open}
      onToggle={event => {
        setOpen(event.currentTarget.open)
      }}
    >
      <summary
        title={preview || '正在思考…'}
        onClick={event => {
          if (event.defaultPrevented) return
          // 受控 <details> 同步切换展开态，消除首帧展开时正文尚未挂载的空白闪烁。
          event.preventDefault()
          setOpen(current => !current)
        }}
      >
        <span className={styles.disclosureLeading} aria-hidden="true">
          {active ? <PixelMatrix variant="star" /> : <Sparkles size={14} />}
        </span>
        <span className={styles.thinkingLabel}>Think</span>
        <span className={styles.disclosureSeparator} aria-hidden="true" />
        <span className={styles.thinkingPreview} data-thinking-preview="">
          {preview || '正在思考…'}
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
  if (category === 'subagent') return <Bot size={14} />
  return <Wrench size={14} />
}

async function openNativeToolSubagent(input: {
  readonly subagentWatch: NonNullable<ReturnType<typeof useOptionalSubagentWatch>>
  readonly orchestration: ReturnType<typeof useOptionalOrchestration>
  readonly item: ConversationToolItem
  readonly model: ReturnType<typeof buildNativeToolViewModel>
  readonly sessionId: string | null
  readonly projectCwd?: string | undefined
}): Promise<void> {
  const { subagentWatch, orchestration, item, model, sessionId, projectCwd } = input
  const meta = model.subagentMeta
  if (sessionId && orchestration) {
    const runs = orchestration.runsForParent(sessionId)
    const matchedRun =
      runs.find(run => meta?.role && run.label === meta.role) ??
      runs.find(run => meta?.prompt && run.prompt.trim() === meta.prompt.trim())
    if (matchedRun) {
      subagentWatch.openSubagentTab({ summary: orchestratedRunToUnified(matchedRun) })
      return
    }
  }
  const api = window.dshDesktop?.orchestration
  if (sessionId && typeof api?.listNativeSubagents === 'function') {
    try {
      const children = await api.listNativeSubagents(sessionId)
      const matched =
        children.find(child => meta?.childName && child.name === meta.childName) ??
        children.find(child => meta?.role && child.label === meta.role) ??
        (children.length === 1 ? children[0] : undefined)
      if (matched) {
        subagentWatch.openSubagentTab({ summary: nativeSummaryToUnified(matched) })
        return
      }
    } catch {
      // 查询失败时回退到工具卡片已有快照，避免点击无响应。
    }
  }
  let status: UnifiedSubagentSummary['status'] = 'completed'
  if (item.status === 'running') status = 'running'
  else if (item.status === 'interrupted') status = 'aborted'
  else if (item.isError || item.status === 'error') status = 'error'
  subagentWatch.openSubagentTab({
    summary: {
      id: `native-tool:${sessionId ?? 'session'}:${item.callId ?? String(item.seq)}`,
      source: 'orchestrated',
      title: meta?.role ?? model.summary,
      ...(meta?.agentType ? { agentType: meta.agentType } : {}),
      modelLabel: meta?.modelLabel ?? '默认模型',
      engineLabel: '原生子代理',
      status,
      startedAt: item.time,
      ...(status === 'running' ? {} : { endedAt: item.time }),
      ...(meta?.prompt ? { prompt: meta.prompt } : {}),
      outputText: model.outputText ?? item.resultText,
      ...(sessionId ? { parentSessionId: sessionId } : {}),
      ...(projectCwd ? { projectCwd } : {}),
    },
  })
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
  const commandWatch = useOptionalCommandWatch()
  const subagentWatch = useOptionalSubagentWatch()
  const orchestration = useOptionalOrchestration()
  const model = useMemo(
    () => buildNativeToolViewModel(item, projectCwd, { includeDetails: open }),
    [item, open, projectCwd],
  )
  const liveJob =
    model.category === 'terminal' && commandWatch !== null
      ? commandWatch.findJobForCall(sessionId, item.callId ?? undefined)
      : null
  const handleOpenSubagent =
    model.category === 'subagent' && subagentWatch !== null
      ? () => {
          void openNativeToolSubagent({
            subagentWatch,
            orchestration,
            item,
            model,
            sessionId,
            projectCwd,
          })
        }
      : undefined
  const handleOpenInTerminal =
    model.category === 'terminal' && commandWatch !== null
      ? () => {
          const fullModel = open
            ? model
            : buildNativeToolViewModel(item, projectCwd, { includeDetails: true })
          const fallbackStatus =
            item.status === 'running' ? 'running' : item.isError ? 'failed' : 'completed'
          commandWatch.openWatchTab({
            source: 'native',
            sessionId: sessionId ?? undefined,
            callId: item.callId ?? String(item.seq),
            jobId: liveJob?.id,
            command: fullModel.command ?? fullModel.summary,
            cwd: fullModel.commandCwd ?? projectCwd,
            fallbackOutput: fullModel.outputText ?? item.resultText,
            fallbackStatus,
          })
        }
      : undefined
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
        {(model.badges.length > 0 || (liveJob !== null && isActiveJobStatus(liveJob.status))) && (
          <span className={toolCardStyles.badges}>
            {liveJob !== null && isActiveJobStatus(liveJob.status) && (
              <span className={toolCardStyles.badge} data-tone="positive">
                后台运行中
              </span>
            )}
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
        {!open && handleOpenInTerminal !== undefined && (
          <button
            type="button"
            className={toolCardStyles.miniButton}
            aria-label="在终端标签页查看"
            title="在终端标签页查看实时输出与状态"
            onMouseDown={event => {
              event.stopPropagation()
            }}
            onClick={event => {
              event.preventDefault()
              event.stopPropagation()
              handleOpenInTerminal()
            }}
          >
            <ExternalLink size={12} aria-hidden="true" />
          </button>
        )}
        {!open && handleOpenSubagent !== undefined && (
          <button
            type="button"
            className={toolCardStyles.miniButton}
            aria-label="在子代理观察标签页查看"
            title="在顶栏打开子代理观察标签页查看模型与执行过程"
            onMouseDown={event => {
              event.stopPropagation()
            }}
            onClick={event => {
              event.preventDefault()
              event.stopPropagation()
              handleOpenSubagent()
            }}
          >
            <ExternalLink size={12} aria-hidden="true" />
          </button>
        )}
        {open && !model.preserveLegacyPatchPreview && (
          <ToolCardHeaderActions
            model={model}
            showRaw={showRaw}
            onToggleRaw={() => setShowRaw(value => !value)}
            hasPluginResult={pluginResultNode !== undefined}
            onOpenInTerminal={handleOpenInTerminal}
            onOpenSubagent={handleOpenSubagent}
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

function MessageActions({
  messageKey,
  text,
  time,
  copied,
  onCopy,
}: {
  messageKey: string
  text: string
  time: number
  copied: boolean
  onCopy(messageKey: string, text: string): Promise<void>
}) {
  return (
    <div className={styles.messageActions} aria-label="消息操作">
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
      <time className={styles.messageTime} dateTime={isoTime(time)}>
        {formatTime(time)}
      </time>
    </div>
  )
}

const ProcessToggleRow = memo(function ProcessToggleRow({
  rowKey,
  turn,
  seq,
  expanded,
  label,
  onToggle,
}: {
  readonly rowKey: string
  readonly turn: number
  readonly seq: number
  readonly expanded: boolean
  readonly label: string
  readonly onToggle: (turn: number) => void
}) {
  return (
    <li
      className={styles.eventRow}
      data-virtual-key={rowKey}
      data-conversation-turn={turn}
      data-conversation-seq={seq}
      data-row-status="settled"
    >
      <button
        type="button"
        className={styles.processToggle}
        aria-expanded={expanded}
        data-turn-process={turn}
        onClick={() => {
          onToggle(turn)
        }}
      >
        {label}
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    </li>
  )
})

const AssistantTextRow = memo(function AssistantTextRow({
  rowKey,
  item,
  blocks,
  sessionId,
  showCursor,
  showInterrupted,
  showMedia,
  showActions,
  copied,
  projectCwd,
  onOpenFile,
  onOpenFileInMain,
  onSendImageToComposer,
  onCopy,
  onContextMenu,
}: {
  readonly rowKey: string
  readonly item: Extract<ConversationProjectionItem, { type: 'assistant' }>
  readonly blocks: readonly { readonly index: number; readonly text: string }[]
  readonly sessionId: string | null
  readonly showCursor: boolean
  readonly showInterrupted: boolean
  readonly showMedia: boolean
  readonly showActions: boolean
  readonly copied: boolean
  readonly projectCwd?: string | undefined
  readonly onOpenFile?: ConversationViewProps['onOpenFile']
  readonly onOpenFileInMain?: ConversationViewProps['onOpenFileInMain']
  readonly onSendImageToComposer?: ConversationViewProps['onSendImageToComposer']
  readonly onCopy: (messageKey: string, text: string) => Promise<void>
  readonly onContextMenu: (event: React.MouseEvent<HTMLLIElement>, markdown: string) => void
}) {
  const streaming = item.status === 'streaming'
  const mediaSources = useMemo<readonly ChatMediaSource[]>(
    () =>
      (item.images ?? []).map((image, idx) => ({
        key: image.attachmentId ?? image.filePath ?? `${rowKey}:img:${String(idx)}`,
        name: image.name,
        ...(sessionId && image.attachmentId ? { sessionId, attachmentId: image.attachmentId } : {}),
        ...(image.filePath ? { filePath: image.filePath } : {}),
        projectCwd,
        mediaType: image.mediaType,
        width: image.width,
        height: image.height,
        bytes: image.bytes,
      })),
    [item.images, projectCwd, rowKey, sessionId],
  )
  return (
    <li
      className={`${styles.message} ${styles.assistant}`}
      data-virtual-key={rowKey}
      data-conversation-seq={item.seq}
      data-conversation-turn={item.turn ?? undefined}
      data-assistant-part="text"
      data-message-status={item.status}
      aria-busy={streaming && !item.retry ? 'true' : undefined}
      onContextMenu={event => {
        onContextMenu(event, blocks.map(block => block.text).join('\n\n') || item.text)
      }}
    >
      <div className={styles.messageBody}>
        {blocks.map((block, blockPosition) => (
          <MessageMarkdown
            key={`text-${String(block.index)}-${String(blockPosition)}`}
            text={block.text}
            projectCwd={projectCwd}
            streaming={streaming}
            showCursor={showCursor && blockPosition === blocks.length - 1}
            files={item.files}
            onOpenFile={onOpenFile}
            onOpenFileInMain={onOpenFileInMain}
            onSendImageToComposer={onSendImageToComposer}
          />
        ))}
        {showMedia && mediaSources.length > 0 && (
          <ChatMediaGallery
            sources={mediaSources}
            label="助手回复图片"
            onSendToComposer={onSendImageToComposer}
          />
        )}
        {showCursor && (
          <span className="visually-hidden" role="status" aria-live="polite">
            生成中
          </span>
        )}
        {showInterrupted && <span className={styles.interrupted}>回复已停止</span>}
      </div>
      {showActions && item.text.length > 0 && (
        <MessageActions
          messageKey={rowKey}
          text={item.text}
          time={item.time}
          copied={copied}
          onCopy={onCopy}
        />
      )}
    </li>
  )
})

const UserMessageRow = memo(function UserMessageRow({
  rowKey,
  item,
  sessionId,
  copied,
  projectCwd,
  onOpenFile,
  onOpenFileInMain,
  onSendImageToComposer,
  onCopy,
  onContextMenu,
}: {
  readonly rowKey: string
  readonly item: Extract<ConversationProjectionItem, { type: 'user' }>
  readonly sessionId: string | null
  readonly copied: boolean
  readonly projectCwd?: string | undefined
  readonly onOpenFile?: ConversationViewProps['onOpenFile']
  readonly onOpenFileInMain?: ConversationViewProps['onOpenFileInMain']
  readonly onSendImageToComposer?: ConversationViewProps['onSendImageToComposer']
  readonly onCopy: (messageKey: string, text: string) => Promise<void>
  readonly onContextMenu: (event: React.MouseEvent<HTMLLIElement>, markdown: string) => void
}) {
  const { folders, cleanText } = useMemo(() => extractAttachedFolderBlocks(item.text), [item.text])
  return (
    <li
      className={`${styles.message} ${styles.user}`}
      data-virtual-key={rowKey}
      data-conversation-seq={item.seq}
      data-conversation-turn={item.turn ?? undefined}
      data-message-status={item.status}
      onContextMenu={event => {
        onContextMenu(event, cleanText || item.text)
      }}
    >
      <div className={styles.messageBody}>
        {sessionId &&
          item.images?.map(image => (
            <SessionImage
              key={image.attachmentId}
              sessionId={sessionId}
              {...image}
              onSendToComposer={onSendImageToComposer}
            />
          ))}
        {folders.map((folder, index) => (
          <div
            className="message-file-attachment"
            key={`folder:${folder.path}:${String(index)}`}
            title={`${folder.path} · ${String(folder.entryCount)} 项${folder.truncated ? '+' : ''}`}
          >
            <Folder size={16} aria-hidden="true" />
            <span>{folder.name}</span>
            <small>
              {String(folder.entryCount)} 项{folder.truncated ? '+' : ''}
            </small>
          </div>
        ))}
        {item.fileAttachments?.map(file => (
          <div className="message-file-attachment" key={file.attachmentId}>
            <FileText size={16} />
            <span>{file.name}</span>
            <small>{Math.max(1, Math.ceil(file.bytes / 1024))} KB</small>
          </div>
        ))}
        {cleanText.length > 0 && (
          <MessageMarkdown
            text={cleanText}
            projectCwd={projectCwd}
            streaming={false}
            showCursor={false}
            onOpenFile={onOpenFile}
            onOpenFileInMain={onOpenFileInMain}
            onSendImageToComposer={onSendImageToComposer}
          />
        )}
      </div>
      {cleanText.length > 0 && (
        <MessageActions
          messageKey={rowKey}
          text={cleanText}
          time={item.time}
          copied={copied}
          onCopy={onCopy}
        />
      )}
    </li>
  )
})

const OptimisticUserMessageRow = memo(function OptimisticUserMessageRow({
  item,
  projectCwd,
  onOpenFile,
  onOpenFileInMain,
  onSendImageToComposer,
}: {
  readonly item: OptimisticUserMessage
  readonly projectCwd?: string | undefined
  readonly onOpenFile?: ConversationViewProps['onOpenFile']
  readonly onOpenFileInMain?: ConversationViewProps['onOpenFileInMain']
  readonly onSendImageToComposer?: ConversationViewProps['onSendImageToComposer']
}) {
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const { folders, cleanText } = useMemo(() => extractAttachedFolderBlocks(item.text), [item.text])
  const previewItems = useMemo(
    () =>
      item.images.map(image => ({
        src: imageAttachmentToDataUrl(image),
        name: image.name,
        meta:
          image.bytes < 1024 * 1024
            ? `${String(Math.max(1, Math.round(image.bytes / 1024)))} KB`
            : `${(image.bytes / (1024 * 1024)).toFixed(1)} MB`,
      })),
    [item.images],
  )
  return (
    <li
      className={`${styles.message} ${styles.user}`}
      data-optimistic-message="true"
      data-message-status="optimistic"
    >
      <div className={styles.messageBody}>
        {previewItems.map((preview, index) => (
          <button
            key={`${item.clientId}:img:${String(index)}`}
            type="button"
            aria-label={`放大查看图片 ${preview.name}`}
            title={`${preview.name}（${preview.meta}）· 点击放大查看`}
            onClick={() => setPreviewIndex(index)}
            style={{
              display: 'inline-block',
              maxWidth: '100%',
              padding: 0,
              border: 0,
              borderRadius: 8,
              background: 'transparent',
              cursor: 'zoom-in',
              lineHeight: 0,
            }}
          >
            <img
              src={preview.src}
              alt={preview.name}
              style={{
                display: 'block',
                maxWidth: '100%',
                maxHeight: 420,
                objectFit: 'contain',
                borderRadius: 8,
              }}
            />
          </button>
        ))}
        {previewItems.length > 0 && (
          <ImagePreviewLightbox
            items={previewItems}
            index={previewIndex}
            onClose={() => setPreviewIndex(null)}
            onSendToComposer={onSendImageToComposer}
          />
        )}
        {folders.map((folder, index) => (
          <div
            className="message-file-attachment"
            key={`opt-folder:${folder.path}:${String(index)}`}
            title={`${folder.path} · ${String(folder.entryCount)} 项${folder.truncated ? '+' : ''}`}
          >
            <Folder size={16} aria-hidden="true" />
            <span>{folder.name}</span>
            <small>
              {String(folder.entryCount)} 项{folder.truncated ? '+' : ''}
            </small>
          </div>
        ))}
        {item.fileAttachments.map(file => (
          <div className="message-file-attachment" key={file.id}>
            <FileText size={16} />
            <span>{file.name}</span>
            <small>{Math.max(1, Math.ceil(file.bytes / 1024))} KB</small>
          </div>
        ))}
        {cleanText.length > 0 && (
          <MessageMarkdown
            text={cleanText}
            projectCwd={projectCwd}
            streaming={false}
            showCursor={false}
            onOpenFile={onOpenFile}
            onOpenFileInMain={onOpenFileInMain}
            onSendImageToComposer={onSendImageToComposer}
          />
        )}
      </div>
    </li>
  )
})

export function ConversationView({
  emptyState,
  pendingSend = false,
  optimisticMessages = [],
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
  projectCwd,
  onOpenFile,
  onOpenFileInMain,
  onSendImageToComposer,
  onQuoteMessage,
  onRetryTurn,
  viewportHeightOverride,
}: ConversationViewProps) {
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const handleMessageContextMenu = useCallback(
    (event: React.MouseEvent<HTMLLIElement>, messageMarkdown: string) => {
      const items = buildConversationContextMenuItems({
        container: event.currentTarget,
        target: event.target,
        messageMarkdown,
        onQuote: onQuoteMessage,
      })
      if (items.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      const point = resolveContextMenuPoint(event)
      openContextMenu({
        x: point.x,
        y: point.y,
        label: '消息右键菜单',
        restoreFocusTo: event.currentTarget,
        items,
      })
    },
    [onQuoteMessage, openContextMenu],
  )
  const toggleProcess = useCallback((turn: number) => {
    setExpandedProcesses(current => {
      const next = new Set(current)
      if (next.has(turn)) next.delete(turn)
      else next.add(turn)
      return next
    })
  }, [])
  const normalizedHistory = useMemo(() => normalizeSessionEvents(history), [history])
  const projectedItems = useMemo(
    () => trimLeadingPlanModeToggles(projectConversation(normalizedHistory, { running })),
    [normalizedHistory, running],
  )
  const items = useStableConversationProjection(projectedItems)
  const completed = useMemo(
    () => computeCompletedTurns(normalizedHistory, items),
    [normalizedHistory, items],
  )
  const [expandedProcesses, setExpandedProcesses] = useState<ReadonlySet<number>>(() => new Set())
  const [retryingErrorKey, setRetryingErrorKey] = useState<string | null>(null)
  const listRef = useRef<HTMLOListElement>(null)
  const latestRetryableErrorKey = useMemo(() => {
    if (running || onRetryTurn === undefined) return null
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const candidate = items[index]!
      if (candidate.type === 'error') return conversationItemKey(candidate)
      if (
        candidate.type === 'user' ||
        (candidate.type === 'assistant' &&
          candidate.status === 'settled' &&
          candidate.text.trim() !== '')
      ) {
        return null
      }
    }
    return null
  }, [items, onRetryTurn, running])
  const handleRetryErrorRow = useCallback(
    (errorKey: string) => {
      if (onRetryTurn === undefined || retryingErrorKey !== null) return
      setRetryingErrorKey(errorKey)
      void onRetryTurn().finally(() => {
        setRetryingErrorKey(current => (current === errorKey ? null : current))
      })
    },
    [onRetryTurn, retryingErrorKey],
  )
  const visibleRows = useMemo(
    () => buildVisibleConversationRows(items, completed, expandedProcesses),
    [completed, expandedProcesses, items],
  )
  const activeStepTurns = useMemo(() => {
    const turns = new Set<number | null>()
    for (const row of visibleRows) {
      if (row.kind === 'assistant-reasoning' && row.active) {
        turns.add(row.item.turn)
        continue
      }
      if (
        row.kind === 'item' &&
        (row.item.type === 'tool' || row.item.type === 'command') &&
        row.item.status === 'running'
      ) {
        turns.add(row.item.turn)
      }
    }
    return turns
  }, [visibleRows])
  const virtualDescriptors = useMemo<readonly VirtualItemDescriptor[]>(
    () =>
      visibleRows.map((row, index) => {
        const nextRow = visibleRows[index + 1]
        const currentIsEvent = isCompactProcessRow(row)
        const nextIsEvent = isCompactProcessRow(nextRow)
        return {
          key: row.key,
          estimatedHeight: estimateNativeRowHeight(row),
          gapAfter: currentIsEvent && nextIsEvent ? 8 : 16,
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
  const hasOptimisticMessages = optimisticMessages.length > 0
  const showPending =
    (pendingBridge.current.waiting || hasOptimisticMessages) &&
    !items.some(
      item =>
        (item.type === 'assistant' && (item.status === 'waiting' || item.status === 'streaming')) ||
        ((item.type === 'tool' || item.type === 'command') && item.status === 'running'),
    )
  const optimisticVersion = optimisticMessages.map(item => item.clientId).join(',')
  const tailVersion = `${String(latestRevision)}:${lastItem === undefined ? 'none' : itemKey(lastItem)}:${
    lastItem?.type === 'assistant' || lastItem?.type === 'tool' ? lastItem.status : 'settled'
  }:${String(showPending)}:${optimisticVersion}:${visibleQueue.map(item => `${item.id}:${item.placement}:${item.preview}`).join('|')}`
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
  const copyEpochRef = useRef(0)
  const copyPendingRef = useRef<Set<string>>(new Set())
  const [copiedMessageKey, setCopiedMessageKey] = useState<string | null>(null)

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

  useEffect(() => {
    copyEpochRef.current += 1
    copyPendingRef.current.clear()
    if (copiedTimeoutRef.current !== null) window.clearTimeout(copiedTimeoutRef.current)
    copiedTimeoutRef.current = null
    setCopiedMessageKey(null)
    setExpandedProcesses(new Set())
    setRetryingErrorKey(null)
  }, [sessionId])

  useEffect(
    () => () => {
      copyEpochRef.current += 1
      copyPendingRef.current.clear()
      if (copiedTimeoutRef.current !== null) window.clearTimeout(copiedTimeoutRef.current)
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

  if (loading && items.length === 0 && !hasOptimisticMessages && !showPending) {
    return (
      <div className={`workspace-view ${styles.state}`} role="status" aria-busy="true">
        <PixelMatrix /> 正在读取对话…
      </div>
    )
  }

  if (
    error !== undefined &&
    items.length === 0 &&
    !hasOptimisticMessages &&
    visibleQueue.length === 0
  ) {
    return (
      <div className={`workspace-view ${styles.state} ${styles.error}`} role="alert">
        无法读取对话：{error}
      </div>
    )
  }

  if (items.length === 0 && !hasOptimisticMessages && visibleQueue.length === 0 && !showPending) {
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
        {(items.length > 0 || hasOptimisticMessages || showPending) && (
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
                  <ProcessToggleRow
                    key={row.key}
                    rowKey={row.key}
                    turn={row.turn}
                    seq={row.seq}
                    expanded={row.expanded}
                    label={row.label}
                    onToggle={toggleProcess}
                  />
                )
              }

              if (row.kind === 'assistant-reasoning') {
                const { item, block, active, isOnlyAssistantRow } = row
                return (
                  <li
                    key={row.key}
                    className={styles.eventRow}
                    data-virtual-key={row.key}
                    data-conversation-seq={item.seq}
                    data-conversation-turn={item.turn ?? undefined}
                    data-assistant-part="reasoning"
                    data-reasoning-row="true"
                    data-message-status={isOnlyAssistantRow ? item.status : undefined}
                    data-row-status={active ? 'active' : 'settled'}
                    aria-busy={active ? 'true' : undefined}
                  >
                    <ThinkingDisclosure
                      text={block.text}
                      active={active}
                      projectCwd={projectCwd}
                      onOpenFile={onOpenFile}
                      onOpenFileInMain={onOpenFileInMain}
                    />
                  </li>
                )
              }

              if (row.kind === 'assistant-status') {
                const { item, statusKind } = row
                const subtle =
                  statusKind !== 'interrupted' && !item.retry && activeStepTurns.has(item.turn)
                return (
                  <li
                    key={row.key}
                    className={
                      subtle ? `${styles.eventRow} ${styles.replyActivityRow}` : styles.eventRow
                    }
                    data-virtual-key={row.key}
                    data-conversation-seq={item.seq}
                    data-conversation-turn={item.turn ?? undefined}
                    data-message-status={item.status}
                    data-row-status={statusKind === 'interrupted' ? 'settled' : 'active'}
                    aria-busy={
                      (statusKind === 'waiting' || statusKind === 'streaming') && !item.retry
                        ? 'true'
                        : undefined
                    }
                  >
                    {statusKind === 'interrupted' ? (
                      <span className={styles.interrupted}>回复已停止</span>
                    ) : (
                      <ReplyActivity
                        waiting={statusKind === 'waiting'}
                        subtle={subtle}
                        {...(item.retry ? { retry: item.retry } : {})}
                      />
                    )}
                  </li>
                )
              }

              if (row.kind === 'assistant-text') {
                const {
                  item,
                  blocks,
                  showCursor,
                  showInterrupted,
                  isFinalTextSegment,
                  completedTurn,
                } = row
                const messageKey = row.key
                const showActions =
                  isFinalTextSegment &&
                  item.status === 'settled' &&
                  (item.turn === null ? !running : item.seq === completedTurn?.answerSeq)
                return (
                  <AssistantTextRow
                    key={row.key}
                    rowKey={messageKey}
                    item={item}
                    blocks={blocks}
                    sessionId={sessionId}
                    showCursor={showCursor}
                    showInterrupted={showInterrupted}
                    showMedia={isFinalTextSegment}
                    showActions={showActions}
                    copied={copiedMessageKey === messageKey}
                    projectCwd={projectCwd}
                    onOpenFile={onOpenFile}
                    onOpenFileInMain={onOpenFileInMain}
                    onSendImageToComposer={onSendImageToComposer}
                    onCopy={copyMessage}
                    onContextMenu={handleMessageContextMenu}
                  />
                )
              }

              const { item } = row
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

              if (item.type === 'user') {
                const messageKey = row.key
                return (
                  <UserMessageRow
                    key={row.key}
                    rowKey={messageKey}
                    item={item}
                    sessionId={sessionId}
                    copied={copiedMessageKey === messageKey}
                    projectCwd={projectCwd}
                    onOpenFile={onOpenFile}
                    onOpenFileInMain={onOpenFileInMain}
                    onSendImageToComposer={onSendImageToComposer}
                    onCopy={copyMessage}
                    onContextMenu={handleMessageContextMenu}
                  />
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
                const canRetry = item.type === 'error' && row.key === latestRetryableErrorKey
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
                    {(item.code !== undefined || canRetry) && (
                      <span className={styles.errorMeta}>
                        {item.code !== undefined && (
                          <code className={styles.errorCode}>{item.code}</code>
                        )}
                        {canRetry && (
                          <SettingsButton
                            variant="subtle"
                            size="sm"
                            icon={<RotateCw size={13} aria-hidden="true" />}
                            loading={retryingErrorKey === row.key}
                            title="模型或网络恢复后直接重试本轮请求"
                            onClick={() => handleRetryErrorRow(row.key)}
                          >
                            重试
                          </SettingsButton>
                        )}
                      </span>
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
            {optimisticMessages.map(optimistic => (
              <OptimisticUserMessageRow
                key={optimistic.clientId}
                item={optimistic}
                projectCwd={projectCwd}
                onOpenFile={onOpenFile}
                onOpenFileInMain={onOpenFileInMain}
                onSendImageToComposer={onSendImageToComposer}
              />
            ))}
            {showPending && (
              <li className={`${styles.message} ${styles.assistant}`}>
                <ReplyActivity waiting />
              </li>
            )}
          </ol>
        )}
        <SubagentRunCards parentSessionId={sessionId} />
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
      {contextMenuNode}
    </div>
  )
}

export default ConversationView
