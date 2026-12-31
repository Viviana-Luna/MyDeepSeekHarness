/**
 * 项目选择器展开面板与手动排序交互：运行在 renderer。
 * - 顶部固定 Work 空间，下方按当前排序规则列出代码项目及运行汇总，并提供排序规则指示与设置入口；
 * - 代码项目支持拖拽与 `Alt + 上/下方向键` 手动调序（松手后保持菜单展开便于连续调整，并自动切至手动排序）；
 * - 悬停或按右方向键聚焦到包含活跃会话的工作区时，在右侧弹出次级玻璃浮层展示会话详情与就地审批。
 */
import { ArrowUpDown, Briefcase, Check, ChevronRight, GripVertical } from 'lucide-react'
import {
  useEffect,
  useId,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  DEFAULT_DESKTOP_PROJECT_SORT_MODE,
  projectSortModeShortLabel,
  type DesktopProjectSortMode,
} from '../../../../domain/project-order.ts'
import type {
  ProjectPreviewGroup,
  ProjectPreviewSessionItem,
  QuickApprovalPayload,
} from '../../../../features/notifications/notification-model.ts'
import {
  useProjectDragReorder,
  type ProjectDropPreview,
} from '../../../../hooks/useProjectDragReorder.ts'
import type { WorkspaceCapability } from '../../../../models/workspace/store.ts'
import { AnchoredMenu } from '../../../../shared/ui/AnchoredMenu.tsx'
import {
  ProjectFlyoutContent,
  ProjectSelectorBadge,
  useWorkspaceFlyout,
  WorkspaceManagementActions,
  WorkspaceSummaryPills,
  type ActiveFlyoutState,
} from './ProjectFocusPreviewFlyout.tsx'
import './ProjectFocusPreview.css'

export { ProjectSelectorBadge }

function joinClasses(...names: readonly (string | false | null | undefined)[]): string {
  return names.filter((name): name is string => typeof name === 'string' && name !== '').join(' ')
}

