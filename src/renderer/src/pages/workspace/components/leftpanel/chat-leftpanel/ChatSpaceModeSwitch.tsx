/**
 * 对话侧栏内置的「Code／Work」分段切换器，将无项目通用工作空间收口进对话模式内切换。
 * 运行在 renderer；仅负责呈现分段选项卡并派发模式切换与键盘导航焦点。
 */
import { Briefcase, Folder } from 'lucide-react'
import type { KeyboardEvent } from 'react'

/** 「Code／Work」分段切换器属性。 */
export interface ChatSpaceModeSwitchProps {
  readonly spaceKind: 'project' | 'work'
  readonly onSelectProjectMode: () => void
  readonly onSelectWorkMode: () => void
}

function resolveKeyboardSpaceMode(key: string): 'project' | 'work' | null {
  if (key === 'ArrowLeft' || key === 'Home') return 'project'
  if (key === 'ArrowRight' || key === 'End') return 'work'
  return null
}

/** 对话侧栏顶部的「Code／Work」分段切换器，支持左右方向键与 Home/End 快速切换。 */
export function ChatSpaceModeSwitch({
  spaceKind,
  onSelectProjectMode,
  onSelectWorkMode,
}: ChatSpaceModeSwitchProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const nextKind = resolveKeyboardSpaceMode(event.key)
    if (nextKind === null) return
    event.preventDefault()
    if (nextKind === 'project') onSelectProjectMode()
    else onSelectWorkMode()
    event.currentTarget.parentElement
      ?.querySelector<HTMLButtonElement>(`[data-space-mode="${nextKind}"]`)
      ?.focus()
  }

  return (
    <div className="chat-space-switch" role="tablist" aria-label="对话模式切换">
      <button
        type="button"
        role="tab"
        className="chat-space-switch__tab"
        data-space-mode="project"
        aria-selected={spaceKind === 'project'}
        tabIndex={spaceKind === 'project' ? 0 : -1}
        onClick={onSelectProjectMode}
        onKeyDown={handleKeyDown}
      >
        <Folder size={13} aria-hidden="true" />
        <span>Code</span>
      </button>
      <button
        type="button"
        role="tab"
        className="chat-space-switch__tab"
        data-space-mode="work"
        aria-selected={spaceKind === 'work'}
        tabIndex={spaceKind === 'work' ? 0 : -1}
        onClick={onSelectWorkMode}
        onKeyDown={handleKeyDown}
      >
        <Briefcase size={13} aria-hidden="true" />
        <span>Work</span>
      </button>
    </div>
  )
}
