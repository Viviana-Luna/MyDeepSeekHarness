/**
 * 变更（Git）面板中的 Worktree 管理区组件：运行在 renderer。
 * 展示当前项目的主仓库与全部 Worktree（分支名、脏文件状态、活跃标识），
 * 并提供切换活跃 Worktree、在此新建会话、打开终端、在文件管理器中显示、安全移除与 prune。
 */
import {
  BrushCleaning,
  ChevronRight,
  FolderOpen,
  GitBranch,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  TerminalSquare,
  Trash2,
} from 'lucide-react'
import { useId, useState, type MouseEvent } from 'react'
import type { GitWorktreeEntry } from '../../../../shared/git-worktree.ts'
import { formatProjectDisplayPath, normalizeProjectPath } from '../../domain/project.ts'
import {
  resolveContextMenuPoint,
  useContextMenu,
  type ContextMenuEntry,
} from '../../shared/ui/AppContextMenu.tsx'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import { useOptionalWorktrees } from './WorktreesProvider.tsx'
import styles from './Worktrees.module.css'

function isWindowsPlatform(): boolean {
  return document.documentElement.dataset.platform === 'win32' || /win/iu.test(navigator.userAgent)
}

function WorktreeRow({
  entry,
  active,
  busy,
  onSwitch,
  onStartSession,
  onOpenTerminal,
  onReveal,
  onRemove,
}: {
  readonly entry: GitWorktreeEntry
  readonly active: boolean
  readonly busy: boolean
  readonly onSwitch: () => void
  readonly onStartSession: () => void
  readonly onOpenTerminal: () => void
  readonly onReveal: () => void
  readonly onRemove: () => void
}) {
  const { openContextMenu } = useContextMenu()
  const label = entry.branch ?? `分离 HEAD (${entry.head})`
  const revealLabel = isWindowsPlatform() ? '在资源管理器中显示' : '在 Finder 中显示'

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    const items: ContextMenuEntry[] = [
      {
        kind: 'item',
        id: 'switch',
        label: active ? '已是当前活跃 Worktree' : '设为活跃 Worktree',
        icon: <GitBranch size={14} aria-hidden="true" />,
        disabled: busy || active,
        onSelect: onSwitch,
      },
      {
        kind: 'item',
        id: 'new-session',
        label: '在此 Worktree 新建会话',
        icon: <MessageSquarePlus size={14} aria-hidden="true" />,
        disabled: busy,
        onSelect: onStartSession,
      },
      {
        kind: 'item',
        id: 'terminal',
        label: '在终端中打开',
        icon: <TerminalSquare size={14} aria-hidden="true" />,
        disabled: busy,
        onSelect: onOpenTerminal,
      },
      {
        kind: 'item',
        id: 'reveal',
        label: revealLabel,
        icon: <FolderOpen size={14} aria-hidden="true" />,
        disabled: busy,
        onSelect: onReveal,
      },
      ...(!entry.isMain
        ? ([
            { kind: 'separator', id: 'sep-remove' },
            {
              kind: 'item',
              id: 'remove',
              label: '移除 Worktree',
              icon: <Trash2 size={14} aria-hidden="true" />,
              danger: true,
              disabled: busy,
              onSelect: onRemove,
            },
          ] as const)
        : []),
    ]
    const point = resolveContextMenuPoint(event)
    openContextMenu({
      x: point.x,
      y: point.y,
      label: `Worktree ${label} 操作`,
      items,
    })
  }

  return (
    <div
      className={`${styles.row}${active ? ` ${styles.rowActive}` : ''}`}
      data-worktree-row="true"
      data-worktree-main={entry.isMain || undefined}
      onContextMenu={handleContextMenu}
    >
      <button
        type="button"
        className={styles.rowMain}
        disabled={busy}
        title={`切换到 ${label}（${entry.path}）`}
        aria-current={active ? 'true' : undefined}
        onClick={onSwitch}
      >
        <span className={styles.rowTitle}>
          <GitBranch size={13} aria-hidden="true" />
          <span className={styles.branchName}>{label}</span>
          {entry.isMain && <span className={styles.badge}>主仓库</span>}
          {active && <span className={`${styles.badge} ${styles.badgeActive}`}>当前</span>}
          {entry.dirty && (
            <span className={`${styles.badge} ${styles.badgeDirty}`}>
              {String(entry.dirtyCount)} 项未提交
            </span>
          )}
          {entry.prunable && (
            <span className={`${styles.badge} ${styles.badgePrunable}`}>已失效</span>
          )}
        </span>
        <span className={styles.rowPath}>{formatProjectDisplayPath(entry.path)}</span>
      </button>
      <div className={styles.rowActions} role="group" aria-label={`${label}操作`}>
        <IconButton label={`在 ${label} 新建会话`} disabled={busy} onClick={onStartSession}>
          <MessageSquarePlus size={13} />
        </IconButton>
        <IconButton label={`在 ${label} 打开终端`} disabled={busy} onClick={onOpenTerminal}>
          <TerminalSquare size={13} />
        </IconButton>
        <IconButton label={revealLabel} disabled={busy} onClick={onReveal}>
          <FolderOpen size={13} />
        </IconButton>
        {!entry.isMain && (
          <IconButton label={`移除 Worktree ${label}`} disabled={busy} onClick={onRemove}>
            <Trash2 size={13} />
          </IconButton>
        )}
      </div>
    </div>
  )
}

