/**
 * ACP 时间轴单条工具调用折叠卡片：运行在 renderer。
 * 复用统一语义工具视图模型，并在终端类工具条右侧挂载独立的「在终端标签页查看」观测入口。
 */
import {
  AlertCircle,
  ChevronRight,
  Database,
  ExternalLink,
  FileCode2,
  FileText,
  Globe,
  Monitor,
  Search,
  TerminalSquare,
  Wrench,
} from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { useOptionalCommandWatch } from '../command-watch/CommandWatchProvider.tsx'
import { AnimatedSummary } from '../conversation/AnimatedSummary.tsx'
import convStyles from '../conversation/ConversationView.module.css'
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
import type { AcpTimelineItem } from './acp-types.ts'

type AcpToolItem = Extract<AcpTimelineItem, { kind: 'tool' }>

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

function resolveToolState(isRunning: boolean, isFailed: boolean): 'running' | 'error' | 'done' {
  if (isRunning) return 'running'
  if (isFailed) return 'error'
  return 'done'
}

/** 渲染单个 ACP 工具调用的可折叠语义卡片。 */
export const AcpToolDisclosure = memo(function AcpToolDisclosure({
  virtualKey,
  turn,
  item,
  sessionId,
  projectId,
  projectCwd,
  onOpenFile,
}: {
  readonly virtualKey: string
  readonly turn?: number | undefined
  readonly item: AcpToolItem
  readonly sessionId?: string | null | undefined
  readonly projectId?: string | null | undefined
  readonly projectCwd: string
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
}) {
  // 默认折叠工具详情与代码变更，避免连续改文件时自动展开多层嵌套滚动容器导致滚轮卡顿。
  const [open, setOpen] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const commandWatch = useOptionalCommandWatch()
  const model = useMemo(
    () => buildAcpToolViewModel(item, projectCwd, { includeDetails: open }),
    [item, open, projectCwd],
  )
  const state = resolveToolState(model.isRunning, model.isError)
  const hideSummary = open && shouldHideExpandedToolSummary(model)
  const handleOpenInTerminal =
    model.category === 'terminal' && commandWatch !== null
      ? () => {
          const fullModel = open
            ? model
            : buildAcpToolViewModel(item, projectCwd, { includeDetails: true })
          let fallbackStatus: 'running' | 'failed' | 'completed' = 'completed'
          if (fullModel.isRunning) fallbackStatus = 'running'
          else if (fullModel.isError) fallbackStatus = 'failed'
          commandWatch.openWatchTab({
            source: 'acp',
            projectId: projectId && projectId !== 'unassigned' ? projectId : undefined,
            acpSessionId: sessionId ?? undefined,
            callId: item.toolCallId,
            command: fullModel.command ?? fullModel.summary,
            cwd: fullModel.commandCwd ?? projectCwd,
            fallbackOutput: fullModel.outputText,
            fallbackStatus,
            startedAt: item.updatedAt,
            finishedAt: fullModel.isRunning ? undefined : item.updatedAt,
          })
        }
      : undefined

  return (
    <li
      className={convStyles.eventRow}
      data-virtual-key={virtualKey}
      data-conversation-turn={turn}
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
          {open && (
            <ToolCardHeaderActions
              model={model}
              showRaw={showRaw}
              onToggleRaw={() => setShowRaw(value => !value)}
              onOpenInTerminal={handleOpenInTerminal}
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
