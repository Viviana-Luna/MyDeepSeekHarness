/**
 * 终端工具栏与局部标签列表组件：运行在 renderer。
 * 复用统一图标操作按钮组（新建、复制、粘贴、清屏、重启及可选的在主区打开），
 * 并为脱离全局顶栏标签的独立模式提供局部终端标签栏；无独立状态或外部资源。
 */
import {
  ClipboardPaste,
  Copy,
  MessageSquarePlus,
  PanelTopOpen,
  RotateCcw,
  ScanLine,
  X,
} from 'lucide-react'
import {
  formatTerminalStatusLabel,
  type TerminalPaneActions,
  type TerminalTab,
} from './terminal-model.ts'
import styles from './TerminalView.module.css'

/** 终端工具栏右侧紧凑操作按钮组属性。 */
export interface TerminalActionButtonsProps {
  readonly projectName?: string | undefined
  readonly createDisabled: boolean
  readonly restartDisabled: boolean
  readonly actions: TerminalPaneActions | undefined
  readonly onCreate: () => void
  readonly onRestart: () => void
  readonly onOpenInMain?: (() => void) | undefined
}

/** 渲染终端统一图标操作组（新建、复制、粘贴、清屏、重启与可选主区换位按钮）。 */
export function TerminalActionButtons({
  projectName,
  createDisabled,
  restartDisabled,
  actions,
  onCreate,
  onRestart,
  onOpenInMain,
}: TerminalActionButtonsProps) {
  const hasPaneActions = actions !== undefined
  return (
    <div className={styles.actions} role="group" aria-label="终端操作">
      {projectName !== undefined && (
        <span className={styles.projectName} title={projectName}>
          {projectName}
        </span>
      )}
      <button
        type="button"
        className={styles.iconButton}
        aria-label="新建终端"
        title="新建终端"
        disabled={createDisabled}
        onClick={onCreate}
      >
        <MessageSquarePlus size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="复制所选内容"
        title="复制"
        disabled={!hasPaneActions}
        onClick={() => {
          void actions?.copy()
        }}
      >
        <Copy size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="粘贴剪贴板内容"
        title="粘贴"
        disabled={!hasPaneActions}
        onClick={() => {
          void actions?.paste()
        }}
      >
        <ClipboardPaste size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="清除终端显示"
        title="清屏"
        disabled={!hasPaneActions}
        onClick={() => {
          actions?.clear()
        }}
      >
        <ScanLine size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="重启当前终端"
        title="重启"
        disabled={restartDisabled}
        onClick={onRestart}
      >
        <RotateCcw size={16} aria-hidden="true" />
      </button>
      {onOpenInMain !== undefined && (
        <button
          type="button"
          className={styles.iconButton}
          aria-label="在主区打开终端"
          title="在主区打开终端"
          onClick={onOpenInMain}
        >
          <PanelTopOpen size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

/** 独立模式下的局部终端标签栏属性。 */
export interface TerminalLocalTabListProps {
  readonly tabs: readonly TerminalTab[]
  readonly activeKey: string
  readonly onSelect: (key: string) => void
  readonly onClose: (key: string) => void
}

/** 在未接入工作台统一顶栏标签时，渲染当前项目内的局部终端标签列表。 */
export function TerminalLocalTabList({
  tabs,
  activeKey,
  onSelect,
  onClose,
}: TerminalLocalTabListProps) {
  return (
    <div className={styles.tabs} role="tablist" aria-label="终端操作入口">
      {tabs.map(tab => {
        const isActive = tab.key === activeKey
        return (
          <div key={tab.key} className={styles.tab} data-active={isActive || undefined}>
            <button
              type="button"
              role="tab"
              aria-selected={isActive}
              className={styles.tabSelect}
              onClick={() => {
                onSelect(tab.key)
              }}
            >
              <span className={styles.statusDot} data-status={tab.status} aria-hidden="true" />
              <span>{tab.title}</span>
              <small>{formatTerminalStatusLabel(tab)}</small>
            </button>
            <button
              type="button"
              className={styles.tabClose}
              aria-label={`关闭终端 ${String(tab.number)}`}
              onClick={() => {
                onClose(tab.key)
              }}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
