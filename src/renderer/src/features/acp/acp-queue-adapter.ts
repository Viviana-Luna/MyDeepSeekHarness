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

function formatQueuedPreview(item: AcpQueuedPromptItem): {
  readonly preview: string
  readonly truncated: boolean
} {
  const normalized = item.text.replace(/\s+/gu, ' ').trim()
  const prefix = item.imageCount > 0 ? `[${String(item.imageCount)} 张图片] ` : ''
  const combined = `${prefix}${normalized || '图片消息'}`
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
              reason: item.imageCount > 0 ? ('non-text' as const) : ('text-too-large' as const),
            },
      }
    }),
  }
}

/** 将原生 `QueueDock` 发出的编辑/移除/插队动作转换为 ACP Remote 参数。 */
export function toAcpQueueActionPayload(action: DesktopSessionQueueAction): {
  readonly action: AcpQueueAction
  readonly text?: string
} | null {
  if (action.kind === 'remove') return { action: 'remove' }
  if (action.kind === 'steer') return { action: 'steer' }
  if (action.kind === 'edit') {
    const first = action.content[0]
    const text = first?.type === 'text' ? first.text.trim() : ''
    return text ? { action: 'edit', text } : null
  }
  return null
}
