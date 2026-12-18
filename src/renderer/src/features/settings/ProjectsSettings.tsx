/**
 * 项目管理设置页：运行在 renderer。
 * 第一级仅呈现精简的项目列表与「编辑」入口；名称修改、多路径配置与项目删除统一收口至编辑弹窗，
 * 保持设置页层次克制清晰，且会话归属严格跟随项目。
 */
import { Folder, FolderPlus, Pencil, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { projectContainsPath, projectPathsOf, type ProjectSummary } from '../../domain/project.ts'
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

const SEARCH_VISIBLE_THRESHOLD = 6

function countArchivedForProject(
  project: ProjectSummary,
  archivedSessionIds: readonly string[],
  archivedById: ReadonlyMap<string, { readonly cwd?: string | undefined }>,
): number {
  const projectSessionIds = new Set(project.sessionIds ?? [])
  let count = 0
  for (const id of archivedSessionIds) {
    if (projectSessionIds.has(id)) {
      count += 1
      continue
    }
    if (
      project.managedProjectId === undefined &&
      projectContainsPath(project, archivedById.get(id)?.cwd)
    ) {
      count += 1
    }
  }
  return count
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

function ProjectsListSection({
  available,
  totalProjects,
  visibleProjects,
  onEdit,
}: {
  readonly available: boolean
  readonly totalProjects: number
  readonly visibleProjects: readonly ProjectSummary[]
  readonly onEdit: (projectId: string) => void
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
      <SettingsPanel padding="none" className="settings-projects-surface">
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
    <SettingsPanel padding="none" className="settings-projects-surface">
      <ul className="settings-projects-list" aria-label="项目列表">
        {visibleProjects.map(project => (
          <li key={project.id} className="settings-project-row" data-project-id={project.id}>
            <div className="settings-project-row__identity">
              <Folder size={15} aria-hidden="true" />
              <strong title={project.name}>{project.name}</strong>
            </div>
            <SettingsButton
              variant="subtle"
              aria-label={`编辑项目: ${project.name}`}
              icon={<Pencil size={13} aria-hidden="true" />}
              onClick={() => {
                onEdit(project.id)
              }}
            >
              编辑
            </SettingsButton>
          </li>
        ))}
      </ul>
    </SettingsPanel>
  )
}

/** 设置中心的「项目管理」页面，第一级仅展示项目列表与编辑入口，完整配置与删除收口在弹窗内。 */
export function ProjectsSettings() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [query, setQuery] = useState('')
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null)
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null)
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null)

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

  return (
    <div className="settings-page">
      <div className="settings-projects-header">
        <header className="settings-page__heading">
          <h2>项目管理</h2>
          <p>管理代码项目与本地目录路径，会话始终跟随项目归属。</p>
        </header>
        <SettingsButton
          variant="primary"
          disabled={!available}
          icon={<FolderPlus size={14} aria-hidden="true" />}
          onClick={() => {
            setEditingProjectId(null)
            setEditorMode('create')
          }}
        >
          新建项目
        </SettingsButton>
      </div>

      {snapshot.projects.length > SEARCH_VISIBLE_THRESHOLD && (
        <div className="settings-projects-toolbar">
          <SettingsInput
            clearable
            type="search"
            aria-label="搜索项目"
            placeholder="搜索项目名称或路径"
            value={query}
            start={
              <Search size={15} className="settings-archive-search__icon" aria-hidden="true" />
            }
            onValueChange={setQuery}
          />
        </div>
      )}

      {snapshot.error !== null && (
        <CapabilityNotice title="项目操作未完成" tone="error">
          {snapshot.error}
        </CapabilityNotice>
      )}

      <ProjectsListSection
        available={available}
        totalProjects={snapshot.projects.length}
        visibleProjects={visibleProjects}
        onEdit={projectId => {
          setEditingProjectId(projectId)
          setEditorMode('edit')
        }}
      />

      <ProjectEditorModal
        mode={editorMode}
        project={editingProject}
        onPickDirectory={() => store.pickProjectDirectory()}
        onResolveDroppedDirectories={files => store.resolveDroppedDirectories(files)}
        onRequestDelete={
          editingProject === null
            ? undefined
            : () => {
                const targetId = editingProject.id
                setEditorMode(null)
                setEditingProjectId(null)
                setDeletingProjectId(targetId)
              }
        }
        onCancel={() => {
          setEditorMode(null)
          setEditingProjectId(null)
        }}
        onSubmit={async payload => {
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
      />

      <ProjectDeleteDialog
        project={deletingProject}
        activeSessionCount={deletingProject?.sessionCount ?? 0}
        archivedSessionCount={
          deletingProject === null
            ? 0
            : countArchivedForProject(deletingProject, snapshot.archivedSessionIds, archivedById)
        }
        onCancel={() => {
          setDeletingProjectId(null)
        }}
        onConfirm={async (projectId, sessionAction) => {
          await store.deleteManagedProject(projectId, sessionAction)
        }}
      />
    </div>
  )
}
