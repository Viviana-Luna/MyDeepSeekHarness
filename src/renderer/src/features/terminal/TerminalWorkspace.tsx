/**
 * 多项目终端工作区宿主组件：运行在 renderer。
 * 按项目访问标识挂载各自的 `TerminalView` 实例并统计全局终端配额；
 * 遵循显隐与销毁分离原则，切走项目时仅隐藏而非卸载对应终端组，保留已有标签与 PTY 直到关闭或退出。
 */
import { TerminalSquare } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { DESKTOP_TERMINAL_LIMITS } from '../../../../shared/terminal.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { IslandPresentationProps } from '../../plugins/registry.ts'
import { CapabilityState } from '../../shared/ui/CapabilityState.tsx'
import { useProjectTasks } from '../project-tasks/ProjectTasksProvider.tsx'
import { useWorkspaceTabs } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { TerminalView } from './TerminalView.tsx'
import styles from './TerminalView.module.css'

interface TerminalProjectEntry {
  readonly id: string
  readonly name: string
}

/** 终端跟随当前项目切换，同时常驻挂载已访问项目的终端组并路由脚本与命令启动请求。 */
export function TerminalWorkspace({ placement, visibility }: IslandPresentationProps) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const tasks = useProjectTasks()
  const sharedTabs = useWorkspaceTabs()
  const isForeground = visibility === 'foreground'

  const accessibleProjects = useMemo<readonly TerminalProjectEntry[]>(() => {
    const entries: TerminalProjectEntry[] = []
    for (const project of snapshot.projects) {
      if (project.projectAccessId !== undefined) {
        entries.push({ id: project.projectAccessId, name: project.name })
      }
    }
    return entries
  }, [snapshot.projects])

  const selectedProject = store.selectedProject()
  const activeProjectId =
    selectedProject?.projectAccessId ?? sharedTabs?.activeTerminalProjectAccessId ?? null
  const activeProjectName =
    selectedProject?.name ??
    accessibleProjects.find(project => project.id === activeProjectId)?.name ??
    '当前项目'

  const [mountedProjects, setMountedProjects] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const [tabCountsByProject, setTabCountsByProject] = useState<Readonly<Record<string, number>>>({})

  const ensureProjectMounted = useCallback((project: TerminalProjectEntry) => {
    setMountedProjects(current => {
      if (current.get(project.id) === project.name) return current
      const next = new Map(current)
      next.set(project.id, project.name)
      return next
    })
  }, [])

  useEffect(() => {
    if (tasks.launchRequest !== null) {
      ensureProjectMounted({
        id: tasks.launchRequest.projectId,
        name: tasks.launchRequest.projectName,
      })
    }
  }, [ensureProjectMounted, tasks.launchRequest])

  useEffect(() => {
    const commandRequest = sharedTabs?.terminalCommandRequest ?? null
    if (commandRequest !== null) {
      ensureProjectMounted({
        id: commandRequest.projectAccessId,
        name: commandRequest.projectName,
      })
    }
  }, [ensureProjectMounted, sharedTabs?.terminalCommandRequest])

  useEffect(() => {
    if (isForeground && activeProjectId !== null) {
      ensureProjectMounted({ id: activeProjectId, name: activeProjectName })
    }
  }, [activeProjectId, activeProjectName, ensureProjectMounted, isForeground])

  const openInMainPanel = useCallback(() => {
    const intent = store.captureIslandCollaborationIntent()
    if (intent !== null) store.presentIslandCollaboration(intent, 'terminal', 'main')
  }, [store])

  const totalOpenTabs = Object.values(tabCountsByProject).reduce((sum, count) => sum + count, 0)
  const canCreate = totalOpenTabs < DESKTOP_TERMINAL_LIMITS.maxTerminals

  return (
    <section
      className={`workspace-view ${styles.workspace}`}
      aria-label="当前项目终端"
      hidden={!isForeground}
    >
      <div className={styles.projectGroups}>
        {activeProjectId === null && (
          <CapabilityState
            icon={TerminalSquare}
            title="请选择一个可访问的项目"
            detail="在左侧选择项目，终端会使用该项目的工作目录。"
          />
        )}
        {[...mountedProjects.entries()].map(([projectId, cachedName]) => {
          const projectName =
            accessibleProjects.find(project => project.id === projectId)?.name ?? cachedName
          const isProjectActive = isForeground && projectId === activeProjectId
          const routedTask =
            tasks.launchRequest?.projectId === projectId ? tasks.launchRequest : null
          const routedCommand =
            sharedTabs?.terminalCommandRequest?.projectAccessId === projectId
              ? sharedTabs.terminalCommandRequest
              : null

          return (
            <TerminalView
              key={projectId}
              projectId={projectId}
              projectName={projectName}
              visible={isProjectActive}
              canCreate={canCreate}
              launchRequest={routedTask}
              commandRequest={routedCommand}
              onOpenInMain={placement === 'right' ? openInMainPanel : undefined}
              onConsumeLaunchRequest={tasks.consumeLaunchRequest}
              onConsumeCommandRequest={sharedTabs?.consumeTerminalCommand}
              onTabCountChange={count => {
                setTabCountsByProject(current =>
                  current[projectId] === count ? current : { ...current, [projectId]: count },
                )
              }}
            />
          )
        })}
      </div>
    </section>
  )
}
