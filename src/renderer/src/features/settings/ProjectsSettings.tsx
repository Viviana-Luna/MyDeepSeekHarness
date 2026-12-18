/**
 * 项目管理设置页：运行在 renderer。
 * 以项目为单位集中管理全部代码项目及其多个本地目录路径，支持新建、改名、配置多路径、排序、
 * 切换当前项目，以及删除项目时将活跃与已归档会话迁移至 Work 或永久删除。
 */
import {
  ArrowDown,
  ArrowUp,
  Briefcase,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  RotateCw,
  Search,
  Trash2,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  projectContainsPath,
  projectPathsOf,
  WORK_PROJECT_ID,
  type ProjectSummary,
} from '../../domain/project.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { ProjectDeleteDialog } from '../projects/ProjectDeleteDialog.tsx'
import { ProjectEditorModal } from '../projects/ProjectEditorModal.tsx'
import {
  CapabilityNotice,
  SettingsButton,
  SettingsInput,
  SettingsPanel,
} from './SettingsPrimitives.tsx'
import './projects-settings.css'

function countArchivedForProject(
  project: ProjectSummary,
  archivedSessionIds: readonly string[],
  archivedById: ReadonlyMap<string, { readonly cwd?: string | undefined }>,
): number {
  const projectSessionIds = new Set(project.sessionIds ?? [])
  let count = 0
  for (const id of archivedSessionIds) {
    if (projectSessionIds.has(id) || projectContainsPath(project, archivedById.get(id)?.cwd)) {
      count += 1
    }
  }
  return count
}

function ProjectCard({
  project,
  index,
  total,
  isCurrent,
  archivedCount,
  reordering,
  onSelect,
  onEdit,
  onMove,
  onDelete,
}: {
  readonly project: ProjectSummary
  readonly index: number
  readonly total: number
  readonly isCurrent: boolean
  readonly archivedCount: number
  readonly reordering: boolean
  readonly onSelect: () => void
  readonly onEdit: () => void
  readonly onMove: (direction: -1 | 1) => void
  readonly onDelete: () => void
}) {
  const paths = projectPathsOf(project)
  return (
    <li className="settings-project-card" data-project-id={project.id}>
      <div className="settings-project-card__head">
        <div className="settings-project-card__title">
          <Folder size={15} aria-hidden="true" />
          <strong title={project.name}>{project.name}</strong>
          {isCurrent && (
            <span className="settings-project-pill settings-project-pill--active">当前项目</span>
          )}
          <span className="settings-project-pill">{String(paths.length)} 个路径</span>
          <span className="settings-project-meta">
            {String(project.sessionCount)} 个活跃 · {String(archivedCount)} 个已归档
          </span>
        </div>
        <div className="settings-project-card__actions">
          {!isCurrent && (
            <SettingsButton variant="subtle" onClick={onSelect}>
              切换
            </SettingsButton>
          )}
          <SettingsButton
            variant="subtle"
            aria-label={`编辑项目: ${project.name}`}
            icon={<Pencil size={13} aria-hidden="true" />}
            onClick={onEdit}
          >
            编辑
          </SettingsButton>
          <SettingsButton
            variant="ghost"
            aria-label={`上移项目: ${project.name}`}
            title="上移"
            disabled={reordering || index === 0}
            icon={<ArrowUp size={13} aria-hidden="true" />}
            onClick={() => {
              onMove(-1)
            }}
          />
          <SettingsButton
            variant="ghost"
            aria-label={`下移项目: ${project.name}`}
            title="下移"
            disabled={reordering || index === total - 1}
            icon={<ArrowDown size={13} aria-hidden="true" />}
            onClick={() => {
              onMove(1)
            }}
          />
          <SettingsButton
            variant="danger"
            aria-label={`删除项目: ${project.name}`}
            icon={<Trash2 size={13} aria-hidden="true" />}
            onClick={onDelete}
          >
            删除
          </SettingsButton>
        </div>
      </div>

      <ul className="settings-project-card__paths" aria-label={`${project.name} 的项目路径`}>
        {paths.map(entry => (
          <li key={entry.cwd} className="settings-project-path-row">
            <FolderOpen size={13} aria-hidden="true" />
            <span className="settings-project-path-row__name">{entry.name}</span>
            {entry.isPrimary && <em className="project-path-badge">主路径</em>}
            <small title={entry.cwd}>{entry.displayPath}</small>
          </li>
        ))}
      </ul>
    </li>
  )
}

