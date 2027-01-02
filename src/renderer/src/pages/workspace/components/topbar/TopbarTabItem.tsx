/**
 * 顶部工作标签单条标签壳组件：渲染单个工作标签的类型图标、标题、分屏/未读标记、
 * 预览固定按钮与关闭按钮，并处理单标签快捷键及右键菜单触发。
 * 运行在 renderer；仅通过回调向上派发选择、固定、分屏与关闭动作，不持有额外外部资源。
 */
import {
  Bot,
  Columns2,
  FileCode2,
  Globe,
  ListTree,
  MessageSquare,
  Pin,
  TerminalSquare,
  X,
} from 'lucide-react'
import { useRef, type KeyboardEvent, type MouseEvent } from 'react'
import type { WorkTab } from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { SessionRunningIndicator } from '../../../../shared/ui/SessionRunningIndicator.tsx'

/** `TopbarTabItem` 单条标签组件属性。 */
export interface TopbarTabItemProps {
  readonly tab: WorkTab
  readonly index: number
  readonly selected: boolean
  readonly hasAnySelection: boolean
  readonly isSplitMember: boolean
  readonly pairedTabTitle: string | undefined
  readonly onContextMenu: (event: MouseEvent<HTMLDivElement>, tab: WorkTab) => void
  readonly onSplit: (tabId: string, side: 'left' | 'right') => void
  readonly onNavigateKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void
  readonly onClose: (tabId: string, fromPointerButton: boolean) => void
}

function renderTabKindIcon(tab: WorkTab) {
  if (tab.running) return <SessionRunningIndicator size={13} />
  if (tab.kind === 'trajectory') return <ListTree size={13} aria-hidden="true" />
  if (tab.kind === 'acp' || tab.kind === 'subagent-watch')
    return <Bot size={13} aria-hidden="true" />
  if (tab.kind === 'browser') return <Globe size={13} aria-hidden="true" />
  if (tab.kind === 'file' || tab.kind === 'diff') {
    return <FileCode2 size={13} aria-hidden="true" />
  }
  if (tab.kind === 'terminal' || tab.kind === 'ssh' || tab.kind === 'command-watch') {
    return <TerminalSquare size={13} aria-hidden="true" />
  }
  return <MessageSquare size={13} aria-hidden="true" />
}

function resolveTabCloseTitle(tab: WorkTab): string {
  if (tab.kind === 'session') return '关闭标签，保留会话'
  if (tab.kind === 'trajectory') return '关闭轨迹标签，保留会话'
  if (tab.kind === 'acp') return '关闭 ACP 标签，保留会话'
  if (tab.kind === 'command-watch') return '关闭观察标签（不影响后台任务）'
  if (tab.kind === 'subagent-watch') return '关闭子代理观察标签（不影响后台子代理）'
  if (tab.kind === 'ssh') return '关闭标签并断开 SSH'
  if (tab.kind === 'terminal') return '关闭终端并结束进程'
  return '关闭文件'
}

function resolveTabCloseAriaLabel(tab: WorkTab): string {
  if (tab.closeLabel !== undefined) return tab.closeLabel
  if (tab.kind === 'file') return `关闭 ${tab.description}`
  return `关闭标签：${tab.title}`
}

function resolveTabElementId(tab: WorkTab): string | undefined {
  if (tab.kind !== 'ssh') return undefined
  return `ssh-terminal-tab-${tab.id.slice('ssh:'.length)}`
}

/** 渲染顶部工作标签栏中的单个标签外壳及交互按钮。 */
export function TopbarTabItem({
  tab,
  index,
  selected,
  hasAnySelection,
  isSplitMember,
  pairedTabTitle,
  onContextMenu,
  onSplit,
  onNavigateKeyDown,
  onClose,
}: TopbarTabItemProps) {
  const closePointerDownRef = useRef(false)
  const tooltipTitle =
    pairedTabTitle !== undefined
      ? `${tab.description} · 与「${pairedTabTitle}」组成分屏组，点击恢复`
      : tab.description
  const tabIndex = selected || (!hasAnySelection && index === 0) ? 0 : -1

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const isSplitShortcut =
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    if (isSplitShortcut) {
      event.preventDefault()
      onSplit(tab.id, event.key === 'ArrowLeft' ? 'left' : 'right')
      return
    }
    onNavigateKeyDown(event, index)
  }

  return (
    <div
      className="session-tab-shell"
      data-selected={selected || undefined}
      data-kind={tab.kind}
      data-split-member={isSplitMember || undefined}
      data-preview={tab.preview || undefined}
      data-dirty={tab.dirty || undefined}
      onContextMenu={event => {
        onContextMenu(event, tab)
      }}
    >
      <button
        type="button"
        role="tab"
        id={resolveTabElementId(tab)}
        aria-selected={selected}
        aria-controls="session-workspace"
        aria-label={tab.title}
        title={tooltipTitle}
        aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Control+Shift+ArrowLeft Control+Shift+ArrowRight"
        tabIndex={tabIndex}
        data-session-tab={tab.id}
        data-work-tab={tab.kind}
        className="session-tab"
        onClick={tab.select}
        onDoubleClick={tab.pin}
        onKeyDown={handleTabKeyDown}
      >
        {renderTabKindIcon(tab)}
        <span>{tab.title}</span>
        {isSplitMember && <Columns2 size={12} aria-label="分屏组成员" />}
        {tab.unread && <i className="session-tab-unread" aria-label="有未读更新" />}
      </button>
      {tab.preview && (
        <button
          type="button"
          className="session-tab-pin"
          aria-label={`固定 ${tab.description}`}
          title="固定文件"
          onClick={tab.pin}
        >
          <Pin size={12} aria-hidden="true" />
        </button>
      )}
      <button
        type="button"
        className="session-tab-close"
        disabled={tab.closeDisabled}
        aria-label={resolveTabCloseAriaLabel(tab)}
        title={resolveTabCloseTitle(tab)}
        onPointerDown={() => {
          closePointerDownRef.current = true
        }}
        onBlur={() => {
          closePointerDownRef.current = false
        }}
        onClick={event => {
          const fromPointer = event.detail > 0 || closePointerDownRef.current
          closePointerDownRef.current = false
          onClose(tab.id, fromPointer)
        }}
      >
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  )
}
