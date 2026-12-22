/**
 * ACP 时间轴单行渲染组件集合与扁平化行构造器：将分组后的 `AcpDisplayEntry` 展开为
 * 与 `<li>` 一一对应的扁平虚拟行，并复用宿主原生样式、语义工具卡片与思考过程折叠器。
 * 运行在 renderer；仅维护单行展开态与运行中计时器，卸载时自动清理。
 */
import {
  AlertCircle,
  ChevronRight,
  Database,
  FileCode2,
  FileText,
  Globe,
  ListChecks,
  Monitor,
  Search,
  Sparkles,
  TerminalSquare,
  Wrench,
} from 'lucide-react'
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { GlassBubbleLayer } from '../../shared/ui/GlassControlSurface.tsx'
import { AnimatedSummary } from '../conversation/AnimatedSummary.tsx'
import { CrossfadeText } from '../conversation/CrossfadeText.tsx'
import convStyles from '../conversation/ConversationView.module.css'
import { useRotatingLoadingQuip } from '../conversation/loading-quips.ts'
import { MessageMarkdown } from '../conversation/MessageMarkdown.tsx'
import { PixelMatrix } from '../conversation/PixelMatrix.tsx'
import {
  shouldHideExpandedToolSummary,
  ToolCardBody,
  ToolCardHeaderActions,
} from '../conversation/tool-card/ToolCardBody.tsx'
import toolCardStyles from '../conversation/tool-card/ToolCard.module.css'
import {
  buildAcpToolViewModel,
  type ToolCardCategory,
} from '../conversation/tool-card/tool-view-model.ts'
import { extractThinkingPreview } from '../conversation/tool-summary.ts'
import { AcpAuthNoticeCard } from './AcpAuthActions.tsx'
import type { AcpDisplayEntry } from './acp-turn-grouping.ts'
import { isAcpAuthErrorMessage, type AcpTimelineItem } from './acp-types.ts'

type AcpUserItem = Extract<AcpTimelineItem, { kind: 'user' }>
type AcpAssistantItem = Extract<AcpTimelineItem, { kind: 'assistant' }>
type AcpToolItem = Extract<AcpTimelineItem, { kind: 'tool' }>
type AcpThoughtItem = Extract<AcpTimelineItem, { kind: 'thought' }>
type AcpPlanItem = Extract<AcpTimelineItem, { kind: 'plan' }>
type AcpNoticeItem = Extract<AcpTimelineItem, { kind: 'notice' }>

/** ACP 对话内点击项目文件引用的打开回调。 */
export type AcpOpenFileHandler = (relativePath: string, line?: number) => void | Promise<void>

/** 展平后的 ACP 虚拟列表单行描述，与 `<ol>` 内的直接 `<li>` 一一对应。 */
export type FlatAcpRow =
  | { readonly kind: 'item'; readonly key: string; readonly item: AcpTimelineItem }
  | {
      readonly kind: 'turn-toggle'
      readonly key: string
      readonly turnKey: string
      readonly label: string
      readonly expanded: boolean
    }
  | {
      readonly kind: 'explore-toggle'
      readonly key: string
      readonly groupKey: string
      readonly label: string
      readonly expanded: boolean
    }

function planStatusLabel(status: string): string {
  const normalized = status.toLowerCase()
  if (normalized === 'completed' || normalized === 'done') return '已完成'
  if (normalized === 'in_progress' || normalized === 'running') return '进行中'
  return '待办'
}

/** 估算单条扁平 ACP 行的初始像素高度，供动态虚拟列表首次挂载前计算总偏移。 */
export function estimateAcpRowHeight(row: FlatAcpRow): number {
  if (row.kind !== 'item') return 36
  const { item } = row
  if (item.kind === 'user') {
    const imageHeight = (item.images?.length ?? 0) > 0 ? 140 : 0
    return 56 + Math.min(220, Math.ceil(item.text.length / 60) * 24) + imageHeight
  }
  if (item.kind === 'assistant') {
    return 64 + Math.min(480, Math.ceil(item.text.length / 70) * 24)
  }
  if (item.kind === 'plan') return 60 + Math.min(240, item.entries.length * 26)
  if (
    item.kind === 'notice' &&
    (item.authRequired === true || (item.tone === 'error' && isAcpAuthErrorMessage(item.text)))
  ) {
    return 92
  }
  return 38
}

