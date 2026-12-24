/**
 * 项目脚本状态容器：运行在 renderer。
 * 随当前选中项目加载 `.mydsh/scripts.json` 与 `.mydsh/scripts/` 混合脚本列表，
 * 订阅项目任务事件与 `.mydsh` 文件变更事件以自动刷新，并向终端工作区派发运行请求。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { parseDesktopProjectEvent } from '../../../../shared/project-events.ts'
import {
  PROJECT_TASK_STORAGE_PATHS,
  type DesktopProjectTaskDefinition,
  type DesktopProjectTaskSaveRequest,
} from '../../../../shared/project-tasks.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import { resolveWorkspaceProject } from '../project-workspace/workspace-project.ts'
import {
  parseProjectTaskDefinition,
  parseProjectTaskEvent,
  parseProjectTaskList,
} from './project-task-types.ts'

type TaskDraft = Omit<DesktopProjectTaskSaveRequest, 'projectId'>

/** 派发给终端工作区的一次性项目脚本运行请求。 */
export interface ProjectTaskLaunchRequest {
  key: number
  projectId: string
  projectName: string
  taskId: string
  name: string
  allowConcurrent: boolean
}

interface ProjectTasksState {
  projectId: string | null
  tasks: readonly DesktopProjectTaskDefinition[]
  launchRequest: ProjectTaskLaunchRequest | null
  loading: boolean
  mutation: string | null
  error: string | null
  clearError(): void
  refreshTasks(): Promise<void>
  saveTask(draft: TaskDraft): Promise<boolean>
  removeTask(taskId: string): Promise<boolean>
  reorderTasks(taskIds: readonly string[]): Promise<boolean>
  runTask(taskId: string): void
  consumeLaunchRequest(key: number): void
}

const ProjectTasksContext = createContext<ProjectTasksState | null>(null)

