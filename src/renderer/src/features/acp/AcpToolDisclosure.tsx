/**
 * ACP 时间轴单条工具调用折叠卡片：运行在 renderer。
 * 复用统一语义工具视图模型，并在终端类工具条右侧挂载独立的「在终端标签页查看」观测入口。
 */
import {
  AlertCircle,
  Bot,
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
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { useOptionalCommandWatch } from '../command-watch/CommandWatchProvider.tsx'
import {
  normalizeAcpSubagentStatus,
  type UnifiedSubagentSummary,
} from '../subagent-watch/subagent-extractor.ts'
import { useOptionalSubagentWatch } from '../subagent-watch/SubagentWatchProvider.tsx'
import { AnimatedSummary } from '../conversation/AnimatedSummary.tsx'
import { ChatMediaGallery, type ChatMediaSource } from '../conversation/ChatInlineImage.tsx'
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
  if (category === 'subagent') return <Bot size={14} />
  return <Wrench size={14} />
}

function resolveToolState(isRunning: boolean, isFailed: boolean): 'running' | 'error' | 'done' {
  if (isRunning) return 'running'
  if (isFailed) return 'error'
  return 'done'
}

function buildToolImageSources(item: AcpToolItem, projectCwd: string): readonly ChatMediaSource[] {
  return (item.images ?? []).map((ref, idx) => ({
    key: ref.attachmentId ?? ref.sourcePath ?? `${item.id}:img:${String(idx)}`,
    name: ref.name,
    ...(ref.attachmentId
      ? { acpAttachment: { attachmentId: ref.attachmentId, name: ref.name } }
      : {}),
    ...(ref.sourcePath ? { filePath: ref.sourcePath } : {}),
    projectCwd,
    bytes: ref.bytes,
  }))
}

function openAcpToolInTerminal(input: {
  readonly commandWatch: NonNullable<ReturnType<typeof useOptionalCommandWatch>>
  readonly item: AcpToolItem
  readonly model: ReturnType<typeof buildAcpToolViewModel>
  readonly open: boolean
  readonly projectId?: string | null | undefined
  readonly sessionId?: string | null | undefined
  readonly projectCwd: string
}): void {
  const fullModel = input.open
    ? input.model
    : buildAcpToolViewModel(input.item, input.projectCwd, { includeDetails: true })
  let fallbackStatus: 'running' | 'failed' | 'completed' = 'completed'
  if (fullModel.isRunning) fallbackStatus = 'running'
  else if (fullModel.isError) fallbackStatus = 'failed'
  input.commandWatch.openWatchTab({
    source: 'acp',
    projectId: input.projectId && input.projectId !== 'unassigned' ? input.projectId : undefined,
    acpSessionId: input.sessionId ?? undefined,
    callId: input.item.toolCallId,
    ...(input.item.terminalId ? { terminalId: input.item.terminalId } : {}),
    command: fullModel.command ?? fullModel.summary,
    cwd: fullModel.commandCwd ?? input.projectCwd,
    fallbackOutput: fullModel.outputText,
    fallbackStatus,
    ...(fullModel.exitCode === undefined ? {} : { fallbackExitCode: fullModel.exitCode }),
    startedAt: input.item.startedAt ?? input.item.updatedAt,
    finishedAt: fullModel.isRunning ? undefined : input.item.updatedAt,
  })
}

function openAcpToolInSubagentWatch(input: {
  readonly subagentWatch: NonNullable<ReturnType<typeof useOptionalSubagentWatch>>
  readonly item: AcpToolItem
  readonly model: ReturnType<typeof buildAcpToolViewModel>
  readonly projectId?: string | null | undefined
  readonly sessionId?: string | null | undefined
  readonly engineName?: string | undefined
  readonly projectCwd: string
}): void {
  const meta = input.model.subagentMeta
  const status = normalizeAcpSubagentStatus(input.item.status)
  const startedAt = input.item.startedAt ?? input.item.updatedAt
  let endedAt: number | undefined
  if (status !== 'running') {
    endedAt =
      input.item.durationMs !== undefined ? startedAt + input.item.durationMs : input.item.updatedAt
  }
  const summary: UnifiedSubagentSummary = {
    id: `acp-tool:${input.sessionId ?? 'acp'}:${input.item.toolCallId}`,
    source: 'acp-tool',
    title: meta?.role ?? input.model.summary,
    ...(meta?.agentType ? { agentType: meta.agentType } : {}),
    modelLabel: meta?.modelLabel ?? '默认模型',
    engineLabel: `${input.engineName ?? 'ACP'} 子代理`,
    status,
    startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(meta?.prompt ? { prompt: meta.prompt } : {}),
    outputText: input.item.outputText,
    ...(meta?.workspaceMode ? { workspaceMode: meta.workspaceMode } : {}),
    ...(meta?.conversationId ? { conversationId: meta.conversationId } : {}),
    ...(input.sessionId ? { acpSessionId: input.sessionId } : {}),
    toolCallId: input.item.toolCallId,
    ...(input.projectId && input.projectId !== 'unassigned' ? { projectId: input.projectId } : {}),
    projectCwd: input.projectCwd,
  }
  input.subagentWatch.openSubagentTab({ summary })
}

