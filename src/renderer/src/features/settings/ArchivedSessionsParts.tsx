/**
 * 已归档会话设置页的展示子组件：提供单条归档会话行、项目分组容器、永久删除确认弹窗与未归属历史会话区块。
 * 运行在 renderer；纯展示与回调透传，不直接持有后台订阅或 Store 写入。
 */
import { Checkbox, Modal } from 'antd'
import {
  Archive,
  ArchiveRestore,
  Briefcase,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  MessageSquare,
  Trash2,
} from 'lucide-react'
import type { ArchivedProjectGroup } from '../../domain/archived-sessions.ts'
import { relativeTime, sessionTitle, type SessionSummary } from '../../domain/session.ts'
import { CapabilityNotice, SettingsButton } from './SettingsPrimitives.tsx'

/** 单条已归档会话的展示模型。 */
export interface ArchivedRowItem {
  readonly id: string
  readonly session: SessionSummary | undefined
  readonly title: string
  readonly project: string
  readonly pathLabel: string | null
}

/** 经搜索过滤后的单个项目归档分组。 */
export interface VisibleArchivedGroup {
  readonly group: ArchivedProjectGroup
  readonly rows: readonly ArchivedRowItem[]
}

function ArchivedSessionRow({
  row,
  checked,
  disabled,
  canRestore,
  onToggle,
  onRestore,
  onDelete,
}: {
  readonly row: ArchivedRowItem
  readonly checked: boolean
  readonly disabled: boolean
  readonly canRestore: boolean
  onToggle(checked: boolean): void
  onRestore(): void
  onDelete(): void
}) {
  const { id, session, title, pathLabel } = row
  return (
    <li data-session-id={id} data-selected={checked || undefined}>
      <Checkbox
        aria-label={`选择归档会话: ${title}`}
        checked={checked}
        disabled={disabled}
        onChange={event => {
          onToggle(event.target.checked)
        }}
      />
      <div className="settings-archive-copy">
        <strong title={title}>{title}</strong>
        <div className="settings-archive-meta">
          {pathLabel !== null && (
            <span className="settings-archive-project" title={session?.cwd ?? pathLabel}>
              <Folder size={12} aria-hidden="true" />
              <span>{pathLabel}</span>
            </span>
          )}
          {session && (
            <span className="settings-archive-time">{relativeTime(session.updatedAt)}</span>
          )}
        </div>
      </div>
      <div className="settings-archive-actions">
        <SettingsButton
          variant="subtle"
          aria-label={`恢复会话: ${title}`}
          disabled={disabled || !canRestore}
          icon={<ArchiveRestore size={14} aria-hidden="true" />}
          onClick={onRestore}
        >
          恢复
        </SettingsButton>
        <SettingsButton
          variant="danger"
          aria-label={`永久删除会话: ${title}`}
          disabled={disabled}
          icon={<Trash2 size={14} aria-hidden="true" />}
          onClick={onDelete}
        >
          永久删除
        </SettingsButton>
      </div>
    </li>
  )
}

function resolveGroupIcon(group: VisibleArchivedGroup['group']) {
  if (group.isWork) return Briefcase
  if (group.isFallback) return Archive
  return Folder
}

