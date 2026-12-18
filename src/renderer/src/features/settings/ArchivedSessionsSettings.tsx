/**
 * 已归档会话设置页：按项目分组展示归档会话（先显示项目，再展开项目下的归档列表），
 * 支持按项目/会话标题筛选、项目级或全局批量删除、单个恢复、永久删除确认及未归属历史会话清理。
 * 运行在 renderer；恢复和删除均通过工作台 Store 调用核心接口，卸载时取消过期状态写入。
 */
import { Checkbox } from 'antd'
import { Archive, LoaderCircle, RotateCw, Search, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  groupArchivedSessionsByProject,
  type ArchivedProjectGroup,
} from '../../domain/archived-sessions.ts'
import { projectPathBadge, type ProjectSummary } from '../../domain/project.ts'
import { sessionTitle, type SessionSummary } from '../../domain/session.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import {
  ArchivedDeleteModal,
  ArchivedProjectGroupSection,
  OrphanSessionsSection,
  type ArchivedRowItem,
  type VisibleArchivedGroup,
} from './ArchivedSessionsParts.tsx'
import {
  CapabilityNotice,
  SettingsButton,
  SettingsInput,
  SettingsPanel,
} from './SettingsPrimitives.tsx'

function buildVisibleArchiveGroups(options: {
  readonly groups: readonly ArchivedProjectGroup[]
  readonly projectsById: ReadonlyMap<string, ProjectSummary>
  readonly archivedById: ReadonlyMap<string, SessionSummary>
  readonly search: string
}): readonly VisibleArchivedGroup[] {
  const { groups, projectsById, archivedById, search } = options
  const result: VisibleArchivedGroup[] = []
  for (const group of groups) {
    const ownerProject = projectsById.get(group.id)
    const allRows: ArchivedRowItem[] = group.sessions.map(item => {
      const realSession = archivedById.get(item.sessionId)
      return {
        id: item.sessionId,
        session: realSession,
        title: realSession === undefined ? '未命名会话' : sessionTitle(realSession),
        project: group.name,
        pathLabel: projectPathBadge(ownerProject, realSession?.cwd),
      }
    })
    const groupHaystack = group.isFallback
      ? group.name
      : `${group.name}\n${group.displayPath}\n${group.paths.join('\n')}`
    const groupMatches = search === '' || groupHaystack.toLocaleLowerCase().includes(search)
    const rows = groupMatches
      ? allRows
      : allRows.filter(row =>
          `${row.title}\n${row.project}\n${row.pathLabel ?? ''}`
            .toLocaleLowerCase()
            .includes(search),
        )
    if (rows.length > 0) result.push({ group, rows })
  }
  return result
}