/** 按当前展开状态将分组条目展平为单行 `<li>` 序列，确保展开后的历史过程也能参与虚拟化。 */
export function flattenAcpEntries(
  entries: readonly AcpDisplayEntry[],
  expandedTurns: ReadonlySet<string>,
  expandedExploreGroups: ReadonlySet<string>,
  out: FlatAcpRow[] = [],
): FlatAcpRow[] {
  for (const entry of entries) {
    if (entry.kind === 'item') {
      out.push({ kind: 'item', key: entry.key, item: entry.item })
      continue
    }
    if (entry.kind === 'explore-group') {
      const expanded = expandedExploreGroups.has(entry.key)
      out.push({
        kind: 'explore-toggle',
        key: `${entry.key}:toggle`,
        groupKey: entry.key,
        label: entry.label,
        expanded,
      })
      if (expanded) {
        for (const tool of entry.items) {
          out.push({ kind: 'item', key: tool.id, item: tool })
        }
      }
      continue
    }
    const expanded = expandedTurns.has(entry.turnKey)
    out.push({
      kind: 'turn-toggle',
      key: `${entry.key}:toggle`,
      turnKey: entry.turnKey,
      label: entry.label,
      expanded,
    })
    if (expanded) {
      flattenAcpEntries(entry.entries, expandedTurns, expandedExploreGroups, out)
    }
  }
  return out
}

function AcpToolIcon({
  category,
  isRunning,
  isFailed,
}: {
  readonly category: ToolCardCategory
  readonly isRunning: boolean
  readonly isFailed: boolean
}) {
  if (isRunning) {
    const variant = category === 'search' || category === 'web' ? 'scan' : 'wave'
    return <PixelMatrix variant={variant} />
  }
  if (isFailed) return <AlertCircle size={14} />
  if (category === 'terminal') return <TerminalSquare size={14} />
  if (category === 'read') return <FileText size={14} />
  if (category === 'edit') return <FileCode2 size={14} />
  if (category === 'search') return <Search size={14} />
  if (category === 'web') return <Globe size={14} />
  if (category === 'database') return <Database size={14} />
  if (category === 'desktop') return <Monitor size={14} />
  return <Wrench size={14} />
}

const AcpThinkingDisclosure = memo(function AcpThinkingDisclosure({
  virtualKey,
  item,
  active,
  projectCwd,
  onOpenFile,
}: {
  readonly virtualKey: string
  readonly item: AcpThoughtItem
  readonly active: boolean
  readonly projectCwd: string
  readonly onOpenFile?: AcpOpenFileHandler | undefined
}) {
  const [open, setOpen] = useState(false)
  const preview = extractThinkingPreview(item.text, active)

  return (
    <li
      className={convStyles.eventRow}
      data-virtual-key={virtualKey}
      data-row-status={active ? undefined : 'settled'}
    >
      <details
        className={convStyles.thinking}
        data-active={String(active)}
        data-thinking-disclosure="true"
        onToggle={event => {
          setOpen(event.currentTarget.open)
        }}
      >
        <summary title={preview}>
          <span className={convStyles.disclosureLeading} aria-hidden="true">
            {active ? <PixelMatrix variant="star" /> : <Sparkles size={14} />}
          </span>
          <span className={convStyles.thinkingLabel}>Think</span>
          <span className={convStyles.disclosureSeparator} aria-hidden="true" />
          <span className={convStyles.thinkingPreview} data-thinking-preview="">
            {preview || '正在思考…'}
          </span>
          <ChevronRight className={convStyles.trailingChevron} size={13} aria-hidden="true" />
        </summary>
        {open && (
          <div className={convStyles.thinkingBody}>
            <MessageMarkdown
              text={item.text}
              projectCwd={projectCwd}
              streaming={active}
              onOpenFile={onOpenFile}
            />
          </div>
        )}
      </details>
    </li>
  )
})

function resolveToolState(isRunning: boolean, isFailed: boolean): 'running' | 'error' | 'done' {
  if (isRunning) return 'running'
  if (isFailed) return 'error'
  return 'done'
}