function ProjectsListSection({
  available,
  totalProjects,
  visibleProjects,
  selectedProjectId,
  archivedSessionIds,
  archivedById,
  reordering,
  onSelect,
  onEdit,
  onMove,
  onDelete,
}: {
  readonly available: boolean
  readonly totalProjects: number
  readonly visibleProjects: readonly ProjectSummary[]
  readonly selectedProjectId: string | null
  readonly archivedSessionIds: readonly string[]
  readonly archivedById: ReadonlyMap<string, { readonly cwd?: string | undefined }>
  readonly reordering: boolean
  readonly onSelect: (projectId: string) => void
  readonly onEdit: (projectId: string) => void
  readonly onMove: (index: number, direction: -1 | 1) => void
  readonly onDelete: (projectId: string) => void
}) {
  if (!available) {
    return (
      <CapabilityNotice title="项目管理暂不可用">
        等待运行核心连接就绪后即可创建或管理本地项目。
      </CapabilityNotice>
    )
  }
  if (visibleProjects.length === 0) {
    return (
      <SettingsPanel padding="none" className="settings-archive-surface">
        <div className="settings-archive-empty" role="status">
          <span className="settings-archive-empty__badge" aria-hidden="true">
            {totalProjects > 0 ? <Search size={20} /> : <Folder size={20} />}
          </span>
          <strong>{totalProjects > 0 ? '没有匹配的项目' : '尚未创建任何项目'}</strong>
          <small>
            {totalProjects > 0
              ? '尝试更换关键词，或清空搜索查看全部项目。'
              : '点击右上角「新建项目」绑定一个或多个本地代码目录。'}
          </small>
        </div>
      </SettingsPanel>
    )
  }
  return (
    <ul className="settings-projects-list" aria-label="项目列表">
      {visibleProjects.map((project, index) => (
        <ProjectCard
          key={project.id}
          project={project}
          index={index}
          total={visibleProjects.length}
          isCurrent={selectedProjectId === project.id}
          archivedCount={countArchivedForProject(project, archivedSessionIds, archivedById)}
          reordering={reordering}
          onSelect={() => {
            onSelect(project.id)
          }}
          onEdit={() => {
            onEdit(project.id)
          }}
          onMove={direction => {
            onMove(index, direction)
          }}
          onDelete={() => {
            onDelete(project.id)
          }}
        />
      ))}
    </ul>
  )
}

function BuiltinWorkCard({
  workProject,
  selectedProjectId,
  archivedCount,
  onEnterWork,
}: {
  readonly workProject: ProjectSummary | null
  readonly selectedProjectId: string | null
  readonly archivedCount: number
  readonly onEnterWork: () => void
}) {
  if (workProject === null) return null
  return (
    <SettingsPanel className="settings-project-work-card">
      <div className="settings-project-work-card__copy">
        <div className="settings-project-card__title">
          <Briefcase size={15} aria-hidden="true" />
          <strong>Work</strong>
          <span className="settings-project-pill">内置空间</span>
          <span className="settings-project-meta">
            {String(workProject.sessionCount)} 个活跃 · {String(archivedCount)} 个已归档
          </span>
        </div>
        <p>
          {workProject.displayPath} · 用于日常文档与跨工具协作，删除项目时可选择将会话归入此处。
        </p>
      </div>
      {selectedProjectId !== WORK_PROJECT_ID && (
        <SettingsButton variant="subtle" onClick={onEnterWork}>
          进入 Work
        </SettingsButton>
      )}
    </SettingsPanel>
  )
}

