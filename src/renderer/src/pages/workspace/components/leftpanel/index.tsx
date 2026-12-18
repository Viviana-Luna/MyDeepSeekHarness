/**
 * 左侧工作台外壳：承接左上角窗口开关按钮、顶部单工作区选择器（工作或单个代码项目）、
 * 左侧模式切换栏以及当前活动模式对应的导航内容面板。
 * 运行在 renderer；仅读取工作区和插件模式状态，切换操作委托给 ProjectWorkspaceProvider / WorkspaceStore。
 */
import { Briefcase, Check, ChevronDown, Folder, FolderKanban, FolderPlus } from 'lucide-react'
import { useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { WORK_PROJECT_ID, type ProjectSummary } from '../../../../domain/project.ts'
import { useProjectWorkspace } from '../../../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../../hooks/useWorkspace.ts'
import type { WorkspaceCapability } from '../../../../models/workspace/store.ts'
import { contributionKey, PluginBoundary, useModes } from '../../../../plugins/react.tsx'
import { AnchoredMenu } from '../../../../shared/ui/AnchoredMenu.tsx'
import { WorkspaceWindowMenu } from '../WorkspaceWindowMenu.tsx'
import { WorkspaceToolbar } from './WorkspaceToolbar.tsx'

function ProjectFocusMenu({
  open,
  anchorRef,
  inWorkMode,
  workPath,
  projects,
  selectedProjectId,
  workspaceCapability,
  onSelectProject,
  onCreateProject,
  onOpenProjectManagement,
  onDismiss,
}: {
  readonly open: boolean
  readonly anchorRef: RefObject<HTMLButtonElement | null>
  readonly inWorkMode: boolean
  readonly workPath: string
  readonly projects: readonly ProjectSummary[]
  readonly selectedProjectId: string | null
  readonly workspaceCapability: WorkspaceCapability
  readonly onSelectProject: (projectId: string) => void
  readonly onCreateProject: () => void
  readonly onOpenProjectManagement: () => void
  readonly onDismiss: () => void
}) {
  return (
    <AnchoredMenu
      open={open}
      anchorRef={anchorRef}
      side="bottom"
      motion="morph"
      className="project-focus-menu"
      label="切换项目"
      onDismiss={onDismiss}
    >
      <button
        type="button"
        role="menuitemradio"
        aria-checked={inWorkMode}
        onClick={() => {
          onSelectProject(WORK_PROJECT_ID)
          onDismiss()
        }}
      >
        <span className="project-focus-menu__mark">
          {inWorkMode && <Check size={14} aria-hidden="true" />}
        </span>
        <span>
          <strong>Work</strong>
          <small>{workPath}</small>
        </span>
      </button>
      <hr />
      {projects.length === 0 ? (
        <p className="project-focus-menu__empty">尚未打开任何代码项目</p>
      ) : (
        projects.map(project => {
          const checked = !inWorkMode && selectedProjectId === project.id
          return (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              key={project.id}
              onClick={() => {
                onSelectProject(project.id)
                onDismiss()
              }}
            >
              <span className="project-focus-menu__mark">
                {checked && <Check size={14} aria-hidden="true" />}
              </span>
              <span>
                <strong>{project.name}</strong>
                <small>{project.displayPath}</small>
              </span>
            </button>
          )
        })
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

/** 左栏负责顶部单项目选择、模式切换以及当前模式的导航面板。 */
export function LeftPanel({ searchTrigger }: { searchTrigger: ReactNode }) {
  const store = useWorkspaceStore()
  const workspace = useProjectWorkspace()
  const snapshot = useWorkspaceSnapshot()
  const modes = useModes()
  const navigationView = snapshot.navigationView ?? snapshot.activeView
  const inWorkMode = snapshot.selectedProjectId === WORK_PROJECT_ID
  const mode =
    modes.find(item => item.id === navigationView && item.left !== undefined) ??
    modes.find(item => item.left !== undefined)
  const Content = mode?.left
  const [focusMenuOpen, setFocusMenuOpen] = useState(false)
  const focusMenuAnchor = useRef<HTMLButtonElement>(null)
  const focusedProject = snapshot.projects.find(
    project => project.id === snapshot.selectedProjectId,
  )
  const railTabCount = modes.filter(
    item => !['trajectory', 'terminal', 'browser', 'acp'].includes(item.id),
  ).length
  const selectorLabel = inWorkMode ? 'Work' : (focusedProject?.name ?? '选择项目')
  const workPath = snapshot.workProject?.displayPath ?? '无项目通用工作空间'
  return (
    <div
      className="island sidebar-island"
      style={{ '--mode-tab-count': railTabCount } as CSSProperties}
    >
      <section className="project-focus" aria-label="项目与搜索">
        {!snapshot.navigationCollapsed && <WorkspaceWindowMenu />}
        <button
          ref={focusMenuAnchor}
          className="project-selector"
          type="button"
          aria-label="切换项目"
          aria-haspopup="menu"
          aria-expanded={focusMenuOpen}
          onClick={() => {
            setFocusMenuOpen(open => !open)
          }}
        >
          {inWorkMode ? (
            <Briefcase size={15} aria-hidden="true" />
          ) : (
            <Folder size={15} aria-hidden="true" />
          )}
          <strong className="project-selector__title">{selectorLabel}</strong>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {searchTrigger}
        <ProjectFocusMenu
          open={focusMenuOpen && !snapshot.navigationCollapsed}
          anchorRef={focusMenuAnchor}
          inWorkMode={inWorkMode}
          workPath={workPath}
          projects={snapshot.projects}
          selectedProjectId={snapshot.selectedProjectId}
          workspaceCapability={snapshot.workspaceCapability}
          onSelectProject={workspace.selectProject}
          onCreateProject={workspace.createWorkspace}
          onOpenProjectManagement={() => {
            store.openSettings('projects')
          }}
          onDismiss={() => {
            setFocusMenuOpen(false)
          }}
        />
      </section>
      <aside className="mode-rail" aria-label="工作模式">
        <WorkspaceToolbar />
      </aside>
      <aside
        className="navigation-island"
        aria-label="当前项目会话"
        inert={snapshot.navigationCollapsed}
      >
        {Content && (
          <PluginBoundary key={contributionKey(mode)} name={mode.label}>
            <Content />
          </PluginBoundary>
        )}
      </aside>
    </div>
  )
}