/** 单个项目的归档会话分组区块：顶部展示项目名称、路径与组级勾选，下方列出该项目的归档会话。 */
export function ArchivedProjectGroupSection({
  item,
  collapsed,
  selected,
  progress,
  archivingIds,
  onToggleCollapse,
  onToggleGroupSelection,
  onToggleRowSelection,
  onRestore,
  onDelete,
}: {
  readonly item: VisibleArchivedGroup
  readonly collapsed: boolean
  readonly selected: ReadonlySet<string>
  readonly progress: number | null
  readonly archivingIds: readonly string[]
  onToggleCollapse(): void
  onToggleGroupSelection(checked: boolean): void
  onToggleRowSelection(id: string, checked: boolean): void
  onRestore(id: string): void
  onDelete(row: { id: string; title: string }): void
}) {
  const { group, rows } = item
  const selectedInGroup = rows.filter(row => selected.has(row.id)).length
  const allSelected = rows.length > 0 && selectedInGroup === rows.length
  const indeterminate = selectedInGroup > 0 && selectedInGroup < rows.length
  const GroupIcon = resolveGroupIcon(group)

  return (
    <section
      className="settings-archive-group"
      role="group"
      data-archive-project-id={group.id}
      aria-label={`项目 ${group.name} 的归档会话`}
    >
      <div className="settings-archive-group__header">
        <Checkbox
          aria-label={`选择项目 ${group.name} 的全部归档会话`}
          checked={allSelected}
          indeterminate={indeterminate}
          disabled={progress !== null}
          onChange={event => {
            onToggleGroupSelection(event.target.checked)
          }}
        />
        <button
          type="button"
          className="settings-archive-group__toggle"
          aria-expanded={!collapsed}
          onClick={onToggleCollapse}
        >
          {collapsed ? (
            <ChevronRight size={14} aria-hidden="true" />
          ) : (
            <ChevronDown size={14} aria-hidden="true" />
          )}
          <GroupIcon size={14} className="settings-archive-group__icon" aria-hidden="true" />
          <strong className="settings-archive-group__name" title={group.name}>
            {group.name}
          </strong>
          <span className="settings-archive-group__count">{String(rows.length)} 项</span>
          {group.displayPath !== '' && (
            <small className="settings-archive-group__path" title={group.displayPath}>
              {group.displayPath}
            </small>
          )}
        </button>
      </div>
      {!collapsed && (
        <ul className="settings-archive-list" aria-label={`${group.name} 的归档会话列表`}>
          {rows.map(row => (
            <ArchivedSessionRow
              key={row.id}
              row={row}
              checked={selected.has(row.id)}
              disabled={progress !== null || archivingIds.includes(row.id)}
              canRestore={row.session !== undefined}
              onToggle={isChecked => {
                onToggleRowSelection(row.id, isChecked)
              }}
              onRestore={() => {
                onRestore(row.id)
              }}
              onDelete={() => {
                onDelete({ id: row.id, title: row.title })
              }}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

/** 永久删除单个或批量归档会话的确认对话框。 */
export function ArchivedDeleteModal({
  deleting,
  progress,
  deleteError,
  onCancel,
  onConfirm,
}: {
  readonly deleting: readonly { id: string; title: string }[] | null
  readonly progress: number | null
  readonly deleteError: string | null
  onCancel(): void
  onConfirm(): void
}) {
  return (
    <Modal
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
      }}
      title={
        deleting && deleting.length > 1
          ? `永久删除 ${deleting.length} 个归档会话？`
          : '永久删除会话？'
      }
      open={deleting !== null}
      centered
      destroyOnHidden
      width={440}
      okText="永久删除"
      cancelText="取消"
      okButtonProps={{ danger: true }}
      confirmLoading={progress !== null}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <div className="settings-archive-modal-body">
        <p>
          {deleting?.length === 1
            ? `“${deleting[0]?.title}”的会话记录`
            : `所选 ${deleting?.length ?? 0} 个归档会话的记录`}
          将永久删除，无法恢复。仍在执行的任务会先停止，项目文件不受影响。
        </p>
        {deleting && deleting.length > 1 && (
          <ul className="settings-archive-delete-list">
            {deleting.map(row => (
              <li key={row.id}>{row.title}</li>
            ))}
          </ul>
        )}
        {progress !== null && (
          <p className="settings-archive-progress" role="status">
            已处理 {progress} / {deleting?.length ?? 0} 项
          </p>
        )}
        {deleteError !== null && (
          <CapabilityNotice title="删除未完成" tone="error">
            {deleteError}
          </CapabilityNotice>
        )}
      </div>
    </Modal>
  )
}

/** 未归属历史会话区块：收纳已移除项目或早期未绑定项目的残留会话。 */
export function OrphanSessionsSection({
  sessions,
  canArchive,
  archivingIds,
  canCreateWorkspace,
  onOpenSession,
  onArchiveSession,
  onRestoreDirectory,
}: {
  readonly sessions: readonly SessionSummary[]
  readonly canArchive: boolean
  readonly archivingIds: readonly string[]
  readonly canCreateWorkspace: boolean
  onOpenSession(sessionId: string): void
  onArchiveSession(sessionId: string): void
  onRestoreDirectory(cwd: string): void
}) {
  if (sessions.length === 0) return null
  return (
    <section className="settings-orphan-section" aria-label="未归属历史会话">
      <header className="settings-orphan-header">
        <div className="settings-heading-title-row">
          <h3>未归属历史会话</h3>
          <span className="settings-count-pill">共 {sessions.length} 项</span>
        </div>
        <p>
          已移除项目或早期未绑定项目的历史对话不会显示在左侧栏，可在此直接打开、归档或恢复原目录为项目。
        </p>
      </header>
      <ul className="settings-archive-list" aria-label="未归属历史会话列表">
        {sessions.map(session => {
          const title = sessionTitle(session)
          const cwd = session.cwd
          return (
            <li key={session.sessionId} data-orphan-session-id={session.sessionId}>
              <div className="settings-archive-copy">
                <strong title={title}>{title}</strong>
                <div className="settings-archive-meta">
                  <span className="settings-archive-project" title={cwd ?? '无项目目录记录'}>
                    <Folder size={12} aria-hidden="true" />
                    <span>{cwd ?? '无项目目录记录'}</span>
                  </span>
                  <span className="settings-archive-time">{relativeTime(session.updatedAt)}</span>
                </div>
              </div>
              <div className="settings-archive-actions">
                <SettingsButton
                  variant="subtle"
                  icon={<MessageSquare size={14} aria-hidden="true" />}
                  onClick={() => {
                    onOpenSession(session.sessionId)
                  }}
                >
                  打开查看
                </SettingsButton>
                {cwd !== undefined && cwd !== '' && canCreateWorkspace && (
                  <SettingsButton
                    variant="subtle"
                    icon={<FolderPlus size={14} aria-hidden="true" />}
                    onClick={() => {
                      onRestoreDirectory(cwd)
                    }}
                  >
                    添加原目录
                  </SettingsButton>
                )}
                {canArchive && (
                  <SettingsButton
                    variant="subtle"
                    disabled={archivingIds.includes(session.sessionId)}
                    icon={<Archive size={14} aria-hidden="true" />}
                    onClick={() => {
                      onArchiveSession(session.sessionId)
                    }}
                  >
                    归档
                  </SettingsButton>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
