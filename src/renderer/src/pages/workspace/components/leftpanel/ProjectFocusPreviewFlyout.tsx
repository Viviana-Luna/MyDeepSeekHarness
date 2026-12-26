/**
 * 项目选择器微徽标、运行汇总胶囊与右侧活跃会话详情浮层子组件：运行在 renderer。
 * 从 `ProjectFocusPreviewMenu.tsx` 拆出纯展示与飞出层生命周期逻辑，保持主菜单文件聚焦于工作区列表与手动排序。
 */
import {
  AlertCircle,
  Circle,
  FolderKanban,
  FolderPlus,
  LoaderCircle,
  ShieldAlert,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ProjectPreviewGroup,
  ProjectPreviewSessionItem,
  ProjectSelectorBadgeSummary,
  QuickApprovalPayload,
} from '../../../../features/notifications/notification-model.ts'

const FLYOUT_CLOSE_DELAY_MS = 180

/** 当前打开的右侧活跃会话详情飞出层定位状态。 */
export interface ActiveFlyoutState {
  readonly projectId: string
  readonly anchor: HTMLElement
  readonly focus: boolean
}

function badgeAriaLabel(summary: ProjectSelectorBadgeSummary): string {
  const parts: string[] = []
  if (summary.pendingCount > 0) parts.push(`${String(summary.pendingCount)} 项待确认`)
  if (summary.runningCount > 0) parts.push(`${String(summary.runningCount)} 个运行中`)
  if (summary.unreadCount > 0) parts.push(`${String(summary.unreadCount)} 个未读`)
  return parts.join('，')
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

/** 工作区菜单行右侧与飞出层顶部共用的运行状态汇总胶囊。 */
export function WorkspaceSummaryPills({ group }: { readonly group: ProjectPreviewGroup }) {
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

/** 右侧活跃会话详情次级浮层正文，呈现工作区活跃会话与就地审批按钮。 */
export function ProjectFlyoutContent({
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

/** 项目选择器底部的「打开项目目录…」与「项目管理…」操作区。 */
export function WorkspaceManagementActions({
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
          <small>管理项目名称、排序规则、多路径与删除项目</small>
        </span>
      </button>
    </>
  )
}

/** 管理右侧活跃会话详情飞出层的延迟关闭与焦点保护，卸载时自动清理定时器。 */
export function useWorkspaceFlyout(open: boolean, flyoutId: string) {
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