const AcpToolDisclosure = memo(function AcpToolDisclosure({
  virtualKey,
  item,
  projectCwd,
  onOpenFile,
}: {
  readonly virtualKey: string
  readonly item: AcpToolItem
  readonly projectCwd: string
  readonly onOpenFile?: AcpOpenFileHandler | undefined
}) {
  // 默认折叠工具详情与代码变更，避免连续改文件时自动展开多层嵌套滚动容器导致滚轮卡顿。
  const [open, setOpen] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const model = useMemo(
    () => buildAcpToolViewModel(item, projectCwd, { includeDetails: open }),
    [item, open, projectCwd],
  )
  const state = resolveToolState(model.isRunning, model.isError)
  const hideSummary = open && shouldHideExpandedToolSummary(model)

  return (
    <li
      className={convStyles.eventRow}
      data-virtual-key={virtualKey}
      data-row-status={model.isRunning ? 'active' : 'settled'}
    >
      <details
        className={`${convStyles.eventDisclosure} ${convStyles.toolDisclosure}`}
        data-state={state}
        data-error={model.isError || undefined}
        data-tool-disclosure="true"
        open={open}
        onToggle={event => {
          setOpen(event.currentTarget.open)
        }}
      >
        <summary
          title={model.summary}
          onClick={event => {
            if (event.defaultPrevented) return
            // 受控 <details open={open}> 必须阻止浏览器默认再次翻转 open，否则展开后会被原生行为立刻折回。
            event.preventDefault()
            setOpen(current => !current)
          }}
        >
          <span className={convStyles.disclosureLeading} aria-hidden="true">
            <AcpToolIcon
              category={model.category}
              isRunning={model.isRunning}
              isFailed={model.isError}
            />
          </span>
          <span className={convStyles.disclosureTitle}>{model.label}</span>
          {hideSummary ? (
            <span className={toolCardStyles.headerSpacer} aria-hidden="true" />
          ) : (
            <>
              <span className={convStyles.disclosureSeparator} aria-hidden="true" />
              <span className={convStyles.disclosureSummary}>
                <AnimatedSummary text={model.summary} active={model.isRunning} />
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
          {open && (
            <ToolCardHeaderActions
              model={model}
              showRaw={showRaw}
              onToggleRaw={() => setShowRaw(value => !value)}
            />
          )}
          <ChevronRight className={convStyles.trailingChevron} size={13} aria-hidden="true" />
        </summary>
        {open && (
          <ToolCardBody
            model={model}
            onOpenFile={onOpenFile}
            showRaw={showRaw}
            onToggleRaw={() => setShowRaw(value => !value)}
            headerActionsInSummary
          />
        )}
      </details>
    </li>
  )
})

/** ACP 运行中底部活动状态行；上方已有活跃思考或工具步骤时隐藏重复动画，只保留轻量俏皮话与计时。 */
export function AcpTurnActivity({
  running,
  waitingPermission,
  hasActiveStep = false,
  visible,
}: {
  readonly running: boolean
  readonly waitingPermission: boolean
  readonly hasActiveStep?: boolean
  readonly visible: boolean
}) {
  const quip = useRotatingLoadingQuip(running && visible && !waitingPermission)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)

  useEffect(() => {
    if (!running) {
      setElapsedSeconds(0)
      return
    }
    const startedAt = Date.now()
    setElapsedSeconds(0)
    if (!visible) return
    const tick = () => {
      if (document.hidden) return
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1_000))
    }
    const timer = window.setInterval(tick, 1_000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [running, visible])

  if (!running) return null
  const label = waitingPermission ? '等待权限确认…' : quip
  const subtle = hasActiveStep && !waitingPermission
  return (
    <li
      className={
        subtle ? `${convStyles.eventRow} ${convStyles.replyActivityRow}` : convStyles.eventRow
      }
    >
      <span
        className={convStyles.replyActivity}
        data-subtle={subtle ? 'true' : undefined}
        role="status"
        aria-live="polite"
      >
        {!subtle && <PixelMatrix />}
        <span className="visually-hidden">{label}</span>
        <CrossfadeText text={label} className={convStyles.replyText} dataLoadingQuip />
        {elapsedSeconds >= 1 && <span className="acp-elapsed">· 已工作 {elapsedSeconds} 秒</span>}
      </span>
    </li>
  )
}

const AcpUserRow = memo(function AcpUserRow({
  virtualKey,
  item,
}: {
  readonly virtualKey: string
  readonly item: AcpUserItem
}) {
  const images = item.images ?? []
  return (
    <li className={`${convStyles.message} ${convStyles.user}`} data-virtual-key={virtualKey}>
      <div className={convStyles.messageBody} data-glass-host="">
        <GlassBubbleLayer />
        {images.length > 0 && (
          <div
            className={`acp-user-images${images.length > 1 ? ' acp-user-images--grid' : ''}`}
            aria-label="用户发送的图片"
          >
            {images.map((image, index) => (
              <img
                key={`${image.name}:${String(index)}`}
                className="acp-user-image"
                src={`data:${image.mediaType};base64,${image.base64}`}
                alt={image.name}
              />
            ))}
          </div>
        )}
        {item.text.length > 0 && (
          <div className={`${convStyles.messageText} acp-user-text`}>{item.text}</div>
        )}
      </div>
    </li>
  )
})

const AcpAssistantRow = memo(function AcpAssistantRow({
  virtualKey,
  item,
  streaming,
  projectCwd,
  onOpenFile,
}: {
  readonly virtualKey: string
  readonly item: AcpAssistantItem
  readonly streaming: boolean
  readonly projectCwd: string
  readonly onOpenFile?: AcpOpenFileHandler | undefined
}) {
  return (
    <li
      className={`${convStyles.message} ${convStyles.assistant}`}
      data-virtual-key={virtualKey}
      data-message-status={streaming ? 'streaming' : 'settled'}
    >
      <div className={convStyles.messageBody}>
        <MessageMarkdown
          text={item.text}
          projectCwd={projectCwd}
          streaming={streaming}
          showCursor={streaming}
          onOpenFile={onOpenFile}
        />
      </div>
    </li>
  )
})

const AcpPlanRow = memo(function AcpPlanRow({
  virtualKey,
  item,
}: {
  readonly virtualKey: string
  readonly item: AcpPlanItem
}) {
  return (
    <li className={convStyles.eventRow} data-virtual-key={virtualKey} data-row-status="settled">
      <section className="acp-plan-card" aria-label="执行计划">
        <header className="acp-plan-card__head">
          <ListChecks size={14} aria-hidden="true" />
          <strong>执行计划</strong>
        </header>
        <ul className="acp-plan-card__list">
          {item.entries.map((entry, index) => (
            <li key={`${entry.content}:${index}`} data-status={entry.status}>
              <span>{entry.content}</span>
              <small>{planStatusLabel(entry.status)}</small>
            </li>
          ))}
        </ul>
      </section>
    </li>
  )
})

const AcpNoticeRow = memo(function AcpNoticeRow({
  virtualKey,
  item,
  sessionId,
  profileId,
}: {
  readonly virtualKey: string
  readonly item: AcpNoticeItem
  readonly sessionId?: string | null | undefined
  readonly profileId?: string | null | undefined
}) {
  const needsAuth =
    item.authRequired === true || (item.tone === 'error' && isAcpAuthErrorMessage(item.text))
  if (needsAuth) {
    return (
      <li className={convStyles.eventRow} data-virtual-key={virtualKey} data-row-status="settled">
        <AcpAuthNoticeCard
          text={item.text}
          createdAt={item.createdAt}
          sessionId={sessionId}
          profileId={profileId}
        />
      </li>
    )
  }
  return (
    <li className={convStyles.eventRow} data-virtual-key={virtualKey} data-row-status="settled">
      <div
        className={
          item.tone === 'error' ? 'acp-notice acp-notice--error' : 'acp-notice acp-notice--info'
        }
      >
        {item.text}
      </div>
    </li>
  )
})

/** 渲染单条展平后的 ACP 列表行。 */
export function renderFlatAcpRow(input: {
  readonly row: FlatAcpRow
  readonly sessionId?: string | null | undefined
  readonly profileId?: string | null | undefined
  readonly projectCwd: string
  readonly running: boolean
  readonly onToggleTurn: (turnKey: string) => void
  readonly onToggleExplore: (groupKey: string) => void
  readonly onOpenFile?: AcpOpenFileHandler | undefined
}): ReactNode {
  const {
    row,
    sessionId,
    profileId,
    projectCwd,
    running,
    onToggleTurn,
    onToggleExplore,
    onOpenFile,
  } = input
  if (row.kind === 'turn-toggle') {
    return (
      <li
        key={row.key}
        className={convStyles.eventRow}
        data-virtual-key={row.key}
        data-row-status="settled"
      >
        <button
          type="button"
          className={convStyles.processToggle}
          aria-expanded={row.expanded}
          data-acp-turn-process={row.turnKey}
          onClick={() => onToggleTurn(row.turnKey)}
        >
          {row.label}
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </li>
    )
  }
  if (row.kind === 'explore-toggle') {
    return (
      <li
        key={row.key}
        className={convStyles.eventRow}
        data-virtual-key={row.key}
        data-row-status="settled"
      >
        <button
          type="button"
          className={convStyles.processToggle}
          aria-expanded={row.expanded}
          data-explore-group="true"
          onClick={() => onToggleExplore(row.groupKey)}
        >
          <Search size={13} aria-hidden="true" />
          <span>{row.label}</span>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </li>
    )
  }
  const { item } = row
  if (item.kind === 'user') return <AcpUserRow key={row.key} virtualKey={row.key} item={item} />
  if (item.kind === 'thought') {
    return (
      <AcpThinkingDisclosure
        key={row.key}
        virtualKey={row.key}
        item={item}
        active={item.streaming === true && running}
        projectCwd={projectCwd}
        onOpenFile={onOpenFile}
      />
    )
  }
  if (item.kind === 'assistant') {
    return (
      <AcpAssistantRow
        key={row.key}
        virtualKey={row.key}
        item={item}
        streaming={item.streaming && running}
        projectCwd={projectCwd}
        onOpenFile={onOpenFile}
      />
    )
  }
  if (item.kind === 'tool') {
    return (
      <AcpToolDisclosure
        key={row.key}
        virtualKey={row.key}
        item={item}
        projectCwd={projectCwd}
        onOpenFile={onOpenFile}
      />
    )
  }
  if (item.kind === 'plan') return <AcpPlanRow key={row.key} virtualKey={row.key} item={item} />
  return (
    <AcpNoticeRow
      key={row.key}
      virtualKey={row.key}
      item={item}
      sessionId={sessionId}
      profileId={profileId}
    />
  )
}