function WorkspaceMenuRow({
  group,
  flyoutOpen,
  flyoutId,
  reorderable,
  isDraggingAny,
  dragging,
  dropPlacement,
  buttonRef,
  onSelectProject,
  onHoverWorkspace,
  onOpenFlyoutWithFocus,
  onScheduleCloseFlyout,
  onDismiss,
  onDragStartProject,
  onDragOverProject,
  onDropProject,
  onDragEndProject,
  onMoveProjectByKeyboard,
}: {
  readonly group: ProjectPreviewGroup
  readonly flyoutOpen: boolean
  readonly flyoutId: string
  readonly reorderable: boolean
  readonly isDraggingAny: boolean
  readonly dragging: boolean
  readonly dropPlacement: ProjectDropPreview['placement'] | undefined
  readonly buttonRef?: ((node: HTMLButtonElement | null) => void) | undefined
  readonly onSelectProject: (projectId: string) => void
  readonly onHoverWorkspace: (projectId: string, anchor: HTMLElement) => void
  readonly onOpenFlyoutWithFocus: (projectId: string, anchor: HTMLElement) => void
  readonly onScheduleCloseFlyout: () => void
  readonly onDismiss: () => void
  readonly onDragStartProject?:
    ((event: DragEvent<HTMLButtonElement>, projectId: string) => void) | undefined
  readonly onDragOverProject?:
    ((event: DragEvent<HTMLButtonElement>, projectId: string) => void) | undefined
  readonly onDropProject?:
    ((event: DragEvent<HTMLButtonElement>, projectId: string) => void) | undefined
  readonly onDragEndProject?: (() => void) | undefined
  readonly onMoveProjectByKeyboard?: ((projectId: string, delta: -1 | 1) => void) | undefined
}) {
  const hasActiveSessions = group.sessions.length > 0
  const handleEnter = (anchor: HTMLButtonElement) => {
    if (isDraggingAny) return
    if (hasActiveSessions) onHoverWorkspace(group.projectId, anchor)
    else onScheduleCloseFlyout()
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (reorderable && event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault()
      event.stopPropagation()
      onMoveProjectByKeyboard?.(group.projectId, event.key === 'ArrowUp' ? -1 : 1)
      return
    }
    if (!hasActiveSessions || event.key !== 'ArrowRight') return
    event.preventDefault()
    event.stopPropagation()
    onOpenFlyoutWithFocus(group.projectId, event.currentTarget)
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      role={group.isWork ? 'menuitem' : 'menuitemradio'}
      aria-checked={group.isWork ? undefined : group.active}
      aria-current={group.isWork && group.active ? 'page' : undefined}
      aria-haspopup={hasActiveSessions ? 'menu' : undefined}
      aria-expanded={hasActiveSessions ? flyoutOpen : undefined}
      aria-controls={hasActiveSessions && flyoutOpen ? flyoutId : undefined}
      data-project-id={group.projectId}
      data-flyout-open={flyoutOpen ? 'true' : undefined}
      data-has-active-sessions={hasActiveSessions ? 'true' : undefined}
      data-reorderable={reorderable ? 'true' : undefined}
      draggable={reorderable}
      className={joinClasses(
        'project-preview-workspace',
        dragging && 'is-dragging',
        dropPlacement === 'before' && 'is-drop-before',
        dropPlacement === 'after' && 'is-drop-after',
      )}
      onPointerEnter={event => handleEnter(event.currentTarget)}
      onMouseEnter={event => handleEnter(event.currentTarget)}
      onKeyDown={handleKeyDown}
      onDragStart={event => {
        if (!reorderable) return
        onDragStartProject?.(event, group.projectId)
      }}
      onDragOver={event => {
        if (!reorderable) return
        onDragOverProject?.(event, group.projectId)
      }}
      onDrop={event => {
        if (!reorderable) return
        onDropProject?.(event, group.projectId)
      }}
      onDragEnd={event => {
        if (!reorderable) return
        event.stopPropagation()
        onDragEndProject?.()
      }}
      onClick={() => {
        if (isDraggingAny) return
        onDismiss()
        onSelectProject(group.projectId)
      }}
    >
      {reorderable && (
        <span className="project-preview-workspace__grip" aria-hidden="true">
          <GripVertical size={12} />
        </span>
      )}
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

function ProjectSectionHeader({
  sortMode,
  canReorder,
  onOpenSortSettings,
  onHoverHeader,
}: {
  readonly sortMode: DesktopProjectSortMode
  readonly canReorder: boolean
  readonly onOpenSortSettings: () => void
  readonly onHoverHeader: () => void
}) {
  const shortLabel = projectSortModeShortLabel(sortMode)
  return (
    <div
      className="project-preview-section-bar"
      onPointerEnter={onHoverHeader}
      onMouseEnter={onHoverHeader}
    >
      <span className="project-preview-section-bar__label">
        项目{canReorder ? ' · 可拖拽调序' : ''}
      </span>
      <button
        type="button"
        className="project-preview-sort-button"
        aria-label={`当前排序规则：${shortLabel}，前往设置调整`}
        title="在设置中调整项目排序规则"
        onClick={onOpenSortSettings}
      >
        <ArrowUpDown size={11} aria-hidden="true" />
        <span>{shortLabel}</span>
      </button>
    </div>
  )
}

function buildFlyoutSubmenuConfig(options: {
  readonly activeFlyoutGroup: ProjectPreviewGroup | undefined
  readonly flyout: ActiveFlyoutState | null
  readonly flyoutId: string
  readonly busyKey: string | null
  readonly cancelClose: () => void
  readonly scheduleClose: () => void
  readonly closeImmediately: () => void
  readonly onSelectSession: (item: ProjectPreviewSessionItem) => void
  readonly onQuickApproval: (
    key: string,
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => void
  readonly onDismiss: () => void
}) {
  const { activeFlyoutGroup, flyout } = options
  if (activeFlyoutGroup === undefined || flyout === null) return undefined
  return {
    id: options.flyoutId,
    anchor: flyout.anchor,
    focus: flyout.focus,
    className: 'project-preview-flyout',
    label: `${activeFlyoutGroup.name} 活跃会话详情`,
    onPointerEnter: options.cancelClose,
    onMouseEnter: options.cancelClose,
    onPointerLeave: options.scheduleClose,
    onMouseLeave: options.scheduleClose,
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'ArrowLeft') return
      event.preventDefault()
      event.stopPropagation()
      const targetAnchor = flyout.anchor
      options.closeImmediately()
      targetAnchor.focus()
    },
    children: (
      <ProjectFlyoutContent
        group={activeFlyoutGroup}
        busyKey={options.busyKey}
        onSelectSession={options.onSelectSession}
        onQuickApproval={options.onQuickApproval}
        onDismiss={options.onDismiss}
      />
    ),
  }
}

interface ProjectFocusPreviewMenuProps {
  readonly open: boolean
  readonly anchorRef: RefObject<HTMLButtonElement | null>
  readonly groups: readonly ProjectPreviewGroup[]
  readonly workspaceCapability: WorkspaceCapability
  readonly sortMode?: DesktopProjectSortMode | undefined
  readonly inFilesMode?: boolean | undefined
  readonly onSelectProject: (projectId: string) => void
  readonly onSelectSession: (item: ProjectPreviewSessionItem) => void
  readonly onQuickApproval: (
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => Promise<void>
  readonly onReorderProjects?: ((orderedProjectIds: readonly string[]) => void) | undefined
  readonly onCreateProject: () => void
  readonly onOpenProjectManagement: () => void
  readonly onDismiss: () => void
}

function useFlyoutEmptyFocusRestore(options: {
  readonly open: boolean
  readonly flyout: ActiveFlyoutState | null
  readonly activeFlyoutGroup: ProjectPreviewGroup | undefined
  readonly flyoutId: string
  readonly closeImmediately: () => void
}) {
  const { open, flyout, activeFlyoutGroup, flyoutId, closeImmediately } = options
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
}

function resolveWorkGroupForMenu(
  groups: readonly ProjectPreviewGroup[],
  inFilesMode: boolean,
): ProjectPreviewGroup | undefined {
  const rawWorkGroup = groups.find(group => group.isWork)
  if (rawWorkGroup === undefined || !inFilesMode) return rawWorkGroup
  return {
    ...rawWorkGroup,
    subtitle: rawWorkGroup.active ? '当前已在文件模式浏览 Work 目录' : '在文件模式中打开 Work 目录',
  }
}

function useQuickApprovalBusy(
  onQuickApproval: (
    payload: QuickApprovalPayload,
    decision: 'allow-once' | 'reject',
  ) => Promise<void>,
) {
  const [busyKey, setBusyKey] = useState<string | null>(null)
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
  return { busyKey, handleQuickApproval }
}

/** 展开的项目选择器面板：支持按设置规则排序、直接拖拽/键盘手动调序，并在悬停活跃工作区时弹出右侧详情浮层。 */
export function ProjectFocusPreviewMenu({
  open,
  anchorRef,
  groups,
  workspaceCapability,
  sortMode = DEFAULT_DESKTOP_PROJECT_SORT_MODE,
  inFilesMode = false,
  onSelectProject,
  onSelectSession,
  onQuickApproval,
  onReorderProjects,
  onCreateProject,
  onOpenProjectManagement,
  onDismiss,
}: ProjectFocusPreviewMenuProps) {
  const { busyKey, handleQuickApproval } = useQuickApprovalBusy(onQuickApproval)
  const flyoutId = useId()
  const { flyout, cancelClose, closeImmediately, scheduleClose, openForWorkspace } =
    useWorkspaceFlyout(open, flyoutId)

  const workGroup = resolveWorkGroupForMenu(groups, inFilesMode)
  const codeGroups = groups.filter(group => !group.isWork)
  const canReorder = onReorderProjects !== undefined && codeGroups.length > 1
  const reorder = useProjectDragReorder<HTMLButtonElement>({
    active: open,
    orderedIds: codeGroups.map(group => group.projectId),
    onDragBegin: closeImmediately,
    onReorder: onReorderProjects,
  })

  const activeFlyoutGroup =
    open && reorder.draggedId === null && flyout !== null && flyout.anchor.isConnected
      ? groups.find(group => group.projectId === flyout.projectId && group.sessions.length > 0)
      : undefined

  useFlyoutEmptyFocusRestore({
    open,
    flyout,
    activeFlyoutGroup,
    flyoutId,
    closeImmediately,
  })

  const submenu = buildFlyoutSubmenuConfig({
    activeFlyoutGroup,
    flyout,
    flyoutId,
    busyKey,
    cancelClose,
    scheduleClose,
    closeImmediately,
    onSelectSession,
    onQuickApproval: handleQuickApproval,
    onDismiss,
  })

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
      {workGroup !== undefined && (
        <>
          <WorkspaceMenuRow
            group={workGroup}
            flyoutOpen={activeFlyoutGroup?.projectId === workGroup.projectId}
            flyoutId={flyoutId}
            reorderable={false}
            isDraggingAny={reorder.draggedId !== null}
            dragging={false}
            dropPlacement={undefined}
            onSelectProject={onSelectProject}
            onHoverWorkspace={(projectId, anchor) => openForWorkspace(projectId, anchor, false)}
            onOpenFlyoutWithFocus={(projectId, anchor) => openForWorkspace(projectId, anchor, true)}
            onScheduleCloseFlyout={scheduleClose}
            onDismiss={onDismiss}
          />
          {codeGroups.length > 0 && <hr className="project-preview-divider" />}
        </>
      )}
      {codeGroups.length > 0 && (
        <ProjectSectionHeader
          sortMode={sortMode}
          canReorder={canReorder}
          onHoverHeader={scheduleClose}
          onOpenSortSettings={() => {
            onOpenProjectManagement()
            onDismiss()
          }}
        />
      )}
      {groups.length === 0 ? (
        <p className="project-focus-menu__empty">尚未打开任何代码项目</p>
      ) : (
        codeGroups.map(group => (
          <WorkspaceMenuRow
            key={group.projectId}
            group={group}
            flyoutOpen={activeFlyoutGroup?.projectId === group.projectId}
            flyoutId={flyoutId}
            reorderable={canReorder}
            isDraggingAny={reorder.draggedId !== null}
            dragging={reorder.draggedId === group.projectId}
            dropPlacement={
              reorder.dropPreview?.targetId === group.projectId
                ? reorder.dropPreview.placement
                : undefined
            }
            buttonRef={node => {
              reorder.setItemRef(group.projectId, node)
            }}
            onSelectProject={onSelectProject}
            onHoverWorkspace={(projectId, anchor) => openForWorkspace(projectId, anchor, false)}
            onOpenFlyoutWithFocus={(projectId, anchor) => openForWorkspace(projectId, anchor, true)}
            onScheduleCloseFlyout={scheduleClose}
            onDismiss={onDismiss}
            onDragStartProject={reorder.startDrag}
            onDragOverProject={reorder.dragOver}
            onDropProject={reorder.dropOn}
            onDragEndProject={reorder.endDrag}
            onMoveProjectByKeyboard={reorder.moveByKeyboard}
          />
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