/** 渲染变更（Git）面板内的可折叠 Worktree 列表与管理操作区。 */
export function WorktreesSection() {
  const worktrees = useOptionalWorktrees()
  const contentId = useId()
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null)
  if (worktrees === null || worktrees.project === undefined || !worktrees.available) return null

  const activeKey = normalizeProjectPath(worktrees.activeWorktreePath)
  const extraCount = worktrees.worktrees.filter(item => !item.isMain).length
  const open = userExpanded ?? extraCount > 0

  return (
    <section
      className="scm-pane"
      data-worktrees-section="true"
      style={{ borderBottom: '1px solid color-mix(in srgb, var(--line) 75%, transparent)' }}
    >
      <div className="scm-pane-header">
        <button
          className="scm-pane-toggle"
          type="button"
          aria-label="Worktree 面板"
          aria-controls={contentId}
          aria-expanded={open}
          onClick={() => setUserExpanded(!open)}
        >
          <ChevronRight size={14} aria-hidden="true" />
          <span>
            Worktree{' '}
            {worktrees.worktrees.length > 0 ? `(${String(worktrees.worktrees.length)})` : ''}
          </span>
        </button>
        <div className={styles.toolbarActions}>
          <IconButton
            label="新建 Worktree"
            disabled={worktrees.busy}
            onClick={() => worktrees.openCreateDialog({ startSession: false })}
          >
            <Plus size={13} />
          </IconButton>
          <IconButton
            label="清理失效 Worktree (Prune)"
            disabled={worktrees.busy || worktrees.loading}
            onClick={() => {
              void worktrees.pruneWorktrees()
            }}
          >
            <BrushCleaning size={13} />
          </IconButton>
          <IconButton
            label="刷新 Worktree 列表"
            disabled={worktrees.busy || worktrees.loading}
            onClick={() => {
              void worktrees.refresh()
            }}
          >
            <RefreshCw size={13} className={worktrees.loading ? 'spin' : undefined} />
          </IconButton>
        </div>
      </div>

      <div
        id={contentId}
        className={styles.section}
        hidden={!open}
        style={{ maxHeight: 220, overflowY: 'auto' }}
      >
        {worktrees.notice !== null && (
          <p className={styles.notice} role="status">
            {worktrees.notice}
          </p>
        )}
        {worktrees.error !== null && (
          <p className={styles.error} role="alert">
            {worktrees.error}
          </p>
        )}

        <div className={styles.list} role="list" aria-label="Git Worktree 列表">
          {worktrees.worktrees.map(entry => {
            const isActive = activeKey !== '' && normalizeProjectPath(entry.path) === activeKey
            return (
              <WorktreeRow
                key={entry.path}
                entry={entry}
                active={isActive}
                busy={worktrees.busy}
                onSwitch={() => {
                  void worktrees.switchToWorktree(entry)
                }}
                onStartSession={() => {
                  void worktrees.startSessionInWorktree(entry)
                }}
                onOpenTerminal={() => {
                  void worktrees.openTerminalInWorktree(entry)
                }}
                onReveal={() => {
                  void worktrees.revealWorktree(entry)
                }}
                onRemove={() => worktrees.openRemoveDialog(entry)}
              />
            )
          })}
        </div>
      </div>
    </section>
  )
}