/** 已归档会话管理设置页：先按项目归组展示，再在项目下方列出归档会话，支持筛选、恢复与清理。 */
export function ArchivedSessionsSettings() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [query, setQuery] = useState('')
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set())
  const [deleting, setDeleting] = useState<readonly { id: string; title: string }[] | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [progress, setProgress] = useState<number | null>(null)
  const deletingRef = useRef(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    void store.refreshSessions()
    return () => {
      alive.current = false
    }
  }, [store])

  useEffect(() => {
    setSelected(
      current => new Set([...current].filter(id => snapshot.archivedSessionIds.includes(id))),
    )
  }, [snapshot.archivedSessionIds])

  const archivedById = useMemo(
    () => new Map(snapshot.archivedSessions.map(session => [session.sessionId, session])),
    [snapshot.archivedSessions],
  )
  const projectsById = useMemo(
    () => new Map(snapshot.projects.map(project => [project.id, project])),
    [snapshot.projects],
  )
  const projectGroups = useMemo(
    () =>
      groupArchivedSessionsByProject({
        archivedSessionIds: snapshot.archivedSessionIds,
        archivedSessions: snapshot.archivedSessions,
        projects: snapshot.projects,
        workProject: snapshot.workProject,
        workspaces: snapshot.workspaces,
      }),
    [
      snapshot.archivedSessionIds,
      snapshot.archivedSessions,
      snapshot.projects,
      snapshot.workProject,
      snapshot.workspaces,
    ],
  )
  const search = query.trim().toLocaleLowerCase()
  const visibleGroups = useMemo(
    () =>
      buildVisibleArchiveGroups({
        groups: projectGroups,
        projectsById,
        archivedById,
        search,
      }),
    [archivedById, projectGroups, projectsById, search],
  )
  const totalCount = snapshot.archivedSessionIds.length
  const visibleRows = useMemo(() => visibleGroups.flatMap(item => [...item.rows]), [visibleGroups])
  const available = snapshot.sessionArchiveCapability === 'available'
  const selectedRows = visibleRows.filter(row => selected.has(row.id))

  const confirmDelete = async () => {
    if (deleting === null || deletingRef.current) return
    deletingRef.current = true
    setProgress(0)
    setDeleteError(null)
    const failed: (typeof deleting)[number][] = []
    const errors = new Set<string>()
    /* oxlint-disable no-await-in-loop -- 归档快照按顺序提交，避免并发覆盖。 */
    for (const [index, row] of deleting.entries()) {
      try {
        if (!(await store.deleteArchivedSession(row.id, false)))
          throw new Error('会话状态已变化，请刷新后重试')
      } catch (error) {
        failed.push(row)
        errors.add(error instanceof Error ? error.message : '无法删除会话，请稍后重试')
      }
      if (alive.current) setProgress(index + 1)
    }
    /* oxlint-enable no-await-in-loop */
    await store.refreshSessions()
    deletingRef.current = false
    if (!alive.current) return
    setProgress(null)
    setSelected(new Set(failed.map(row => row.id)))
    setDeleting(failed.length === 0 ? null : failed)
    if (failed.length > 0) {
      setDeleteError(
        deleting.length === 1
          ? [...errors].join('；')
          : `已删除 ${deleting.length - failed.length} 项，${failed.length} 项未完成：${[...errors].join('；')}`,
      )
    }
  }

  return (
    <div className="settings-page">
      <header className="settings-page__heading">
        <div className="settings-heading-title-row">
          <h2>已归档会话</h2>
          {totalCount > 0 && <span className="settings-count-pill">共 {totalCount} 项</span>}
        </div>
        <p>按项目归组查看已归档会话，可随时恢复到原项目或永久删除不再需要的记录。</p>
      </header>

      <div className="settings-archive-toolbar">
        <SettingsInput
          clearable
          type="search"
          aria-label="搜索已归档会话"
          placeholder="搜索会话标题或所属项目"
          value={query}
          disabled={progress !== null}
          start={<Search size={15} className="settings-archive-search__icon" aria-hidden="true" />}
          onValueChange={next => {
            setQuery(next)
            setSelected(new Set())
          }}
        />
        <SettingsButton
          variant="subtle"
          className="settings-archive-refresh"
          aria-label="刷新已归档会话"
          title="刷新已归档会话"
          disabled={snapshot.loadingSessions}
          icon={
            <RotateCw
              size={15}
              className={snapshot.loadingSessions ? 'spin' : undefined}
              aria-hidden="true"
            />
          }
          onClick={() => {
            void store.refreshSessions()
          }}
        />
      </div>

      {snapshot.error !== null && (
        <CapabilityNotice title="归档会话操作未完成" tone="error">
          {snapshot.error}
        </CapabilityNotice>
      )}

      {!available ? (
        <CapabilityNotice
          title={
            snapshot.sessionArchiveCapability === 'checking'
              ? '正在连接运行核心'
              : '归档会话暂不可用'
          }
        >
          连接成功后可以查看和恢复已归档的会话。
        </CapabilityNotice>
      ) : snapshot.loadingSessions && totalCount === 0 ? (
        <SettingsPanel padding="none" className="settings-archive-surface">
          <div className="settings-archive-empty" role="status">
            <span className="settings-archive-empty__badge" aria-hidden="true">
              <LoaderCircle size={20} className="spin" />
            </span>
            <strong>正在读取已归档会话…</strong>
            <small>请稍候，正在同步项目归档记录。</small>
          </div>
        </SettingsPanel>
      ) : visibleRows.length === 0 ? (
        <SettingsPanel padding="none" className="settings-archive-surface">
          <div className="settings-archive-empty" role="status">
            <span className="settings-archive-empty__badge" aria-hidden="true">
              {totalCount > 0 ? <Search size={20} /> : <Archive size={20} />}
            </span>
            <strong>{totalCount > 0 ? '没有匹配的会话' : '暂无已归档会话'}</strong>
            <small>
              {totalCount > 0
                ? '尝试更换关键词，或清空搜索查看全部归档记录。'
                : '在左侧会话列表中归档的对话会按项目归组显示在这里，方便日后恢复或清理。'}
            </small>
          </div>
        </SettingsPanel>
      ) : (
        <SettingsPanel padding="none" className="settings-archive-surface">
          <div className="settings-archive-selection">
            <div className="settings-archive-selection__left">
              <Checkbox
                checked={selectedRows.length === visibleRows.length}
                indeterminate={selectedRows.length > 0 && selectedRows.length < visibleRows.length}
                disabled={progress !== null}
                onChange={event => {
                  setSelected(new Set(event.target.checked ? visibleRows.map(row => row.id) : []))
                }}
              >
                全选{search ? '搜索结果' : ''}
              </Checkbox>
              <span
                className="settings-archive-selection__count"
                data-active={selectedRows.length > 0 || undefined}
              >
                已选 {selectedRows.length} 项
              </span>
            </div>
            <div className="settings-archive-selection__actions">
              <SettingsButton
                variant="ghost"
                disabled={selectedRows.length === 0 || progress !== null}
                onClick={() => {
                  setSelected(new Set())
                }}
              >
                取消选择
              </SettingsButton>
              <SettingsButton
                variant="danger"
                disabled={selectedRows.length === 0 || progress !== null}
                icon={<Trash2 size={14} />}
                onClick={() => {
                  store.clearError()
                  setDeleteError(null)
                  setDeleting(selectedRows)
                }}
              >
                删除所选
              </SettingsButton>
            </div>
          </div>

          <div
            className="settings-archive-groups"
            role="list"
            aria-label="已归档会话列表"
            aria-busy={snapshot.loadingSessions}
          >
            {visibleGroups.map(item => (
              <ArchivedProjectGroupSection
                key={item.group.id}
                item={item}
                collapsed={search === '' && collapsedGroups.has(item.group.id)}
                selected={selected}
                progress={progress}
                archivingIds={snapshot.archivingSessionIds}
                onToggleCollapse={() => {
                  setCollapsedGroups(current => {
                    const next = new Set(current)
                    if (next.has(item.group.id)) next.delete(item.group.id)
                    else next.add(item.group.id)
                    return next
                  })
                }}
                onToggleGroupSelection={isChecked => {
                  setSelected(current => {
                    const next = new Set(current)
                    for (const row of item.rows) {
                      if (isChecked) next.add(row.id)
                      else next.delete(row.id)
                    }
                    return next
                  })
                }}
                onToggleRowSelection={(id, isChecked) => {
                  setSelected(current => {
                    const next = new Set(current)
                    if (isChecked) next.add(id)
                    else next.delete(id)
                    return next
                  })
                }}
                onRestore={id => {
                  void store.unarchiveSession(id)
                }}
                onDelete={target => {
                  store.clearError()
                  setDeleteError(null)
                  setDeleting([target])
                }}
              />
            ))}
          </div>
        </SettingsPanel>
      )}

      <ArchivedDeleteModal
        deleting={deleting}
        progress={progress}
        deleteError={deleteError}
        onCancel={() => {
          if (!deletingRef.current) setDeleting(null)
        }}
        onConfirm={() => {
          void confirmDelete()
        }}
      />

      <OrphanSessionsSection
        sessions={snapshot.orphanSessions}
        canArchive={available}
        archivingIds={snapshot.archivingSessionIds}
        canCreateWorkspace={snapshot.workspaceCapability === 'available'}
        onOpenSession={sessionId => {
          store.selectSession(sessionId)
          store.closeSettings()
        }}
        onArchiveSession={sessionId => {
          void store.archiveSession(sessionId)
        }}
        onRestoreDirectory={cwd => {
          void store
            .createManagedProject({ paths: [cwd] })
            .catch(() =>
              store.callHost('createWorkspace', { path: cwd }).then(() => store.refreshSessions()),
            )
            .catch(() => undefined)
        }}
      />
    </div>
  )
}
