/**
 * ACP 待发消息队列与原生 `QueueDock` 视图模型转换器：
 * 将轻量 `AcpQueuedPromptItem` 列表映射为 `DesktopQueueSnapshot`，零重复复用同一套队列组件与无障碍交互。
 * 运行在 renderer；纯转换函数，无副作用。
 */
import {
  EMPTY_DESKTOP_QUEUE_SNAPSHOT,
  type DesktopQueueSnapshot,
  type DesktopSessionQueueAction,
} from '../../../../shared/session-live.ts'
import type { AcpQueueAction, AcpQueuedPromptItem } from './acp-types.ts'

const MAX_PREVIEW_CHARS = 140

function formatAttachmentPrefix(
  imageCount: number,
  fileCount: number,
  folderCount: number,
): string {
  const tags: string[] = []
  if (imageCount > 0) tags.push(`${String(imageCount)} 张图片`)
  if (fileCount > 0) tags.push(`${String(fileCount)} 个文件`)
  if (folderCount > 0) tags.push(`${String(folderCount)} 个文件夹`)
  return tags.length > 0 ? `[${tags.join(' · ')}] ` : ''
}

function formatQueuedPreview(item: AcpQueuedPromptItem): {
  readonly preview: string
  readonly truncated: boolean
} {
  const normalized = item.text.replace(/\s+/gu, ' ').trim()
  const fileCount = item.fileCount ?? 0
  const folderCount = item.folderCount ?? 0
  const prefix = formatAttachmentPrefix(item.imageCount, fileCount, folderCount)
  let fallback = '附件消息'
  if (item.imageCount > 0 && fileCount === 0 && folderCount === 0) fallback = '图片消息'
  else if (fileCount > 0 && item.imageCount === 0 && folderCount === 0) fallback = '文件消息'
  else if (folderCount > 0 && item.imageCount === 0 && fileCount === 0) fallback = '文件夹消息'
  const combined = `${prefix}${normalized || fallback}`
  if (combined.length <= MAX_PREVIEW_CHARS) {
    return { preview: combined, truncated: false }
  }
  return { preview: combined.slice(0, MAX_PREVIEW_CHARS), truncated: true }
}

/** 将 ACP 活动会话排队条目转换为 `QueueDock` 使用的标准队列快照。 */
export function buildAcpDesktopQueueSnapshot(
  items: readonly AcpQueuedPromptItem[],
): DesktopQueueSnapshot {
  if (items.length === 0) return EMPTY_DESKTOP_QUEUE_SNAPSHOT
  return {
    totalCount: items.length,
    omittedCount: 0,
    truncated: false,
    items: items.map(item => {
      const { preview, truncated } = formatQueuedPreview(item)
      const hasAttachments =
        item.imageCount > 0 || (item.fileCount ?? 0) > 0 || (item.folderCount ?? 0) > 0
      return {
        id: item.id,
        placement: 'queued' as const,
        preview,
        previewTruncated: truncated,
        recallable: true,
        recallText: item.text,
        edit: item.editable
          ? { kind: 'editable-text' as const, text: item.text }
          : {
              kind: 'read-only' as const,
              reason: hasAttachments ? ('non-text' as const) : ('text-too-large' as const),
            },
      }
    }),
  }
}

/** 将原生 `QueueDock` 发出的编辑/移除/插队/调序动作转换为 ACP Remote 参数。 */
export function toAcpQueueActionPayload(action: DesktopSessionQueueAction): {
  readonly action: AcpQueueAction
  readonly text?: string
  readonly targetIndex?: number
} | null {
  if (action.kind === 'remove') return { action: 'remove' }
  if (action.kind === 'steer') return { action: 'steer' }
  if (action.kind === 'reorder') {
    if (!Number.isSafeInteger(action.targetIndex) || action.targetIndex < 0) return null
    return { action: 'reorder', targetIndex: action.targetIndex }
  }
  if (action.kind === 'edit') {
    const first = action.content[0]
    const text = first?.type === 'text' ? first.text.trim() : ''
    return text ? { action: 'edit', text } : null
  }
  return null
}