function ProjectsSettingsHeader({
  totalCount,
  query,
  loading,
  available,
  onQueryChange,
  onRefresh,
  onCreate,
}: {
  readonly totalCount: number
  readonly query: string
  readonly loading: boolean
  readonly available: boolean
  readonly onQueryChange: (value: string) => void
  readonly onRefresh: () => void
  readonly onCreate: () => void
}) {
  return (
    <>
      <header className="settings-page__heading">
        <div className="settings-heading-title-row">
          <h2>项目管理</h2>
          {totalCount > 0 && (
            <span className="settings-count-pill">共 {String(totalCount)} 个项目</span>
          )}
        </div>
        <p>
          以项目为单位管理代码目录，一个项目可绑定多个本地路径；文件、Git、终端与 Agent
          沙箱会在项目内协同工作。
        </p>
      </header>

      <div className="settings-projects-toolbar">
        <SettingsInput
          clearable
          type="search"
          aria-label="搜索项目"
          placeholder="搜索项目名称或路径"
          value={query}
          start={<Search size={15} className="settings-archive-search__icon" aria-hidden="true" />}
          onValueChange={onQueryChange}
        />
        <SettingsButton
          variant="subtle"
          aria-label="刷新项目列表"
          title="刷新项目列表"
          disabled={loading}
          icon={<RotateCw size={15} className={loading ? 'spin' : undefined} aria-hidden="true" />}
          onClick={onRefresh}
        />
        <SettingsButton
          variant="primary"
          disabled={!available}
          icon={<FolderPlus size={14} aria-hidden="true" />}
          onClick={onCreate}
        >
          新建项目
        </SettingsButton>
      </div>
    </>
  )
}

function filterProjectsByQuery(
  projects: readonly ProjectSummary[],
  search: string,
): readonly ProjectSummary[] {
  if (search === '') return projects
  return projects.filter(project => {
    if (project.name.toLocaleLowerCase().includes(search)) return true
    return projectPathsOf(project).some(
      entry =>
        entry.displayPath.toLocaleLowerCase().includes(search) ||
        entry.cwd.toLocaleLowerCase().includes(search),
    )
  })
}

function ProjectsSettingsDialogs({
  editorMode,
  editingProject,
  deletingProject,
  archivedSessionIds,
  archivedById,
  onPickDirectory,
  onCloseEditor,
  onSubmitEditor,
  onCloseDelete,
  onConfirmDelete,
}: {
  readonly editorMode: 'create' | 'edit' | null
  readonly editingProject: ProjectSummary | null
  readonly deletingProject: ProjectSummary | null
  readonly archivedSessionIds: readonly string[]
  readonly archivedById: ReadonlyMap<string, { readonly cwd?: string | undefined }>
  readonly onPickDirectory: () => Promise<string | null>
  readonly onCloseEditor: () => void
  readonly onSubmitEditor: (payload: {
    readonly projectId?: string | undefined
    readonly name: string
    readonly paths: readonly string[]
  }) => Promise<void>
  readonly onCloseDelete: () => void
  readonly onConfirmDelete: (
    projectId: string,
    sessionAction: 'move-to-work' | 'delete-sessions',
  ) => Promise<void>
}) {
  return (
    <>
      <ProjectEditorModal
        mode={editorMode}
        project={editingProject}
        onPickDirectory={onPickDirectory}
        onCancel={onCloseEditor}
        onSubmit={onSubmitEditor}
      />

      <ProjectDeleteDialog
        project={deletingProject}
        activeSessionCount={deletingProject?.sessionCount ?? 0}
        archivedSessionCount={
          deletingProject === null
            ? 0
            : countArchivedForProject(deletingProject, archivedSessionIds, archivedById)
        }
        onCancel={onCloseDelete}
        onConfirm={onConfirmDelete}
      />
    </>
  )
}

