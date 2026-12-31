/**
 * 会话侧边视图切换条：提供「对话」与「轨迹」两种视图的紧凑纵向 tablist 入口。
 * 运行在 renderer；受控组件，不持有持久化状态或异步资源。
 */
import { ListTree, MessageSquare } from 'lucide-react'
import type { KeyboardEvent } from 'react'
import './conversation-tools.css'

type SessionViewMode = 'conversation' | 'trajectory'

interface ViewTabItem {
  readonly id: SessionViewMode
  readonly label: string
  readonly Icon: typeof MessageSquare
}

const VIEW_TABS: readonly ViewTabItem[] = [
  { id: 'conversation', label: '对话', Icon: MessageSquare },
  { id: 'trajectory', label: '轨迹', Icon: ListTree },
]

const NAVIGABLE_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])

function resolveTargetTabIndex(key: string, currentIndex: number): number {
  if (key === 'Home') return 0
  if (key === 'End') return VIEW_TABS.length - 1
  return (currentIndex + 1) % VIEW_TABS.length
}

/** 渲染正文右侧的对话／轨迹切换标签列，支持方向键与 Home/End 键盘导航。 */
export function ConversationTools({
  view,
  onViewChange,
}: {
  view: SessionViewMode
  onViewChange: (view: SessionViewMode) => void
}) {
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (!NAVIGABLE_KEYS.has(event.key)) return
    event.preventDefault()
    const targetTab = VIEW_TABS[resolveTargetTabIndex(event.key, currentIndex)]
    if (targetTab === undefined) return
    onViewChange(targetTab.id)
    event.currentTarget.parentElement
      ?.querySelector<HTMLButtonElement>(`[data-view="${targetTab.id}"]`)
      ?.focus()
  }

  return (
    <aside className="conversation-tools" data-view={view} aria-label="会话工具">
      <div
        className="conversation-view-tabs"
        role="tablist"
        aria-label="会话视图"
        aria-orientation="vertical"
      >
        {VIEW_TABS.map(({ id, label, Icon }, index) => {
          const isSelected = view === id
          return (
            <button
              key={id}
              type="button"
              role="tab"
              className="view-tool-button"
              data-view={id}
              aria-label={label}
              title={label}
              aria-selected={isSelected}
              tabIndex={isSelected ? 0 : -1}
              onClick={() => {
                onViewChange(id)
              }}
              onKeyDown={event => {
                handleTabKeyDown(event, index)
              }}
            >
              <Icon size={14} aria-hidden="true" />
            </button>
          )
        })}
      </div>
    </aside>
  )
}
