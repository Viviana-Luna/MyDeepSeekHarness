/**
 * 项目选择器微徽标与工作区悬停浮层菜单：运行在 renderer。
 * - 收起态在项目选择器按钮右侧显示全局待提权计数或运行中/未读微提示；
 * - 展开态主菜单仅列出 Work 与各代码工作区及其运行汇总（待确认、运行中、出错、未读），
 *   光标悬停或按右方向键聚焦到包含活跃会话的工作区时，在右侧弹出次级玻璃浮层展示会话详情、直达入口与就地审批。
 */
import {
  AlertCircle,
  Briefcase,
  Check,
  ChevronRight,
  Circle,
  FolderKanban,
  FolderPlus,
  LoaderCircle,
  ShieldAlert,
} from 'lucide-react'
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import type { WorkspaceCapability } from '../../../../models/workspace/store.ts'
import type {
  ProjectPreviewGroup,
  ProjectPreviewSessionItem,
  ProjectSelectorBadgeSummary,
  QuickApprovalPayload,
} from '../../../../features/notifications/notification-model.ts'
import { AnchoredMenu } from '../../../../shared/ui/AnchoredMenu.tsx'
import './ProjectFocusPreview.css'

const FLYOUT_CLOSE_DELAY_MS = 180

interface ActiveFlyoutState {
  readonly projectId: string
  readonly anchor: HTMLElement
  readonly focus: boolean
}

/** 项目选择器按钮上的全局微状态徽标。 */
export function ProjectSelectorBadge({
  summary,
}: {
  readonly summary: ProjectSelectorBadgeSummary
}) {
  if (summary.pendingCount === 0 && summary.runningCount === 0 && summary.unreadCount === 0) {
    return null
  }
  return (
    <span className="project-selector__badge" aria-label={badgeAriaLabel(summary)}>
      {summary.pendingCount > 0 && (
        <span
          className="project-selector__badge-count"
          title={`${String(summary.pendingCount)} 项待提权或待确认`}
        >
          {summary.pendingCount > 9 ? '9+' : String(summary.pendingCount)}
        </span>
      )}
      {summary.runningCount > 0 ? (
        <span
          className="project-selector__badge-dot"
          data-kind="running"
          title={`${String(summary.runningCount)} 个会话正在运行`}
        />
      ) : (
        summary.unreadCount > 0 && (
          <span
            className="project-selector__badge-dot"
            data-kind="unread"
            title={`${String(summary.unreadCount)} 个会话有未读回复`}
          />
        )
      )}
    </span>
  )
}

function badgeAriaLabel(summary: ProjectSelectorBadgeSummary): string {
  const parts: string[] = []
  if (summary.pendingCount > 0) parts.push(`${String(summary.pendingCount)} 项待确认`)
  if (summary.runningCount > 0) parts.push(`${String(summary.runningCount)} 个运行中`)
  if (summary.unreadCount > 0) parts.push(`${String(summary.unreadCount)} 个未读`)
  return parts.join('，')
}

function SessionStatusIcon({
  statusKind,
}: {
  readonly statusKind: ProjectPreviewSessionItem['statusKind']
}) {
  if (statusKind === 'approval' || statusKind === 'question') {
    return <ShieldAlert size={13} aria-hidden="true" />
  }
  if (statusKind === 'running') {
    return <LoaderCircle className="spin" size={13} aria-hidden="true" />
  }
  if (statusKind === 'error') {
    return <AlertCircle size={13} aria-hidden="true" />
  }
  return <Circle size={8} fill="currentColor" aria-hidden="true" />
}

function WorkspaceSummaryPills({ group }: { readonly group: ProjectPreviewGroup }) {
  const hasSummary =
    group.pendingCount > 0 ||
    group.runningCount > 0 ||
    group.errorCount > 0 ||
    group.unreadCount > 0
  if (!hasSummary) return null
  return (
    <span className="project-preview-group__counts">
      {group.pendingCount > 0 && (
        <span className="project-preview-pill" data-tone="warning">
          {group.pendingCount} 待确认
        </span>
      )}
      {group.runningCount > 0 && (
        <span className="project-preview-pill" data-tone="accent">
          {group.runningCount} 运行中
        </span>
      )}
      {group.errorCount > 0 && (
        <span className="project-preview-pill" data-tone="negative">
          {group.errorCount} 出错
        </span>
      )}
      {group.unreadCount > 0 && (
        <span className="project-preview-pill" data-tone="positive">
          {group.unreadCount} 未读
        </span>
      )}
    </span>
  )
}

