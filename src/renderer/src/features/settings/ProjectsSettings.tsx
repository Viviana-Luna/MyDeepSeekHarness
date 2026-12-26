/**
 * 项目管理设置页：运行在 renderer。
 * 提供项目选择器排序规则配置（默认最近操作优先），并在第一级呈现当前顺序的项目列表，
 * 支持直接拖拽与 `Alt + 上/下方向键` 手动调序；名称修改、多路径配置与删除收口至编辑弹窗。
 */
import { Folder, FolderPlus, GripVertical, Pencil, Search } from 'lucide-react'
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
} from 'react'
import type { DesktopProjectSortMode } from '../../../../shared/projects.ts'
import { projectContainsPath, projectPathsOf, type ProjectSummary } from '../../domain/project.ts'
import { PROJECT_SORT_MODE_OPTIONS, projectSortModeOption } from '../../domain/project-order.ts'
import {
  useProjectDragReorder,
  type ProjectDropPreview,
} from '../../hooks/useProjectDragReorder.ts'
import { useSortedProjects } from '../../hooks/useSortedProjects.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { ProjectDeleteDialog } from '../projects/ProjectDeleteDialog.tsx'
import { ProjectEditorModal } from '../projects/ProjectEditorModal.tsx'
import {
  CapabilityNotice,
  SettingRow,
  SettingsButton,
  SettingsInput,
  SettingsPanel,
  SettingsSection,
  SettingsSelect,
} from './SettingsPrimitives.tsx'
import './projects-settings.css'

const SEARCH_VISIBLE_THRESHOLD = 6

function joinClasses(...names: readonly (string | false | null | undefined)[]): string {
  return names.filter((name): name is string => typeof name === 'string' && name !== '').join(' ')
}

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

function parseProjectSortModeValue(value: string): DesktopProjectSortMode {
  const matched = PROJECT_SORT_MODE_OPTIONS.find(option => option.value === value)
  return matched?.value ?? 'recent'
}

function ProjectSortRuleSection({
  sortMode,
  onSelectSortMode,
}: {
  readonly sortMode: DesktopProjectSortMode
  readonly onSelectSortMode: (mode: DesktopProjectSortMode) => void
}) {
  const current = projectSortModeOption(sortMode)
  return (
    <SettingsSection
      title="项目选择器排序"
      description="控制顶部项目选择器与工作区切换菜单中代码项目的排列方式；直接拖拽任意项目行会自动切为手动排序。"
    >
      <SettingRow title="排序规则" description={current.description}>
        <SettingsSelect
          label="项目排序规则"
          value={sortMode}
          options={PROJECT_SORT_MODE_OPTIONS.map(option => ({
            value: option.value,
            label: option.label,
          }))}
          onChange={value => {
            onSelectSortMode(parseProjectSortModeValue(value))
          }}
        />
      </SettingRow>
    </SettingsSection>
  )
}

