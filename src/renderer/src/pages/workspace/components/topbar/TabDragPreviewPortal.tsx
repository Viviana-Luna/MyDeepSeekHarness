/**
 * 顶部工作标签拖出分屏浮层 Portal：在 `document.body` 顶层渲染左右分屏/互换投放区高亮
 * 与跟随光标移动的页面预览卡片。
 * 运行在 renderer；纯展示组件，不包含额外状态或全局事件监听。
 */
import { createPortal } from 'react-dom'
import type { RefObject } from 'react'
import type {
  WorkSplitGroup,
  WorkTab,
} from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import type { TabDragPreviewState, TabSplitDropZone } from './useTabDragSplit.ts'

/** `TabDragPreviewPortal` 组件属性。 */
export interface TabDragPreviewPortalProps {
  readonly dragPreview: TabDragPreviewState | null
  readonly dropZone: TabSplitDropZone | null
  readonly dropInvalid: boolean
  readonly displayedSplit: WorkSplitGroup | undefined
  readonly previewCardRef: RefObject<HTMLDivElement | null>
  readonly previewContentRef: RefObject<HTMLDivElement | null>
  readonly hasPreviewSnapshot: boolean
}

const TAB_KIND_LABELS: Readonly<Record<WorkTab['kind'], string>> = {
  session: '聊天',
  trajectory: '轨迹',
  terminal: '终端',
  'command-watch': '命令观察',
  'subagent-watch': '子代理观察',
  ssh: 'SSH',
  browser: '网页',
  diff: 'Git 差异',
  file: '文件',
  acp: 'ACP',
}

function resolveSplitSlotHint(dropZone: TabSplitDropZone, slotSide: 'left' | 'right'): string {
  const isTargetSlot = dropZone.side === slotSide
  const sideText = slotSide === 'left' ? '左侧' : '右侧'
  if (dropZone.action === 'swap') {
    return isTargetSlot ? `松开交换到${sideText}` : `移到${sideText}`
  }
  return isTargetSlot ? `松开置于${sideText}` : `保留在${sideText}`
}

function resolveDragFooterText(options: {
  readonly dropInvalid: boolean
  readonly dropZone: TabSplitDropZone | null
  readonly isInDisplayedSplit: boolean
}): string {
  const { dropInvalid, dropZone, isInDisplayedSplit } = options
  if (dropInvalid) return '每组最多两个标签，松开后返回'
  if (dropZone?.action === 'swap') return '松开后交换左右位置'
  if (dropZone !== null) {
    return `松开后置于${dropZone.side === 'left' ? '左' : '右'}侧`
  }
  if (isInDisplayedSplit) return '拖到另一侧交换位置 · Esc 取消'
  return '拖到内容区分屏 · Esc 取消'
}

/** 渲染标签拖出分屏的预览卡片与左右分屏落点指示层。 */
export function TabDragPreviewPortal({
  dragPreview,
  dropZone,
  dropInvalid,
  displayedSplit,
  previewCardRef,
  previewContentRef,
  hasPreviewSnapshot,
}: TabDragPreviewPortalProps) {
  if (dragPreview === null) return null

  const isInDisplayedSplit = displayedSplit?.tabs.includes(dragPreview.tab.id) === true
  const footerText = resolveDragFooterText({ dropInvalid, dropZone, isInDisplayedSplit })

  return createPortal(
    <div className="tab-drag-layer" aria-hidden="true">
      {dropZone !== null && (
        <div
          className="tab-split-preview"
          style={{
            left: dropZone.left,
            top: dropZone.top,
            width: dropZone.width,
            height: dropZone.height,
            gridTemplateColumns: `${String(dropZone.leftWidth)}px minmax(0, 1fr)`,
          }}
          data-side={dropZone.side}
          data-drop-action={dropZone.action}
        >
          <div data-target={dropZone.side === 'left' || undefined}>
            <span>{resolveSplitSlotHint(dropZone, 'left')}</span>
          </div>
          <div data-target={dropZone.side === 'right' || undefined}>
            <span>{resolveSplitSlotHint(dropZone, 'right')}</span>
          </div>
        </div>
      )}
      <div
        className="tab-drag-card"
        ref={previewCardRef}
        data-preview-kind={dragPreview.tab.kind}
        data-drop-invalid={dropInvalid || undefined}
      >
        <header>
          <span>{TAB_KIND_LABELS[dragPreview.tab.kind]}</span>
          <strong>{dragPreview.tab.title}</strong>
        </header>
        <div className="tab-drag-snapshot" ref={previewContentRef}>
          {!hasPreviewSnapshot && (
            <div className="tab-drag-excerpt">
              <strong>{dragPreview.tab.title}</strong>
              <p>{dragPreview.excerpt}</p>
            </div>
          )}
        </div>
        <footer>{footerText}</footer>
      </div>
    </div>,
    document.body,
  )
}