function formatTaskError(error: unknown): string {
  const raw = error instanceof Error ? error.message : '项目任务操作失败'
  return raw
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

function upsertConfigTask(
  current: readonly DesktopProjectTaskDefinition[],
  nextTask: DesktopProjectTaskDefinition,
): readonly DesktopProjectTaskDefinition[] {
  const index = current.findIndex(task => task.id === nextTask.id)
  if (index !== -1) {
    return current.map(task => (task.id === nextTask.id ? nextTask : task))
  }
  const firstFileIndex = current.findIndex(task => task.source === 'file')
  if (firstFileIndex === -1) return [...current, nextTask]
  return [...current.slice(0, firstFileIndex), nextTask, ...current.slice(firstFileIndex)]
}

function reorderConfigTasks(
  current: readonly DesktopProjectTaskDefinition[],
  taskIds: readonly string[],
): readonly DesktopProjectTaskDefinition[] {
  const configTasks = current.filter(task => task.source !== 'file')
  const configById = new Map(configTasks.map(task => [task.id, task]))
  const seen = new Set<string>()
  const orderedConfig: DesktopProjectTaskDefinition[] = []
  for (const id of taskIds) {
    if (seen.has(id)) continue
    const task = configById.get(id)
    if (task === undefined) continue
    seen.add(id)
    orderedConfig.push(task)
  }
  // 保留并发新增但尚未出现在过期 `taskIds` 里的结构化脚本，防止静默丢项。
  for (const task of configTasks) {
    if (!seen.has(task.id)) orderedConfig.push(task)
  }
  const standaloneFiles = current.filter(task => task.source === 'file')
  return [...orderedConfig, ...standaloneFiles]
}

function affectsMydshScripts(paths: readonly string[]): boolean {
  const prefix = `${PROJECT_TASK_STORAGE_PATHS.directory}/`
  return paths.some(
    path =>
      path === PROJECT_TASK_STORAGE_PATHS.directory ||
      path.startsWith(prefix) ||
      path.endsWith(`/${PROJECT_TASK_STORAGE_PATHS.directory}`),
  )
}

/** 为工作区子组件提供当前项目的 `.mydsh` 脚本列表、增删改排和终端运行入口。 */
export function ProjectTasksProvider({ children }: { children: ReactNode }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const bridge = getDesktopBridge()
  const api = bridge.projectTasks
  const project = resolveWorkspaceProject(snapshot)
  const projectId = project?.projectAccessId ?? null
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const loadSeqRef = useRef(0)
  const launchKey = useRef(0)
  const [tasks, setTasks] = useState<readonly DesktopProjectTaskDefinition[]>([])
  const [launchRequest, setLaunchRequest] = useState<ProjectTaskLaunchRequest | null>(null)
  const [loading, setLoading] = useState(false)
  const [mutation, setMutation] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const clearError = useCallback(() => {
    setError(null)
  }, [])

  const loadTasksForProject = useCallback(
    async (targetProjectId: string, showLoading: boolean): Promise<void> => {
      if (api === undefined) return
      const seq = (loadSeqRef.current += 1)
      if (showLoading) setLoading(true)
      try {
        const value = await api.list(targetProjectId)
        if (projectIdRef.current !== targetProjectId || loadSeqRef.current !== seq) return
        setTasks(parseProjectTaskList(value))
        setError(null)
      } catch (caught) {
        if (projectIdRef.current === targetProjectId && loadSeqRef.current === seq) {
          setError(formatTaskError(caught))
        }
      } finally {
        if (showLoading && projectIdRef.current === targetProjectId && loadSeqRef.current === seq) {
          setLoading(false)
        }
      }
    },
    [api],
  )

  const refreshTasks = useCallback(async () => {
    const currentProjectId = projectIdRef.current
    if (currentProjectId === null) return
    await loadTasksForProject(currentProjectId, false)
  }, [loadTasksForProject])

  useEffect(() => {
    if (api === undefined) return
    return api.onEvent(raw => {
      try {
        const event = parseProjectTaskEvent(raw)
        if (event.projectId !== projectIdRef.current) return
        if (event.type === 'snapshot') {
          setTasks(current => upsertConfigTask(current, event.task))
          return
        }
        if (event.type === 'removed') {
          setTasks(current => current.filter(task => task.id !== event.taskId))
          return
        }
        setTasks(current => reorderConfigTasks(current, event.taskIds))
      } catch (caught) {
        setError(formatTaskError(caught))
      }
    })
  }, [api])

  useEffect(() => {
    loadSeqRef.current += 1
    setTasks([])
    setMutation(null)
    setLoading(false)
    setError(null)
    if (api === undefined || projectId === null) return
    void loadTasksForProject(projectId, true)
  }, [api, loadTasksForProject, projectId])

  useEffect(() => {
    const listen = bridge.projects?.onEvent
    if (api === undefined || projectId === null || typeof listen !== 'function') return
    return listen(raw => {
      const event = parseDesktopProjectEvent(raw)
      if (event === null || event.type !== 'files-changed' || event.projectId !== projectId) return
      if (event.overflow || event.paths.length === 0 || affectsMydshScripts(event.paths)) {
        void loadTasksForProject(projectId, false)
      }
    })
  }, [api, bridge.projects, loadTasksForProject, projectId])

  const saveTask = useCallback(
    async (draft: TaskDraft) => {
      if (api === undefined || projectId === null) return false
      setMutation('save')
      setError(null)
      try {
        const task = parseProjectTaskDefinition(await api.save({ ...draft, projectId }))
        if (projectIdRef.current !== projectId) return false
        loadSeqRef.current += 1
        setTasks(current => upsertConfigTask(current, task))
        return true
      } catch (caught) {
        if (projectIdRef.current === projectId) setError(formatTaskError(caught))
        return false
      } finally {
        if (projectIdRef.current === projectId) setMutation(null)
      }
    },
    [api, projectId],
  )

  const removeTask = useCallback(
    async (taskId: string) => {
      if (api === undefined || projectId === null) return false
      setMutation(taskId)
      setError(null)
      try {
        await api.remove(taskId, projectId)
        if (projectIdRef.current !== projectId) return false
        loadSeqRef.current += 1
        setTasks(current => current.filter(task => task.id !== taskId))
        return true
      } catch (caught) {
        if (projectIdRef.current === projectId) setError(formatTaskError(caught))
        return false
      } finally {
        if (projectIdRef.current === projectId) setMutation(null)
      }
    },
    [api, projectId],
  )

  const reorderTasks = useCallback(
    async (taskIds: readonly string[]) => {
      if (api === undefined || projectId === null) return false
      setMutation('reorder')
      setError(null)
      try {
        await api.reorder(projectId, taskIds)
        if (projectIdRef.current !== projectId) return false
        loadSeqRef.current += 1
        setTasks(current => reorderConfigTasks(current, taskIds))
        return true
      } catch (caught) {
        if (projectIdRef.current === projectId) setError(formatTaskError(caught))
        return false
      } finally {
        if (projectIdRef.current === projectId) setMutation(null)
      }
    },
    [api, projectId],
  )

  const runTask = useCallback(
    (taskId: string) => {
      const task = tasks.find(candidate => candidate.id === taskId)
      if (task === undefined || projectId === null) {
        setError('要运行的项目任务不存在')
        return
      }
      launchKey.current += 1
      setLaunchRequest({
        key: launchKey.current,
        projectId,
        projectName: project?.name ?? '当前项目',
        taskId: task.id,
        name: task.name,
        allowConcurrent: task.allowConcurrent,
      })
      if (snapshot.activeView !== 'terminal') store.setView('terminal')
    },
    [project?.name, projectId, snapshot.activeView, store, tasks],
  )

  const consumeLaunchRequest = useCallback((key: number) => {
    setLaunchRequest(current => (current?.key === key ? null : current))
  }, [])

  const value = useMemo<ProjectTasksState>(
    () => ({
      projectId,
      tasks,
      launchRequest,
      loading,
      mutation,
      error,
      clearError,
      refreshTasks,
      saveTask,
      removeTask,
      reorderTasks,
      runTask,
      consumeLaunchRequest,
    }),
    [
      projectId,
      tasks,
      launchRequest,
      loading,
      mutation,
      error,
      clearError,
      refreshTasks,
      saveTask,
      removeTask,
      reorderTasks,
      runTask,
      consumeLaunchRequest,
    ],
  )
  return <ProjectTasksContext.Provider value={value}>{children}</ProjectTasksContext.Provider>
}

/** 读取当前上下文中的项目脚本状态与操作方法。 */
export function useProjectTasks(): ProjectTasksState {
  const value = useContext(ProjectTasksContext)
  if (value === null) throw new Error('ProjectTasksProvider 尚未挂载')
  return value
}