function ProjectSettingsRow({
  project,
  canReorder,
  dragging,
  dropPlacement,
  rowRef,
  onEdit,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onMoveByKeyboard,
}: {
  readonly project: ProjectSummary
  readonly canReorder: boolean
  readonly dragging: boolean
  readonly dropPlacement: ProjectDropPreview['placement'] | undefined
  readonly rowRef: (node: HTMLLIElement | null) => void
  readonly onEdit: (projectId: string) => void
  readonly onDragStart: (event: DragEvent<HTMLElement>, projectId: string) => void
  readonly onDragOver: (event: DragEvent<HTMLElement>, projectId: string) => void
  readonly onDrop: (event: DragEvent<HTMLElement>, projectId: string) => void
  readonly onDragEnd: () => void
  readonly onMoveByKeyboard: (projectId: string, delta: -1 | 1) => void
}) {
  // HTML5 dragstart 的 event.target 指向可拖拽 <li> 而非子按钮，需在 pointerdown 时记录起点以屏蔽编辑按钮误拖。
  const pointerStartedOnButtonRef = useRef(false)

  const handlePointerDown = (event: PointerEvent<HTMLLIElement>) => {
    pointerStartedOnButtonRef.current =
      event.target instanceof Element && event.target.closest('button') !== null
  }

  const clearPointerOrigin = () => {
    pointerStartedOnButtonRef.current = false
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    if (!canReorder || !event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    onMoveByKeyboard(project.id, event.key === 'ArrowUp' ? -1 : 1)
  }

  return (
    <li
      ref={rowRef}
      tabIndex={canReorder ? 0 : undefined}
      className={joinClasses(
        'settings-project-row',
        canReorder && 'is-reorderable',
        dragging && 'is-dragging',
        dropPlacement === 'before' && 'is-drop-before',
        dropPlacement === 'after' && 'is-drop-after',
      )}
      data-project-id={project.id}
      data-reorderable={canReorder ? 'true' : undefined}
      draggable={canReorder}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onPointerUp={clearPointerOrigin}
      onPointerCancel={clearPointerOrigin}
      onDragStart={event => {
        const startedOnButton =
          pointerStartedOnButtonRef.current ||
          (event.target instanceof Element && event.target.closest('button') !== null)
        pointerStartedOnButtonRef.current = false
        if (!canReorder || startedOnButton) {
          event.preventDefault()
          return
        }
        onDragStart(event, project.id)
      }}
      onDragOver={event => {
        if (!canReorder) return
        onDragOver(event, project.id)
      }}
      onDrop={event => {
        if (!canReorder) return
        onDrop(event, project.id)
      }}
      onDragEnd={event => {
        pointerStartedOnButtonRef.current = false
        if (!canReorder) return
        event.stopPropagation()
        onDragEnd()
      }}
    >
      <div className="settings-project-row__identity">
        {canReorder && (
          <span
            className="settings-project-row__grip"
            title="拖拽或按 Alt + 上/下方向键调整顺序"
            aria-hidden="true"
          >
            <GripVertical size={14} />
          </span>
        )}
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
  )
}

function ProjectsListSection({
  available,
  totalProjects,
  visibleProjects,
  canReorder,
  onReorder,
  onEdit,
}: {
  readonly available: boolean
  readonly totalProjects: number
  readonly visibleProjects: readonly ProjectSummary[]
  readonly canReorder: boolean
  readonly onReorder: (orderedProjectIds: readonly string[]) => void
  readonly onEdit: (projectId: string) => void
}) {
  const visibleIds = useMemo(() => visibleProjects.map(project => project.id), [visibleProjects])
  const reorder = useProjectDragReorder<HTMLLIElement>({
    orderedIds: visibleIds,
    onReorder,
  })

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
          <ProjectSettingsRow
            key={project.id}
            project={project}
            canReorder={canReorder}
            dragging={reorder.draggedId === project.id}
            dropPlacement={
              reorder.dropPreview?.targetId === project.id
                ? reorder.dropPreview.placement
                : undefined
            }
            rowRef={node => {
              reorder.setItemRef(project.id, node)
            }}
            onEdit={onEdit}
            onDragStart={reorder.startDrag}
            onDragOver={reorder.dragOver}
            onDrop={reorder.dropOn}
            onDragEnd={reorder.endDrag}
            onMoveByKeyboard={reorder.moveByKeyboard}
          />
        ))}
      </ul>
    </SettingsPanel>
  )
}

/** 设置中心的「项目管理」页面：配置项目选择器排序规则、支持拖拽调序并提供项目编辑入口。 */
export function ProjectsSettings() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const { sortMode, sortedProjects } = useSortedProjects()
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
    () => filterProjectsByQuery(sortedProjects, search),
    [search, sortedProjects],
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
  const canReorder = available && search === '' && visibleProjects.length > 1

  return (
    <div className="settings-page">
      <div className="settings-projects-header">
        <header className="settings-page__heading">
          <h2>项目管理</h2>
          <p>管理代码项目、选择器排序规则与本地目录路径，会话始终跟随项目归属。</p>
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

      <ProjectSortRuleSection
        sortMode={sortMode}
        onSelectSortMode={mode => {
          void store.updateSettings({ projectSortMode: mode })
        }}
      />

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
        canReorder={canReorder}
        onReorder={orderedProjectIds => {
          void store.reorderProjectsByIds(orderedProjectIds)
        }}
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
