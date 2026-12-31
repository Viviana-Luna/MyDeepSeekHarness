/**
 * ACP 时间轴单行渲染组件集合与扁平化行构造器：将分组后的 `AcpDisplayEntry` 展开为
 * 与 `<li>` 一一对应的扁平虚拟行，并复用宿主原生样式、语义工具卡片与思考过程折叠器。
 * 运行在 renderer；仅维护单行展开态与运行中计时器，卸载时自动清理。
 */
import { ChevronRight, FileText, Folder, Search, Sparkles } from 'lucide-react'
import { memo, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { ImagePreviewLightbox } from '../../shared/ui/ImagePreviewLightbox.tsx'
import { ChatMediaGallery, type ChatMediaSource } from '../conversation/ChatInlineImage.tsx'
import convStyles from '../conversation/ConversationView.module.css'
import { MessageMarkdown } from '../conversation/MessageMarkdown.tsx'
import { PixelMatrix } from '../conversation/PixelMatrix.tsx'
import { extractThinkingPreview } from '../conversation/tool-summary.ts'
import { AcpNoticeRow } from './AcpNoticeRow.tsx'
import { AcpPlanRow, estimateAcpPlanHeight } from './AcpPlanCard.tsx'
import { AcpToolDisclosure } from './AcpToolDisclosure.tsx'
import type { AcpDisplayEntry } from './acp-turn-grouping.ts'
import { isAcpAuthErrorMessage, type AcpMediaRef, type AcpTimelineItem } from './acp-types.ts'
import { formatAcpAttachmentSize } from './useAcpComposerAttachments.ts'

type AcpUserItem = Extract<AcpTimelineItem, { kind: 'user' }>
type AcpAssistantItem = Extract<AcpTimelineItem, { kind: 'assistant' }>
type AcpThoughtItem = Extract<AcpTimelineItem, { kind: 'thought' }>

/** ACP 对话内点击项目文件引用的打开回调。 */
export type AcpOpenFileHandler = (relativePath: string, line?: number) => void | Promise<void>

/** 展平后的 ACP 虚拟列表单行描述，与 `<ol>` 内的直接 `<li>` 一一对应。 */
export type FlatAcpRow =
  | {
      readonly kind: 'item'
      readonly key: string
      readonly item: AcpTimelineItem
      readonly turnFiles?: readonly string[] | undefined
      readonly deliverableImages?: readonly AcpMediaRef[] | undefined
    }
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

/** 估算单条扁平 ACP 行的初始像素高度，供动态虚拟列表首次挂载前计算总偏移。 */
export function estimateAcpRowHeight(row: FlatAcpRow): number {
  if (row.kind !== 'item') return 36
  const { item } = row
  if (item.kind === 'user') {
    const imageHeight = (item.images?.length ?? 0) > 0 ? 140 : 0
    const fileHeight = (item.files?.length ?? 0) * 44 + (item.folders?.length ?? 0) * 44
    return 56 + Math.min(220, Math.ceil(item.text.length / 60) * 24) + imageHeight + fileHeight
  }
  if (item.kind === 'assistant') {
    const mediaCount = (item.images?.length ?? 0) + (row.deliverableImages?.length ?? 0)
    const imageHeight = mediaCount > 0 ? 220 : 0
    return 64 + Math.min(480, Math.ceil(item.text.length / 70) * 24) + imageHeight
  }
  if (item.kind === 'plan') return estimateAcpPlanHeight(item)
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
      out.push({
        kind: 'item',
        key: entry.key,
        item: entry.item,
        ...(entry.turnFiles ? { turnFiles: entry.turnFiles } : {}),
        ...(entry.deliverableImages ? { deliverableImages: entry.deliverableImages } : {}),
      })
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

const AcpThinkingDisclosure = memo(function AcpThinkingDisclosure({
  virtualKey,
  turn,
  item,
  active,
  projectCwd,
  onOpenFile,
}: {
  readonly virtualKey: string
  readonly turn?: number | undefined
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
      data-conversation-turn={turn}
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

export { AcpTurnActivity } from './AcpTurnActivity.tsx'

const AcpUserRow = memo(function AcpUserRow({
  virtualKey,
  turn,
  item,
  onContextMenu,
  onSendImageToComposer,
}: {
  readonly virtualKey: string
  readonly turn?: number | undefined
  readonly item: AcpUserItem
  readonly onContextMenu?:
    ((event: MouseEvent<HTMLLIElement>, markdown: string) => void) | undefined
  readonly onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}) {
  const images = item.images ?? []
  const files = item.files ?? []
  const folders = item.folders ?? []
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const previewItems = useMemo(
    () =>
      images.map(image => ({
        src: `data:${image.mediaType};base64,${image.base64}`,
        name: image.name,
        meta: formatAcpAttachmentSize(image.bytes),
        mediaType: image.mediaType,
        base64: image.base64,
        bytes: image.bytes,
      })),
    [images],
  )
  return (
    <li
      className={`${convStyles.message} ${convStyles.user}`}
      data-virtual-key={virtualKey}
      data-conversation-turn={turn}
      onContextMenu={onContextMenu ? event => onContextMenu(event, item.text) : undefined}
    >
      <div className={convStyles.messageBody}>
        {images.length > 0 && (
          <div
            className={`acp-user-images${images.length > 1 ? ' acp-user-images--grid' : ''}`}
            aria-label="用户发送的图片"
          >
            {images.map((image, index) => (
              <button
                key={`${image.name}:${String(index)}`}
                type="button"
                className="acp-user-image-trigger"
                aria-label={`放大查看图片 ${image.name}`}
                title={`${image.name} · 点击放大查看`}
                onClick={() => setPreviewIndex(index)}
              >
                <img
                  className="acp-user-image"
                  src={`data:${image.mediaType};base64,${image.base64}`}
                  alt={image.name}
                />
              </button>
            ))}
          </div>
        )}
        {(files.length > 0 || folders.length > 0) && (
          <div
            className="acp-user-files"
            aria-label={files.length > 0 ? '用户发送的文件' : '用户发送的文件夹'}
          >
            {folders.map((folder, index) => (
              <div
                className="message-file-attachment"
                key={`folder:${folder.name}:${String(index)}`}
                title={`${folder.name} · ${String(folder.entryCount)} 项${folder.truncated ? '+' : ''}`}
              >
                <Folder size={16} aria-hidden="true" />
                <span>{folder.name}</span>
                <small>
                  {String(folder.entryCount)} 项{folder.truncated ? '+' : ''}
                </small>
              </div>
            ))}
            {files.map((file, index) => (
              <div
                className="message-file-attachment"
                key={`${file.attachmentId}:${String(index)}`}
                title={`${file.name} · ${formatAcpAttachmentSize(file.bytes)}`}
              >
                <FileText size={16} aria-hidden="true" />
                <span>{file.name}</span>
                <small>{formatAcpAttachmentSize(file.bytes)}</small>
              </div>
            ))}
          </div>
        )}
        {item.text.length > 0 && (
          <div className={`${convStyles.messageText} acp-user-text`}>{item.text}</div>
        )}
      </div>
      <ImagePreviewLightbox
        items={previewItems}
        index={previewIndex}
        onClose={() => setPreviewIndex(null)}
        onSendToComposer={onSendImageToComposer}
      />
    </li>
  )
})

function mergeAssistantMediaSources(
  item: AcpAssistantItem,
  deliverableImages: readonly AcpMediaRef[] | undefined,
  projectCwd: string,
): ChatMediaSource[] {
  const combined: AcpMediaRef[] = []
  for (const ref of [...(item.images ?? []), ...(deliverableImages ?? [])]) {
    const duplicate = combined.some(
      existing =>
        (ref.attachmentId !== undefined && existing.attachmentId === ref.attachmentId) ||
        (ref.sourcePath !== undefined && existing.sourcePath === ref.sourcePath),
    )
    if (!duplicate) combined.push(ref)
  }
  return combined.map((ref, idx) => ({
    key: ref.attachmentId ?? ref.sourcePath ?? `${item.id}:media:${String(idx)}`,
    name: ref.name,
    ...(ref.attachmentId
      ? { acpAttachment: { attachmentId: ref.attachmentId, name: ref.name } }
      : {}),
    ...(ref.sourcePath ? { filePath: ref.sourcePath } : {}),
    projectCwd,
    bytes: ref.bytes,
  }))
}

const AcpAssistantRow = memo(function AcpAssistantRow({
  virtualKey,
  turn,
  item,
  streaming,
  projectCwd,
  turnFiles,
  deliverableImages,
  onOpenFile,
  onSendImageToComposer,
  onContextMenu,
}: {
  readonly virtualKey: string
  readonly turn?: number | undefined
  readonly item: AcpAssistantItem
  readonly streaming: boolean
  readonly projectCwd: string
  readonly turnFiles?: readonly string[] | undefined
  readonly deliverableImages?: readonly AcpMediaRef[] | undefined
  readonly onOpenFile?: AcpOpenFileHandler | undefined
  readonly onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
  readonly onContextMenu?:
    ((event: MouseEvent<HTMLLIElement>, markdown: string) => void) | undefined
}) {
  const mediaSources = useMemo(
    () => mergeAssistantMediaSources(item, deliverableImages, projectCwd),
    [deliverableImages, item, projectCwd],
  )
  const hasText = item.text.trim().length > 0 || streaming
  return (
    <li
      className={`${convStyles.message} ${convStyles.assistant}`}
      data-virtual-key={virtualKey}
      data-conversation-turn={turn}
      data-message-status={streaming ? 'streaming' : 'settled'}
      onContextMenu={onContextMenu ? event => onContextMenu(event, item.text) : undefined}
    >
      <div className={convStyles.messageBody}>
        {hasText && (
          <MessageMarkdown
            text={item.text}
            projectCwd={projectCwd}
            files={turnFiles}
            streaming={streaming}
            showCursor={streaming}
            onOpenFile={onOpenFile}
            onSendImageToComposer={onSendImageToComposer}
          />
        )}
        {mediaSources.length > 0 && (
          <ChatMediaGallery
            sources={mediaSources}
            label="助手回复图片"
            onSendToComposer={onSendImageToComposer}
          />
        )}
      </div>
    </li>
  )
})

function renderAcpToggleRow(input: {
  readonly row: Extract<FlatAcpRow, { kind: 'turn-toggle' | 'explore-toggle' }>
  readonly turn?: number | undefined
  readonly onToggleTurn: (turnKey: string) => void
  readonly onToggleExplore: (groupKey: string) => void
}): ReactNode {
  const { row, turn, onToggleTurn, onToggleExplore } = input
  if (row.kind === 'turn-toggle') {
    return (
      <li
        key={row.key}
        className={convStyles.eventRow}
        data-virtual-key={row.key}
        data-conversation-turn={turn}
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
  return (
    <li
      key={row.key}
      className={convStyles.eventRow}
      data-virtual-key={row.key}
      data-conversation-turn={turn}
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

/** 渲染单条展平后的 ACP 列表行。 */
export function renderFlatAcpRow(input: {
  readonly row: FlatAcpRow
  readonly turn?: number | undefined
  readonly sessionId?: string | null | undefined
  readonly profileId?: string | null | undefined
  readonly engineName?: string | undefined
  readonly parentModelLabel?: string | null | undefined
  readonly projectId?: string | null | undefined
  readonly projectCwd: string
  readonly running: boolean
  readonly onToggleTurn: (turnKey: string) => void
  readonly onToggleExplore: (groupKey: string) => void
  readonly collapsedPlanIds?: ReadonlySet<string> | undefined
  readonly onTogglePlan?: ((planId: string) => void) | undefined
  readonly onOpenFile?: AcpOpenFileHandler | undefined
  readonly onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
  readonly onMessageContextMenu?:
    ((event: MouseEvent<HTMLLIElement>, markdown: string) => void) | undefined
  readonly canRetryError?: boolean | undefined
  readonly onRetryLastTurn?: (() => Promise<boolean> | void) | undefined
}): ReactNode {
  const {
    row,
    turn,
    sessionId,
    profileId,
    engineName,
    parentModelLabel,
    projectId,
    projectCwd,
    running,
    onToggleTurn,
    onToggleExplore,
    collapsedPlanIds,
    onTogglePlan,
    onOpenFile,
    onSendImageToComposer,
    onMessageContextMenu,
    canRetryError,
    onRetryLastTurn,
  } = input
  if (row.kind !== 'item') {
    return renderAcpToggleRow({ row, turn, onToggleTurn, onToggleExplore })
  }
  const { item } = row
  if (item.kind === 'user') {
    return (
      <AcpUserRow
        key={row.key}
        virtualKey={row.key}
        turn={turn}
        item={item}
        onContextMenu={onMessageContextMenu}
        onSendImageToComposer={onSendImageToComposer}
      />
    )
  }
  if (item.kind === 'thought') {
    return (
      <AcpThinkingDisclosure
        key={row.key}
        virtualKey={row.key}
        turn={turn}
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
        turn={turn}
        item={item}
        streaming={item.streaming && running}
        projectCwd={projectCwd}
        turnFiles={row.turnFiles}
        deliverableImages={row.deliverableImages}
        onOpenFile={onOpenFile}
        onSendImageToComposer={onSendImageToComposer}
        onContextMenu={onMessageContextMenu}
      />
    )
  }
  if (item.kind === 'tool') {
    return (
      <AcpToolDisclosure
        key={row.key}
        virtualKey={row.key}
        turn={turn}
        item={item}
        sessionId={sessionId}
        engineName={engineName}
        parentModelLabel={parentModelLabel}
        projectId={projectId}
        projectCwd={projectCwd}
        onOpenFile={onOpenFile}
        onSendImageToComposer={onSendImageToComposer}
      />
    )
  }
  if (item.kind === 'plan') {
    return (
      <AcpPlanRow
        key={row.key}
        virtualKey={row.key}
        turn={turn}
        item={item}
        projectCwd={projectCwd}
        collapsed={collapsedPlanIds ? collapsedPlanIds.has(item.id) : undefined}
        onTogglePlan={onTogglePlan}
        onOpenFile={onOpenFile}
      />
    )
  }
  return (
    <AcpNoticeRow
      key={row.key}
      virtualKey={row.key}
      turn={turn}
      item={item}
      sessionId={sessionId}
      profileId={profileId}
      canRetryError={canRetryError}
      onRetryLastTurn={onRetryLastTurn}
    />
  )
}
