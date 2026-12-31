/**
 * 新建会话入口与输入框上方的 Git Worktree 快捷选择器：运行在 renderer。
 * 允许在不离开对话视图的情况下直接选定目标 Worktree 启动会话，或弹出新建 Worktree 并立即开始会话。
 */
import { Check, ChevronDown, GitBranch, Plus } from 'lucide-react'
import { useRef, useState } from 'react'
import { formatProjectDisplayPath, normalizeProjectPath } from '../../domain/project.ts'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import { useOptionalWorktrees } from './WorktreesProvider.tsx'
import styles from './Worktrees.module.css'

/** 在左侧会话栏头部提供「按 Worktree 新建聊天 / 新建 Worktree 并开始会话」快捷下拉。 */
export function WorktreeNewSessionTrigger() {
  const worktrees = useOptionalWorktrees()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  if (worktrees === null || !worktrees.available || worktrees.worktrees.length === 0) return null
  const activeKey = normalizeProjectPath(worktrees.activeWorktreePath)

  return (
    <>
      <ElasticPress>
        <button
          ref={triggerRef}
          className="icon-button"
          type="button"
          aria-label="在 Worktree 中新建聊天"
          title="在指定 Worktree 中新建聊天或新建 Worktree"
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={worktrees.busy}
          onClick={() => setOpen(value => !value)}
        >
          <GitBranch size={14} aria-hidden="true" />
        </button>
      </ElasticPress>
      <AnchoredMenu
        open={open}
        anchorRef={triggerRef}
        side="bottom"
        align="end"
        className={`project-menu ${styles.pickerMenu ?? ''}`}
        label="选择 Worktree 新建会话"
        onDismiss={() => setOpen(false)}
      >
        {worktrees.worktrees.map(entry => {
          const isActive = activeKey !== '' && normalizeProjectPath(entry.path) === activeKey
          const branchLabel = entry.branch ?? entry.head
          return (
            <button
              key={entry.path}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                void worktrees.startSessionInWorktree(entry)
              }}
            >
              {isActive ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <GitBranch size={14} aria-hidden="true" />
              )}
              <span className={styles.pickerItemCopy}>
                <strong>
                  <span>{branchLabel}</span>
                  {entry.isMain && <span className={styles.badge}>主仓库</span>}
                  {entry.dirty && (
                    <span className={`${styles.badge} ${styles.badgeDirty}`}>脏</span>
                  )}
                </strong>
                <small>{formatProjectDisplayPath(entry.path)}</small>
              </span>
            </button>
          )
        })}
        <hr />
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setOpen(false)
            worktrees.openCreateDialog({ startSession: true })
          }}
        >
          <Plus size={14} aria-hidden="true" />
          新建 Worktree 并开始会话…
        </button>
      </AnchoredMenu>
    </>
  )
}

/** 在输入框上方分支胶囊位置提供可点击的 Worktree 切换与创建菜单。 */
export function WorktreeBranchPickerPill({
  branch,
  title,
  pillClassName,
  labelClassName,
  glassLayer,
}: {
  readonly branch: string
  readonly title: string | undefined
  readonly pillClassName: string
  readonly labelClassName: string
  readonly glassLayer: React.ReactNode
}) {
  const worktrees = useOptionalWorktrees()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  if (worktrees === null || !worktrees.available) {
    return (
      <span
        data-glass-host=""
        className={pillClassName}
        data-composer-workspace-branch="true"
        title={title}
      >
        {glassLayer}
        <GitBranch size={13} aria-hidden="true" />
        <span className={labelClassName}>{branch}</span>
      </span>
    )
  }

  const activeKey = normalizeProjectPath(worktrees.activeWorktreePath)

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-glass-host=""
        className={pillClassName}
        data-composer-workspace-branch="true"
        aria-label={`当前分支 ${branch}，点击切换或新建 Worktree`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={worktrees.busy}
        title={
          title
            ? `${title} · 点击切换或新建 Worktree`
            : `当前分支 ${branch} · 点击切换或新建 Worktree`
        }
        onClick={() => setOpen(value => !value)}
      >
        {glassLayer}
        <GitBranch size={13} aria-hidden="true" />
        <span className={labelClassName}>{branch}</span>
        <ChevronDown size={11} aria-hidden="true" />
      </button>
      <AnchoredMenu
        open={open}
        anchorRef={triggerRef}
        side="top"
        align="start"
        motion="morph"
        className={`project-menu ${styles.pickerMenu ?? ''}`}
        label="切换或新建 Worktree"
        onDismiss={() => setOpen(false)}
      >
        {worktrees.worktrees.map(entry => {
          const isActive = activeKey !== '' && normalizeProjectPath(entry.path) === activeKey
          const branchLabel = entry.branch ?? entry.head
          return (
            <button
              key={entry.path}
              type="button"
              role="menuitemradio"
              aria-checked={isActive}
              onClick={() => {
                setOpen(false)
                void worktrees.switchToWorktree(entry)
              }}
            >
              {isActive ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <GitBranch size={14} aria-hidden="true" />
              )}
              <span className={styles.pickerItemCopy}>
                <strong>
                  <span>{branchLabel}</span>
                  {entry.isMain && <span className={styles.badge}>主仓库</span>}
                  {entry.dirty && (
                    <span className={`${styles.badge} ${styles.badgeDirty}`}>脏</span>
                  )}
                </strong>
                <small>{formatProjectDisplayPath(entry.path)}</small>
              </span>
            </button>
          )
        })}
        {worktrees.worktrees.length > 0 && <hr />}
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            setOpen(false)
            worktrees.openCreateDialog({ startSession: true })
          }}
        >
          <Plus size={14} aria-hidden="true" />
          新建 Worktree 并开始会话…
        </button>
      </AnchoredMenu>
    </>
  )
}
