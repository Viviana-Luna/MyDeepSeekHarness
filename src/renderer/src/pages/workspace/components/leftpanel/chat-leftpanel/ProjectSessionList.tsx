/**
 * 左侧单一工作区会话列表视图子组件：提供对话内「Code／Work」模式切换、空状态引导、空间操作菜单、置顶列表以及原生/ACP 扁平会话列表。
 * 运行在 renderer；仅承担展示与拖拽预览分发，业务状态更新交由上层导航容器处理。
 */
import type {
  SessionArchiveCapability,
  WorkspaceCapability,
} from '../../../../../models/workspace/store.ts'
import {
  Briefcase,
  Ellipsis,
  FolderOpen,
  FolderPlus,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { type DragEvent, type RefObject } from 'react'
import {
  isWorkProject,
  projectPathBadge,
  type ProjectSummary,
} from '../../../../../domain/project.ts'
import type { SessionSummary } from '../../../../../domain/session.ts'
import type { AcpHistorySessionItem } from '../../../../../features/acp/acp-types.ts'
import { AnchoredMenu } from '../../../../../shared/ui/AnchoredMenu.tsx'
import { ElasticPress } from '../../../../../shared/ui/ElasticPress.tsx'
import { AcpSessionRow, type AcpDeleteTarget, type MixedProjectEntry } from './ChatLeftAcpItems.tsx'
import { ProjectActionDialog, type ProjectDialogAction } from './ChatLeftDialogs.tsx'
import { SessionNavigationRow } from './SessionNavigationRow.tsx'
import { mixedEntryOrderKey } from './project-session-order.ts'

/** 列表拖拽放置位置预览。 */
export type DropPreview = {
  readonly targetId: string
  readonly placement: 'before' | 'after'
}

/** 正在拖拽中的会话项信息。 */
export interface DraggedSessionState {
  readonly entryKey: string
  readonly nativeSessionId: string | null
}

function isWindowsPlatform(): boolean {
  const explicit = document.documentElement.dataset.platform
  if (explicit !== undefined) return explicit === 'win32'
  return /win/iu.test(navigator.userAgent)
}

/** 根据指针纵坐标计算拖拽放置到目标行之前或之后。 */
export function dropPlacementFor(event: DragEvent<HTMLElement>): DropPreview['placement'] {
  const bounds = event.currentTarget.getBoundingClientRect()
  return event.clientY >= bounds.top + bounds.height / 2 ? 'after' : 'before'
}

function emptyListMessage(totalCount: number, spaceKind: 'project' | 'work'): string {
  if (totalCount > 0) return '当前会话都已置顶'
  if (spaceKind === 'work') {
    return '开始一条 Work 对话吧，可直接处理文档、网页、数据库或 SSH 任务'
  }
  return '这个项目还没有聊天，点击右上角新建对话'
}

/** 当前选中工作区或工作空间右上角更多操作菜单。 */
export function ProjectSpaceMenu({
  space,
  menuOpen,
  anchorRef,
  acpEnabled,
  acpLoadingHistory,
  onDismiss,
  onCreateSession,
  onOpenRename,
  onOpenRemove,
  onReveal,
  onRefreshAcpHistory,
}: {
  readonly space: ProjectSummary
  readonly menuOpen: boolean
  readonly anchorRef: RefObject<HTMLButtonElement | null>
  readonly acpEnabled: boolean
  readonly acpLoadingHistory: boolean
  readonly onDismiss: () => void
  readonly onCreateSession: () => void
  readonly onOpenRename: () => void
  readonly onOpenRemove: () => void
  readonly onReveal: () => void
  readonly onRefreshAcpHistory: () => void
}) {
  const isWork = isWorkProject(space)
  const revealLabel = isWindowsPlatform() ? '在资源管理器中显示' : '在 Finder 中显示'
  return (
    <AnchoredMenu
      open={menuOpen}
      anchorRef={anchorRef}
      side="bottom"
      align="end"
      className="project-menu"
      label={isWork ? '工作空间操作' : `${space.name}的项目操作`}
      onDismiss={onDismiss}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onCreateSession()
          onDismiss()
        }}
      >
        <MessageSquarePlus size={15} aria-hidden="true" />
        新建聊天
      </button>
      {!isWork && (
        <button
          type="button"
          role="menuitem"
          disabled={space.source !== 'workspace'}
          aria-disabled={space.source !== 'workspace'}
          onClick={() => {
            onOpenRename()
            onDismiss()
          }}
        >
          <Pencil size={15} aria-hidden="true" />
          编辑项目
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        disabled={space.projectAccessId === undefined}
        aria-disabled={space.projectAccessId === undefined}
        onClick={() => {
          onReveal()
          onDismiss()
        }}
      >
        <FolderOpen size={15} aria-hidden="true" />
        {revealLabel}
      </button>
      {acpEnabled && (
        <button
          type="button"
          role="menuitem"
          disabled={acpLoadingHistory}
          onClick={() => {
            onRefreshAcpHistory()
            onDismiss()
          }}
        >
          <RefreshCw
            size={14}
            className={acpLoadingHistory ? 'spin' : undefined}
            aria-hidden="true"
          />
          刷新外部代理历史
        </button>
      )}
      {!isWork && (
        <>
          <hr />
          <button
            className="project-menu__danger"
            type="button"
            role="menuitem"
            disabled={space.source !== 'workspace'}
            aria-disabled={space.source !== 'workspace'}
            onClick={() => {
              onOpenRemove()
              onDismiss()
            }}
          >
            <Trash2 size={15} aria-hidden="true" />
            删除项目
          </button>
        </>
      )}
    </AnchoredMenu>
  )
}

/** 尚未添加代码项目时的空状态引导，支持打开项目目录或进入无项目工作对话。 */
export function NoProjectEmptyState({
  workspaceCapability,
  onCreateWorkspace,
  onEnterWorkMode,
}: {
  readonly workspaceCapability: WorkspaceCapability
  readonly onCreateWorkspace: () => void
  readonly onEnterWorkMode: () => void
}) {
  return (
    <div className="navigation-empty navigation-empty--actions">
      <strong>还没有打开项目</strong>
      <span>打开一个本地项目文件夹，或切换到「Work」开始日常文档、调研与跨工具协作。</span>
      <div className="navigation-empty__buttons">
        {workspaceCapability === 'available' && (
          <button type="button" className="navigation-empty__primary" onClick={onCreateWorkspace}>
            <FolderPlus size={14} aria-hidden="true" />
            打开项目目录
          </button>
        )}
        <button type="button" className="navigation-empty__secondary" onClick={onEnterWorkMode}>
          <Briefcase size={14} aria-hidden="true" />
          进入 Work 对话
        </button>
      </div>
    </div>
  )
}

/** 置顶会话区块，仅展示当前活跃工作空间下的置顶会话。 */
export function PinnedSessionsSection({
  pinnedSessions,
  space,
  selectedSessionId,
  isAcpView,
  archiveCapability,
  archivingSessionIds,
  onSelectSession,
  onTogglePinnedSession,
  onArchiveSession,
  onRenameRequest,
  onForkSession,
}: {
  readonly pinnedSessions: readonly SessionSummary[]
  readonly space: ProjectSummary
  readonly selectedSessionId: string | null
  readonly isAcpView: boolean
  readonly archiveCapability: SessionArchiveCapability
  readonly archivingSessionIds: readonly string[]
  readonly onSelectSession: (sessionId: string) => void
  readonly onTogglePinnedSession: (sessionId: string) => void
  readonly onArchiveSession: (sessionId: string) => void
  readonly onRenameRequest: (sessionId: string) => void
  readonly onForkSession: (sessionId: string) => void
}) {
  if (pinnedSessions.length === 0) return null
  return (
    <section className="pinned-session-group" aria-labelledby="pinned-session-heading">
      <h2 className="session-navigation__section-title" id="pinned-session-heading">
        置顶
      </h2>
      <div className="pinned-session-list" role="group" aria-label="置顶聊天">
        {pinnedSessions.map(session => (
          <SessionNavigationRow
            key={session.sessionId}
            session={session}
            projectId={space.id}
            pathBadge={projectPathBadge(space, session.cwd)}
            selected={!isAcpView && session.sessionId === selectedSessionId}
            pinned
            archiveCapability={archiveCapability}
            archiving={archivingSessionIds.includes(session.sessionId)}
            onSelectSession={onSelectSession}
            onTogglePinnedSession={onTogglePinnedSession}
            onArchiveSession={onArchiveSession}
            onRenameRequest={onRenameRequest}
            onForkSession={onForkSession}
          />
        ))}
      </div>
    </section>
  )
}

/** 扁平化的单空间会话列表，统一渲染原生会话与外部 ACP 代理会话并支持同空间内排序。 */
export function SessionFlatList({
  spaceKind,
  space,
  mixedEntries,
  totalCount,
  selectedSessionId,
  isAcpView,
  archiveCapability,
  archivingSessionIds,
  acpActiveSessionId,
  acpBusy,
  draggedSession,
  dropPreview,
  onSelectSession,
  onTogglePinnedSession,
  onArchiveSession,
  onRenameRequest,
  onForkSession,
  onSelectAcpLive,
  onOpenAcpHistory,
  onRequestAcpDelete,
  onStartDrag,
  onDragOverEntry,
  onDropEntry,
  onEndDrag,
}: {
  readonly spaceKind: 'project' | 'work'
  readonly space: ProjectSummary
  readonly mixedEntries: readonly MixedProjectEntry[]
  readonly totalCount: number
  readonly selectedSessionId: string | null
  readonly isAcpView: boolean
  readonly archiveCapability: SessionArchiveCapability
  readonly archivingSessionIds: readonly string[]
  readonly acpActiveSessionId: string | null
  readonly acpBusy: boolean
  readonly draggedSession: DraggedSessionState | null
  readonly dropPreview: DropPreview | null
  readonly onSelectSession: (sessionId: string) => void
  readonly onTogglePinnedSession: (sessionId: string) => void
  readonly onArchiveSession: (sessionId: string) => void
  readonly onRenameRequest: (sessionId: string) => void
  readonly onForkSession: (sessionId: string) => void
  readonly onSelectAcpLive: (sessionId: string) => void
  readonly onOpenAcpHistory: (item: AcpHistorySessionItem) => void
  readonly onRequestAcpDelete: (target: AcpDeleteTarget) => void
  readonly onStartDrag: (next: DraggedSessionState) => void
  readonly onDragOverEntry: (preview: DropPreview | null) => void
  readonly onDropEntry: (event: DragEvent<HTMLDivElement>, targetEntryKey: string) => void
  readonly onEndDrag: () => void
}) {
  return (
    <div
      className="project-session-list project-session-list--flat"
      role="group"
      aria-label={`${space.name}的会话`}
    >
      {mixedEntries.map(item => {
        const entryOrderKey = mixedEntryOrderKey(item)
        const canReorderRow = mixedEntries.length > 1
        const rowDropPlacement =
          dropPreview?.targetId === entryOrderKey ? dropPreview.placement : undefined
        if (item.kind === 'acp') {
          return (
            <AcpSessionRow
              key={item.entry.key}
              entry={item.entry}
              entryOrderKey={entryOrderKey}
              projectId={space.id}
              selected={
                isAcpView && item.entry.kind === 'live' && item.entry.id === acpActiveSessionId
              }
              disabled={acpBusy}
              reorderable={canReorderRow}
              dragging={draggedSession?.entryKey === entryOrderKey}
              dropPlacement={rowDropPlacement}
              onSelectLive={onSelectAcpLive}
              onOpenHistory={onOpenAcpHistory}
              onRequestDelete={onRequestAcpDelete}
              onDragEntry={(event, entryKey) => {
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', entryKey)
                onStartDrag({ entryKey, nativeSessionId: null })
              }}
              onDragEntryOver={event => {
                if (draggedSession === null) return
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                onDragOverEntry(
                  draggedSession.entryKey !== entryOrderKey
                    ? { targetId: entryOrderKey, placement: dropPlacementFor(event) }
                    : null,
                )
              }}
              onDropEntry={(event, entryKey) => {
                onDropEntry(event, entryKey)
              }}
              onDragEntryEnd={onEndDrag}
            />
          )
        }
        const { session } = item
        return (
          <SessionNavigationRow
            key={session.sessionId}
            session={session}
            projectId={space.id}
            pathBadge={projectPathBadge(space, session.cwd)}
            selected={!isAcpView && session.sessionId === selectedSessionId}
            pinned={false}
            archiveCapability={archiveCapability}
            archiving={archivingSessionIds.includes(session.sessionId)}
            onSelectSession={onSelectSession}
            onTogglePinnedSession={onTogglePinnedSession}
            onArchiveSession={onArchiveSession}
            reorderable={space.source === 'workspace' || canReorderRow}
            dragging={draggedSession?.entryKey === entryOrderKey}
            dropPlacement={rowDropPlacement}
            onRenameRequest={onRenameRequest}
            onForkSession={onForkSession}
            onDragSession={(event, sessionId) => {
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('text/plain', sessionId)
              onStartDrag({ entryKey: entryOrderKey, nativeSessionId: sessionId })
            }}
            onDragSessionOver={event => {
              if (draggedSession === null) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              onDragOverEntry(
                draggedSession.entryKey !== entryOrderKey
                  ? { targetId: entryOrderKey, placement: dropPlacementFor(event) }
                  : null,
              )
            }}
            onDropSession={event => {
              onDropEntry(event, entryOrderKey)
            }}
            onDragSessionEnd={onEndDrag}
          />
        )
      })}
      {mixedEntries.length === 0 && (
        <span className="session-list__empty">{emptyListMessage(totalCount, spaceKind)}</span>
      )}
    </div>
  )
}

/** 单空间列表头部：展示“会话”或“Work 会话”标题以及更多操作与新建对话按钮。 */
export function SpaceSectionHeader({
  headerTitle,
  spaceName,
  createLabel,
  menuOpen,
  anchorRef,
  onToggleMenu,
  onCreateSession,
}: {
  readonly headerTitle: string
  readonly spaceName: string
  readonly createLabel: string
  readonly menuOpen: boolean
  readonly anchorRef: RefObject<HTMLButtonElement | null>
  onToggleMenu(): void
  onCreateSession(): void
}) {
  return (
    <header className="project-section-heading">
      <h2>{headerTitle}</h2>
      <div>
        <ElasticPress>
          <button
            ref={anchorRef}
            className="icon-button"
            type="button"
            aria-label={`${spaceName}更多操作`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={onToggleMenu}
          >
            <Ellipsis size={15} aria-hidden="true" />
          </button>
        </ElasticPress>
        <ElasticPress>
          <button
            className="icon-button"
            type="button"
            aria-label={createLabel}
            title={createLabel}
            onClick={onCreateSession}
          >
            <MessageSquarePlus size={15} aria-hidden="true" />
          </button>
        </ElasticPress>
      </div>
    </header>
  )
}

/** 当前选中工作区或 Work 空间导航主体与弹窗参数。 */
export interface SpaceNavigationBodyProps {
  readonly spaceKind: 'project' | 'work'
  readonly space: ProjectSummary
  readonly pinnedSessions: readonly SessionSummary[]
  readonly mixedEntries: readonly MixedProjectEntry[]
  readonly totalCount: number
  readonly selectedSessionId: string | null
  readonly isAcpView: boolean
  readonly archiveCapability: SessionArchiveCapability
  readonly archivingSessionIds: readonly string[]
  readonly acpEnabled: boolean
  readonly acpActiveSessionId: string | null
  readonly acpBusy: boolean
  readonly acpLoadingHistory: boolean
  readonly menuOpen: boolean
  readonly spaceMenuAnchor: RefObject<HTMLButtonElement | null>
  readonly dialogAction: ProjectDialogAction | null
  readonly draggedSession: DraggedSessionState | null
  readonly dropPreview: DropPreview | null
  readonly onSelectSession: (sessionId: string) => void
  readonly onTogglePinnedSession: (sessionId: string) => void
  readonly onArchiveSession: (sessionId: string) => void
  readonly onCreateSession: (spaceId: string) => void
  readonly onEditProject?: ((spaceId: string) => void) | undefined
  readonly onRequestDeleteProject?: ((space: ProjectSummary) => void) | undefined
  readonly onRenameWorkspace: (spaceId: string, title: string) => Promise<boolean>
  readonly onRemoveWorkspace: (spaceId: string) => Promise<boolean>
  readonly onRevealProject: (spaceId: string) => void
  readonly onForkSession: (sessionId: string) => Promise<boolean>
  readonly onSelectAcpLive: (sessionId: string) => void
  readonly onOpenAcpHistory: (item: AcpHistorySessionItem) => void
  readonly onRequestAcpDelete: (target: AcpDeleteTarget) => void
  readonly onRefreshAcpHistory: () => void
  readonly onToggleMenu: () => void
  readonly onDismissMenu: () => void
  readonly onOpenDialog: (action: ProjectDialogAction | null) => void
  readonly onRenameRequest: (sessionId: string) => void
  readonly onStartDrag: (next: DraggedSessionState) => void
  readonly onDragOverEntry: (preview: DropPreview | null) => void
  readonly onDropEntry: (event: DragEvent<HTMLDivElement>, targetEntryKey: string) => void
  readonly onEndDrag: () => void
}

/** 渲染单个选中工作区（代码项目或 Work）的置顶区、头部操作栏、扁平会话列表及空间弹窗。 */
export function SpaceNavigationBody(props: SpaceNavigationBodyProps) {
  const { spaceKind, space, menuOpen, spaceMenuAnchor, dialogAction } = props
  return (
    <>
      <PinnedSessionsSection
        pinnedSessions={props.pinnedSessions}
        space={space}
        selectedSessionId={props.selectedSessionId}
        isAcpView={props.isAcpView}
        archiveCapability={props.archiveCapability}
        archivingSessionIds={props.archivingSessionIds}
        onSelectSession={props.onSelectSession}
        onTogglePinnedSession={props.onTogglePinnedSession}
        onArchiveSession={props.onArchiveSession}
        onRenameRequest={props.onRenameRequest}
        onForkSession={sessionId => {
          void props.onForkSession(sessionId)
        }}
      />
      <SpaceSectionHeader
        headerTitle={spaceKind === 'work' ? 'Work 会话' : '会话'}
        spaceName={space.name}
        createLabel={spaceKind === 'work' ? '新建 Work 对话' : '新建聊天'}
        menuOpen={menuOpen}
        anchorRef={spaceMenuAnchor}
        onToggleMenu={props.onToggleMenu}
        onCreateSession={() => {
          props.onCreateSession(space.id)
        }}
      />
      <SessionFlatList
        spaceKind={spaceKind}
        space={space}
        mixedEntries={props.mixedEntries}
        totalCount={props.totalCount}
        selectedSessionId={props.selectedSessionId}
        isAcpView={props.isAcpView}
        archiveCapability={props.archiveCapability}
        archivingSessionIds={props.archivingSessionIds}
        acpActiveSessionId={props.acpActiveSessionId}
        acpBusy={props.acpBusy}
        draggedSession={props.draggedSession}
        dropPreview={props.dropPreview}
        onSelectSession={props.onSelectSession}
        onTogglePinnedSession={props.onTogglePinnedSession}
        onArchiveSession={props.onArchiveSession}
        onRenameRequest={props.onRenameRequest}
        onForkSession={sessionId => {
          void props.onForkSession(sessionId)
        }}
        onSelectAcpLive={props.onSelectAcpLive}
        onOpenAcpHistory={props.onOpenAcpHistory}
        onRequestAcpDelete={props.onRequestAcpDelete}
        onStartDrag={props.onStartDrag}
        onDragOverEntry={props.onDragOverEntry}
        onDropEntry={props.onDropEntry}
        onEndDrag={props.onEndDrag}
      />
      <ProjectSpaceMenu
        space={space}
        menuOpen={menuOpen}
        anchorRef={spaceMenuAnchor}
        acpEnabled={props.acpEnabled}
        acpLoadingHistory={props.acpLoadingHistory}
        onDismiss={props.onDismissMenu}
        onCreateSession={() => {
          props.onCreateSession(space.id)
        }}
        onOpenRename={() => {
          if (space.managedProjectId !== undefined && props.onEditProject !== undefined) {
            props.onEditProject(space.id)
          } else {
            props.onOpenDialog('rename')
          }
        }}
        onOpenRemove={() => {
          if (space.managedProjectId !== undefined && props.onRequestDeleteProject !== undefined) {
            props.onRequestDeleteProject(space)
          } else {
            props.onOpenDialog('remove')
          }
        }}
        onReveal={() => {
          props.onRevealProject(space.id)
        }}
        onRefreshAcpHistory={props.onRefreshAcpHistory}
      />
      <ProjectActionDialog
        action={dialogAction}
        project={space}
        onClose={() => {
          props.onOpenDialog(null)
        }}
        onRename={props.onRenameWorkspace}
        onRemove={props.onRemoveWorkspace}
      />
    </>
  )
}