/** 设置中心的「项目管理」页面，支持单项目多路径配置与删除时会话归属选择。 */
export function ProjectsSettings() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [query, setQuery] = useState('')
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null)
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null)
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null)
  const [reordering, setReordering] = useState(false)

  useEffect(() => {
    void store.refreshSessions()
  }, [store])

  useEffect(() => {
    const focusId = snapshot.settingsFocusProjectId
    if (focusId === null) return
    if (focusId === '__create__') {
      setEditingProjectId(null)
      setEditorMode('create')
    } else if (snapshot.projects.some(item => item.id === focusId)) {
      setEditingProjectId(focusId)
      setEditorMode('edit')
    }
    store.clearSettingsTarget()
  }, [snapshot.projects, snapshot.settingsFocusProjectId, store])

  const archivedById = useMemo(
    () => new Map(snapshot.archivedSessions.map(item => [item.sessionId, item])),
    [snapshot.archivedSessions],
  )

  const search = query.trim().toLocaleLowerCase()
  const visibleProjects = useMemo(
    () => filterProjectsByQuery(snapshot.projects, search),
    [search, snapshot.projects],
  )

  const editingProject =
    editingProjectId === null
      ? null
      : (snapshot.projects.find(item => item.id === editingProjectId) ?? null)
  const deletingProject =
    deletingProjectId === null
      ? null
      : (snapshot.projects.find(item => item.id === deletingProjectId) ?? null)

  const available = snapshot.workspaceCapability === 'available'
  const canReorder = available && search === ''

  const handleMove = async (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction
    const moving = snapshot.projects[index]
    if (!canReorder || reordering || moving === undefined) return
    if (targetIndex < 0 || targetIndex >= snapshot.projects.length) return
    setReordering(true)
    try {
      const beforeProjectId =
        direction < 0
          ? (snapshot.projects[targetIndex]?.id ?? null)
          : (snapshot.projects[targetIndex + 1]?.id ?? null)
      await store.reorderWorkspace(moving.id, beforeProjectId ?? undefined)
    } finally {
      setReordering(false)
    }
  }

  return (
    <div className="settings-page">
      <ProjectsSettingsHeader
        totalCount={snapshot.projects.length}
        query={query}
        loading={snapshot.loadingSessions}
        available={available}
        onQueryChange={setQuery}
        onRefresh={() => {
          void store.refreshSessions()
        }}
        onCreate={() => {
          setEditingProjectId(null)
          setEditorMode('create')
        }}
      />

      {snapshot.error !== null && (
        <CapabilityNotice title="项目操作未完成" tone="error">
          {snapshot.error}
        </CapabilityNotice>
      )}

      <ProjectsListSection
        available={available}
        totalProjects={snapshot.projects.length}
        visibleProjects={visibleProjects}
        selectedProjectId={snapshot.selectedProjectId}
        archivedSessionIds={snapshot.archivedSessionIds}
        archivedById={archivedById}
        reordering={!canReorder || reordering}
        onSelect={projectId => {
          store.selectProject(projectId)
          store.closeSettings()
        }}
        onEdit={projectId => {
          setEditingProjectId(projectId)
          setEditorMode('edit')
        }}
        onMove={(index, direction) => {
          void handleMove(index, direction)
        }}
        onDelete={setDeletingProjectId}
      />

      <BuiltinWorkCard
        workProject={snapshot.workProject}
        selectedProjectId={snapshot.selectedProjectId}
        archivedCount={
          snapshot.workProject === null
            ? 0
            : countArchivedForProject(
                snapshot.workProject,
                snapshot.archivedSessionIds,
                archivedById,
              )
        }
        onEnterWork={() => {
          store.selectProject(WORK_PROJECT_ID)
          store.closeSettings()
        }}
      />

      <ProjectsSettingsDialogs
        editorMode={editorMode}
        editingProject={editingProject}
        deletingProject={deletingProject}
        archivedSessionIds={snapshot.archivedSessionIds}
        archivedById={archivedById}
        onPickDirectory={() => store.pickProjectDirectory()}
        onCloseEditor={() => {
          setEditorMode(null)
          setEditingProjectId(null)
        }}
        onSubmitEditor={async payload => {
          if (editorMode === 'edit' && payload.projectId !== undefined) {
            await store.updateManagedProject({
              projectId: payload.projectId,
              name: payload.name,
              paths: payload.paths,
            })
            return
          }
          await store.createManagedProject({ name: payload.name, paths: payload.paths })
        }}
        onCloseDelete={() => {
          setDeletingProjectId(null)
        }}
        onConfirmDelete={async (projectId, sessionAction) => {
          await store.deleteManagedProject(projectId, sessionAction)
        }}
      />
    </div>
  )
}