function CollapsedExternalAction({
  label,
  title,
  onOpen,
}: {
  readonly label: string
  readonly title: string
  readonly onOpen: () => void
}) {
  return (
    <button
      type="button"
      className={toolCardStyles.miniButton}
      aria-label={label}
      title={title}
      onMouseDown={event => {
        event.stopPropagation()
      }}
      onClick={event => {
        event.preventDefault()
        event.stopPropagation()
        onOpen()
      }}
    >
      <ExternalLink size={12} aria-hidden="true" />
    </button>
  )
}

function AcpToolBadges({
  badges,
}: {
  readonly badges: ReturnType<typeof buildAcpToolViewModel>['badges']
}) {
  if (badges.length === 0) return null
  return (
    <span className={toolCardStyles.badges}>
      {badges.map((badge, index) => (
        <span
          key={`${badge.text}:${String(index)}`}
          className={toolCardStyles.badge}
          data-tone={badge.tone}
        >
          {badge.text}
        </span>
      ))}
    </span>
  )
}

function AcpToolExpandedBody({
  model,
  showRaw,
  toolImageSources,
  onOpenFile,
  onToggleRaw,
  onSendImageToComposer,
}: {
  readonly model: ReturnType<typeof buildAcpToolViewModel>
  readonly showRaw: boolean
  readonly toolImageSources: readonly ChatMediaSource[]
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
  readonly onToggleRaw: () => void
  readonly onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}) {
  return (
    <>
      <ToolCardBody
        model={model}
        onOpenFile={onOpenFile}
        showRaw={showRaw}
        onToggleRaw={onToggleRaw}
        headerActionsInSummary
      />
      {toolImageSources.length > 0 && (
        <div style={{ padding: '6px 12px 10px' }}>
          <ChatMediaGallery
            sources={toolImageSources}
            label="工具产出图片"
            onSendToComposer={onSendImageToComposer}
          />
        </div>
      )}
    </>
  )
}

/** 渲染单个 ACP 工具调用的可折叠语义卡片。 */
export const AcpToolDisclosure = memo(function AcpToolDisclosure({
  virtualKey,
  turn,
  item,
  sessionId,
  engineName,
  parentModelLabel,
  projectId,
  projectCwd,
  onOpenFile,
  onSendImageToComposer,
}: {
  readonly virtualKey: string
  readonly turn?: number | undefined
  readonly item: AcpToolItem
  readonly sessionId?: string | null | undefined
  readonly engineName?: string | undefined
  readonly parentModelLabel?: string | null | undefined
  readonly projectId?: string | null | undefined
  readonly projectCwd: string
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
  readonly onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}) {
  // 默认折叠工具详情与代码变更，避免连续改文件时自动展开多层嵌套滚动容器导致滚轮卡顿。
  const [open, setOpen] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const commandWatch = useOptionalCommandWatch()
  const subagentWatch = useOptionalSubagentWatch()
  const model = useMemo(
    () => buildAcpToolViewModel(item, projectCwd, { includeDetails: open, parentModelLabel }),
    [item, open, parentModelLabel, projectCwd],
  )
  const toolImageSources = useMemo(
    () => buildToolImageSources(item, projectCwd),
    [item, projectCwd],
  )
  const state = resolveToolState(model.isRunning, model.isError)
  const hideSummary = open && shouldHideExpandedToolSummary(model)
  const handleOpenInTerminal =
    model.category === 'terminal' && commandWatch !== null
      ? () =>
          openAcpToolInTerminal({
            commandWatch,
            item,
            model,
            open,
            projectId,
            sessionId,
            projectCwd,
          })
      : undefined
  const handleOpenSubagent =
    model.category === 'subagent' && subagentWatch !== null
      ? () =>
          openAcpToolInSubagentWatch({
            subagentWatch,
            item,
            model,
            projectId,
            sessionId,
            engineName,
            projectCwd,
          })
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
          <AcpToolBadges badges={model.badges} />
          {!open && handleOpenInTerminal !== undefined && (
            <CollapsedExternalAction
              label="在终端标签页查看"
              title="在终端标签页查看实时输出与状态"
              onOpen={handleOpenInTerminal}
            />
          )}
          {!open && handleOpenSubagent !== undefined && (
            <CollapsedExternalAction
              label="在子代理观察标签页查看"
              title="在顶栏打开子代理观察标签页查看模型与执行过程"
              onOpen={handleOpenSubagent}
            />
          )}
          {open && (
            <ToolCardHeaderActions
              model={model}
              showRaw={showRaw}
              onToggleRaw={() => setShowRaw(value => !value)}
              onOpenInTerminal={handleOpenInTerminal}
              onOpenSubagent={handleOpenSubagent}
            />
          )}
          <ChevronRight className={convStyles.trailingChevron} size={13} aria-hidden="true" />
        </summary>
        {open && (
          <AcpToolExpandedBody
            model={model}
            showRaw={showRaw}
            toolImageSources={toolImageSources}
            onOpenFile={onOpenFile}
            onToggleRaw={() => setShowRaw(value => !value)}
            onSendImageToComposer={onSendImageToComposer}
          />
        )}
      </details>
    </li>
  )
})
