/**
 * 项目选择器微徽标与类 Vibe Island 内嵌会话预览菜单：运行在 renderer。
 * - 收起态在项目选择器按钮右侧显示全局待提权计数或运行中/未读微提示；
 * - 展开态列出 Work 空间与所有代码项目，内嵌聚合原生与 ACP 会话的实时进度摘要、直达入口与就地审批按钮。
 */
import {
  AlertCircle,
  Briefcase,
  Check,
  Circle,
  FolderKanban,
  FolderPlus,
  LoaderCircle,
  ShieldAlert,
} from 'lucide-react'
import { useState, type RefObject } from 'react'
import type { WorkspaceCapability } from '../../../../models/workspace/store.ts'
import type {
  ProjectPreviewGroup,
  ProjectPreviewSessionItem,
  ProjectSelectorBadgeSummary,
  QuickApprovalPayload,
} from '../../../../features/notifications/notification-model.ts'
import { AnchoredMenu } from '../../../../shared/ui/AnchoredMenu.tsx'
import './ProjectFocusPreview.css'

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

function ProjectPreviewGroupSection({
  group,
  busyKey,
  onSelectProject,
  onSelectSession,
  onQuickApproval,
  onDismiss,
}: {
  readonly group: ProjectPreviewGroup
  readonly busyKey: string | null
  readonly onSelectProject: (projectId: string) => void
  readonly onSelectSession: (item: ProjectPreviewSessionItem) => void
  readonly onQuickApproval: (
    key: string,
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => void
  readonly onDismiss: () => void
}) {
  return (
    <section className="project-preview-group">
      <button
        type="button"
        role={group.isWork ? 'menuitem' : 'menuitemradio'}
        aria-checked={group.isWork ? undefined : group.active}
        aria-current={group.isWork && group.active ? 'page' : undefined}
        className="project-preview-group__header"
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
        {(group.pendingCount > 0 || group.runningCount > 0) && (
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
          </span>
        )}
      </button>
      {group.sessions.length > 0 && (
        <div className="project-preview-sessions">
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
      )}
    </section>
  )
}

/** 展开的项目选择器面板：在各项目与 Work 空间下内嵌实时会话状态预览与快捷审批。 */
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
}: {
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
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const handleQuickApproval = (
    key: string,
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => {
    if (busyKey !== null) return
    setBusyKey(key)
    void onQuickApproval(payload, decision).finally(() => {
      setBusyKey(current => (current === key ? null : current))
    })
  }

  return (
    <AnchoredMenu
      open={open}
      anchorRef={anchorRef}
      side="bottom"
      motion="morph"
      className="project-focus-menu project-focus-menu--preview"
      label="切换项目"
      onDismiss={onDismiss}
    >
      {groups.length === 0 ? (
        <p className="project-focus-menu__empty">尚未打开任何代码项目</p>
      ) : (
        groups.map(group => (
          <ProjectPreviewGroupSection
            key={group.projectId}
            group={group}
            busyKey={busyKey}
            onSelectProject={onSelectProject}
            onSelectSession={onSelectSession}
            onQuickApproval={handleQuickApproval}
            onDismiss={onDismiss}
          />
        ))
      )}
      {workspaceCapability === 'available' && (
        <>
          <hr />
          <button
            type="button"
            role="menuitem"
            className="project-focus-menu__create"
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
      )}
    </AnchoredMenu>
  )
}