function PreviewSessionRow({
  item,
  busyKey,
  onSelectSession,
  onQuickApproval,
}: {
  readonly item: ProjectPreviewSessionItem
  readonly busyKey: string | null
  readonly onSelectSession: (item: ProjectPreviewSessionItem) => void
  readonly onQuickApproval: (
    key: string,
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => void
}) {
  const approval = item.quickApproval
  const canAllow =
    approval !== undefined && (approval.kind === 'native' || approval.allowOnceOptionId !== null)
  const canReject =
    approval !== undefined && (approval.kind === 'native' || approval.rejectOptionId !== null)
  const busy = busyKey === item.key

  return (
    <div className="project-preview-session" data-status={item.statusKind}>
      <button
        type="button"
        role="menuitem"
        className="project-preview-session__main"
        onClick={() => onSelectSession(item)}
      >
        <span className="project-preview-session__dot" data-status={item.statusKind}>
          <SessionStatusIcon statusKind={item.statusKind} />
        </span>
        <span className="project-preview-session__body">
          <span className="project-preview-session__title-row">
            <span className="project-preview-session__title">{item.title}</span>
            {item.badgeLabel && (
              <span className="project-preview-session__engine">{item.badgeLabel}</span>
            )}
          </span>
          <span className="project-preview-session__summary">{item.phaseSummary}</span>
        </span>
      </button>
      {approval !== undefined && (canAllow || canReject) && (
        <div
          className="project-preview-session__quick-actions"
          onClick={event => event.stopPropagation()}
        >
          {canReject && (
            <button
              type="button"
              role="menuitem"
              className="is-reject"
              disabled={busy}
              onClick={() => onQuickApproval(item.key, approval, 'reject')}
            >
              拒绝
            </button>
          )}
          {canAllow && (
            <button
              type="button"
              role="menuitem"
              className="is-allow"
              disabled={busy}
              onClick={() => onQuickApproval(item.key, approval, 'allow-once')}
            >
              允许本次
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function WorkspaceMenuRow({
  group,
  flyoutOpen,
  flyoutId,
  onSelectProject,
  onHoverWorkspace,
  onOpenFlyoutWithFocus,
  onScheduleCloseFlyout,
  onDismiss,
}: {
  readonly group: ProjectPreviewGroup
  readonly flyoutOpen: boolean
  readonly flyoutId: string
  readonly onSelectProject: (projectId: string) => void
  readonly onHoverWorkspace: (projectId: string, anchor: HTMLElement) => void
  readonly onOpenFlyoutWithFocus: (projectId: string, anchor: HTMLElement) => void
  readonly onScheduleCloseFlyout: () => void
  readonly onDismiss: () => void
}) {
  const hasActiveSessions = group.sessions.length > 0
  const handleEnter = (anchor: HTMLButtonElement) => {
    if (hasActiveSessions) onHoverWorkspace(group.projectId, anchor)
    else onScheduleCloseFlyout()
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!hasActiveSessions || event.key !== 'ArrowRight') return
    event.preventDefault()
    event.stopPropagation()
    onOpenFlyoutWithFocus(group.projectId, event.currentTarget)
  }

  return (
    <button
      type="button"
      role={group.isWork ? 'menuitem' : 'menuitemradio'}
      aria-checked={group.isWork ? undefined : group.active}
      aria-current={group.isWork && group.active ? 'page' : undefined}
      aria-haspopup={hasActiveSessions ? 'menu' : undefined}
      aria-expanded={hasActiveSessions ? flyoutOpen : undefined}
      aria-controls={hasActiveSessions && flyoutOpen ? flyoutId : undefined}
      data-flyout-open={flyoutOpen ? 'true' : undefined}
      data-has-active-sessions={hasActiveSessions ? 'true' : undefined}
      className="project-preview-workspace"
      onPointerEnter={event => handleEnter(event.currentTarget)}
      onMouseEnter={event => handleEnter(event.currentTarget)}
      onKeyDown={handleKeyDown}
      onClick={() => {
        onDismiss()
        onSelectProject(group.projectId)
      }}
    >
      <span className="project-focus-menu__mark">
        {group.active ? (
          <Check size={14} aria-hidden="true" />
        ) : (
          group.isWork && <Briefcase size={13} aria-hidden="true" />
        )}
      </span>
      <span className="project-preview-group__meta">
        <strong>{group.name}</strong>
        <small>{group.subtitle}</small>
      </span>
      <span className="project-preview-workspace__trailing">
        <WorkspaceSummaryPills group={group} />
        {hasActiveSessions && (
          <ChevronRight
            className="project-preview-workspace__chevron"
            size={13}
            aria-hidden="true"
          />
        )}
      </span>
    </button>
  )
}

function ProjectFlyoutContent({
  group,
  busyKey,
  onSelectSession,
  onQuickApproval,
  onDismiss,
}: {
  readonly group: ProjectPreviewGroup
  readonly busyKey: string | null
  readonly onSelectSession: (item: ProjectPreviewSessionItem) => void
  readonly onQuickApproval: (
    key: string,
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => void
  readonly onDismiss: () => void
}) {
  return (
    <>
      <div className="project-preview-flyout__header">
        <div className="project-preview-flyout__title-row">
          <strong>{group.name}</strong>
          <span className="project-preview-flyout__caption">
            活跃会话 · {group.sessions.length}
          </span>
        </div>
        <WorkspaceSummaryPills group={group} />
      </div>
      <div className="project-preview-flyout__list">
        {group.sessions.map(item => (
          <PreviewSessionRow
            key={item.key}
            item={item}
            busyKey={busyKey}
            onSelectSession={target => {
              onDismiss()
              onSelectSession(target)
            }}
            onQuickApproval={onQuickApproval}
          />
        ))}
      </div>
    </>
  )
}

function useWorkspaceFlyout(open: boolean, flyoutId: string) {
  const [flyout, setFlyout] = useState<ActiveFlyoutState | null>(null)
  const closeTimerRef = useRef<number | null>(null)

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const closeImmediately = useCallback(() => {
    cancelClose()
    setFlyout(null)
  }, [cancelClose])

  const scheduleClose = useCallback(() => {
    const flyoutNode = document.getElementById(flyoutId)
    // 键盘焦点仍停留在飞出层内部时忽略指针移出，防止意外卸载导致焦点掉回 document.body。
    if (flyoutNode !== null && flyoutNode.contains(document.activeElement)) return
    cancelClose()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      const currentNode = document.getElementById(flyoutId)
      if (currentNode !== null && currentNode.contains(document.activeElement)) return
      setFlyout(null)
    }, FLYOUT_CLOSE_DELAY_MS)
  }, [cancelClose, flyoutId])

  const openForWorkspace = useCallback(
    (projectId: string, anchor: HTMLElement, focus: boolean) => {
      cancelClose()
      setFlyout(current =>
        current !== null &&
        current.projectId === projectId &&
        current.anchor === anchor &&
        current.focus === focus
          ? current
          : { projectId, anchor, focus },
      )
    },
    [cancelClose],
  )

  useEffect(() => {
    if (!open) closeImmediately()
  }, [closeImmediately, open])

  useEffect(() => cancelClose, [cancelClose])

  return { flyout, cancelClose, closeImmediately, scheduleClose, openForWorkspace }
}

interface ProjectFocusPreviewMenuProps {
  readonly open: boolean
  readonly anchorRef: RefObject<HTMLButtonElement | null>
  readonly groups: readonly ProjectPreviewGroup[]
  readonly workspaceCapability: WorkspaceCapability
  readonly onSelectProject: (projectId: string) => void
  readonly onSelectSession: (item: ProjectPreviewSessionItem) => void
  readonly onQuickApproval: (
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => Promise<void>
  readonly onCreateProject: () => void
  readonly onOpenProjectManagement: () => void
  readonly onDismiss: () => void
}

function WorkspaceManagementActions({
  onCreateProject,
  onOpenProjectManagement,
  onScheduleCloseFlyout,
  onDismiss,
}: {
  readonly onCreateProject: () => void
  readonly onOpenProjectManagement: () => void
  readonly onScheduleCloseFlyout: () => void
  readonly onDismiss: () => void
}) {
  return (
    <>
      <hr />
      <button
        type="button"
        role="menuitem"
        className="project-focus-menu__create"
        onPointerEnter={onScheduleCloseFlyout}
        onMouseEnter={onScheduleCloseFlyout}
        onClick={() => {
          onCreateProject()
          onDismiss()
        }}
      >
        <span className="project-focus-menu__mark">
          <FolderPlus size={14} aria-hidden="true" />
        </span>
        <span>
          <strong>打开项目目录…</strong>
          <small>选择本地文件夹快速新建项目</small>
        </span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="project-focus-menu__create"
        onPointerEnter={onScheduleCloseFlyout}
        onMouseEnter={onScheduleCloseFlyout}
        onClick={() => {
          onOpenProjectManagement()
          onDismiss()
        }}
      >
        <span className="project-focus-menu__mark">
          <FolderKanban size={14} aria-hidden="true" />
        </span>
        <span>
          <strong>项目管理…</strong>
          <small>管理项目名称、多路径配置与删除项目</small>
        </span>
      </button>
    </>
  )
}

/** 展开的项目选择器面板：主列表仅展示工作区与运行汇总，悬停有活跃会话的工作区时从右侧展开会话详情浮层。 */
export function ProjectFocusPreviewMenu({
  open,
  anchorRef,
  groups,
  workspaceCapability,
  onSelectProject,
  onSelectSession,
  onQuickApproval,
  onCreateProject,
  onOpenProjectManagement,
  onDismiss,
}: ProjectFocusPreviewMenuProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const flyoutId = useId()
  const { flyout, cancelClose, closeImmediately, scheduleClose, openForWorkspace } =
    useWorkspaceFlyout(open, flyoutId)

  const handleQuickApproval = (
    key: string,
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => {
    if (busyKey !== null) return
    setBusyKey(key)
    void onQuickApproval(payload, decision)
      .catch(() => undefined)
      .finally(() => {
        setBusyKey(current => (current === key ? null : current))
      })
  }

  const activeFlyoutGroup =
    open && flyout !== null && flyout.anchor.isConnected
      ? groups.find(group => group.projectId === flyout.projectId && group.sessions.length > 0)
      : undefined

  useEffect(() => {
    if (!open || flyout === null || activeFlyoutGroup !== undefined) return
    // 活跃会话清空导致飞出层卸载时立即清除陈旧状态并在必要时归还焦点，避免掉焦或后续重开抢焦。
    const targetAnchor = flyout.anchor
    const flyoutNode = document.getElementById(flyoutId)
    const active = document.activeElement
    const shouldRestoreFocus =
      active === null ||
      active === document.body ||
      (flyoutNode !== null && flyoutNode.contains(active))
    closeImmediately()
    if (shouldRestoreFocus && targetAnchor.isConnected) targetAnchor.focus()
  }, [activeFlyoutGroup, closeImmediately, flyout, flyoutId, open])

  const submenu =
    activeFlyoutGroup !== undefined && flyout !== null
      ? {
          id: flyoutId,
          anchor: flyout.anchor,
          focus: flyout.focus,
          className: 'project-preview-flyout',
          label: `${activeFlyoutGroup.name} 活跃会话详情`,
          onPointerEnter: cancelClose,
          onMouseEnter: cancelClose,
          onPointerLeave: scheduleClose,
          onMouseLeave: scheduleClose,
          onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
            if (event.key !== 'ArrowLeft') return
            event.preventDefault()
            event.stopPropagation()
            const targetAnchor = flyout.anchor
            closeImmediately()
            targetAnchor.focus()
          },
          children: (
            <ProjectFlyoutContent
              group={activeFlyoutGroup}
              busyKey={busyKey}
              onSelectSession={onSelectSession}
              onQuickApproval={handleQuickApproval}
              onDismiss={onDismiss}
            />
          ),
        }
      : undefined

  return (
    <AnchoredMenu
      open={open}
      anchorRef={anchorRef}
      side="bottom"
      motion="morph"
      className="project-focus-menu project-focus-menu--preview"
      label="切换项目"
      onPointerLeave={scheduleClose}
      onMouseLeave={scheduleClose}
      onDismiss={onDismiss}
      submenu={submenu}
    >
      {groups.length === 0 ? (
        <p className="project-focus-menu__empty">尚未打开任何代码项目</p>
      ) : (
        groups.map((group, index) => (
          <Fragment key={group.projectId}>
            <WorkspaceMenuRow
              group={group}
              flyoutOpen={activeFlyoutGroup?.projectId === group.projectId}
              flyoutId={flyoutId}
              onSelectProject={onSelectProject}
              onHoverWorkspace={(projectId, anchor) => openForWorkspace(projectId, anchor, false)}
              onOpenFlyoutWithFocus={(projectId, anchor) =>
                openForWorkspace(projectId, anchor, true)
              }
              onScheduleCloseFlyout={scheduleClose}
              onDismiss={onDismiss}
            />
            {group.isWork && index < groups.length - 1 && (
              <hr className="project-preview-divider" />
            )}
          </Fragment>
        ))
      )}
      {workspaceCapability === 'available' && (
        <WorkspaceManagementActions
          onCreateProject={onCreateProject}
          onOpenProjectManagement={onOpenProjectManagement}
          onScheduleCloseFlyout={scheduleClose}
          onDismiss={onDismiss}
        />
      )}
    </AnchoredMenu>
  )
}
