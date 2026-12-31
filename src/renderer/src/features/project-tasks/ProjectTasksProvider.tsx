/**
 * 项目脚本状态容器与订阅协调器：运行在 renderer。
 * 随当前选中项目加载 `.mydsh/scripts.json` 与 `.mydsh/scripts/` 混合脚本列表，
 * 订阅 `projectTasks.onEvent` 与 `.mydsh` 文件变更事件以自动刷新，并向终端工作区派发运行请求；
 * 卸载或切换项目时自动取消事件订阅并忽略过期异步结果。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { parseDesktopProjectEvent } from '../../../../shared/project-events.ts'
import {
  PROJECT_TASK_STORAGE_PATHS,
  type DesktopProjectTaskDefinition,
  type DesktopProjectTaskEvent,
  type DesktopProjectTaskSaveRequest,
} from '../../../../shared/project-tasks.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { DesktopProjectTasksApi } from '../../platform/contracts.ts'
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

function stripIpcErrorPrefix(error: unknown): string {
  const message = error instanceof Error ? error.message : '项目任务操作失败'
  return message
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

function mergeUpsertedConfigTask(
  current: readonly DesktopProjectTaskDefinition[],
  nextTask: DesktopProjectTaskDefinition,
): readonly DesktopProjectTaskDefinition[] {
  if (current.some(task => task.id === nextTask.id)) {
    return current.map(task => (task.id === nextTask.id ? nextTask : task))
  }
  const firstFileIndex = current.findIndex(task => task.source === 'file')
  if (firstFileIndex === -1) return [...current, nextTask]
  return [...current.slice(0, firstFileIndex), nextTask, ...current.slice(firstFileIndex)]
}

function applyConfigTaskOrder(
  current: readonly DesktopProjectTaskDefinition[],
  orderedIds: readonly string[],
): readonly DesktopProjectTaskDefinition[] {
  const configTasks = current.filter(task => task.source !== 'file')
  const byId = new Map(configTasks.map(task => [task.id, task]))
  const placed = new Set<string>()
  const reordered: DesktopProjectTaskDefinition[] = []
  for (const id of orderedIds) {
    if (placed.has(id)) continue
    const matched = byId.get(id)
    if (matched === undefined) continue
    placed.add(id)
    reordered.push(matched)
  }
  // 保留并发新增但尚未落入旧 `orderedIds` 的结构化脚本，避免静默丢项。
  for (const task of configTasks) {
    if (!placed.has(task.id)) reordered.push(task)
  }
  const fileScripts = current.filter(task => task.source === 'file')
  return [...reordered, ...fileScripts]
}

function reduceTaskListByEvent(
  current: readonly DesktopProjectTaskDefinition[],
  event: DesktopProjectTaskEvent,
): readonly DesktopProjectTaskDefinition[] {
  if (event.type === 'snapshot') return mergeUpsertedConfigTask(current, event.task)
  if (event.type === 'removed') return current.filter(task => task.id !== event.taskId)
  return applyConfigTaskOrder(current, event.taskIds)
}

function affectsMydshScripts(paths: readonly string[]): boolean {
  const dir = PROJECT_TASK_STORAGE_PATHS.directory
  const prefix = `${dir}/`
  const suffix = `/${dir}`
  return paths.some(path => path === dir || path.startsWith(prefix) || path.endsWith(suffix))
}

interface TaskMutationHookOptions {
  readonly api: DesktopProjectTasksApi | undefined
  readonly projectId: string | null
  readonly projectIdRef: MutableRefObject<string | null>
  readonly loadSeqRef: MutableRefObject<number>
  readonly setTasks: Dispatch<SetStateAction<readonly DesktopProjectTaskDefinition[]>>
  readonly setMutation: Dispatch<SetStateAction<string | null>>
  readonly setError: Dispatch<SetStateAction<string | null>>
}

function useProjectTaskMutations({
  api,
  projectId,
  projectIdRef,
  loadSeqRef,
  setTasks,
  setMutation,
  setError,
}: TaskMutationHookOptions) {
  const runMutation = useCallback(
    async (
      mutationKey: string,
      execute: (
        activeApi: DesktopProjectTasksApi,
        activeProjectId: string,
      ) => Promise<
        (
          current: readonly DesktopProjectTaskDefinition[],
        ) => readonly DesktopProjectTaskDefinition[]
      >,
    ): Promise<boolean> => {
      if (api === undefined || projectId === null) return false
      setMutation(mutationKey)
      setError(null)
      try {
        const applyChange = await execute(api, projectId)
        if (projectIdRef.current !== projectId) return false
        loadSeqRef.current += 1
        setTasks(applyChange)
        return true
      } catch (caught) {
        if (projectIdRef.current === projectId) setError(stripIpcErrorPrefix(caught))
        return false
      } finally {
        if (projectIdRef.current === projectId) setMutation(null)
      }
    },
    [api, loadSeqRef, projectId, projectIdRef, setError, setMutation, setTasks],
  )

  const saveTask = useCallback(
    (draft: TaskDraft) =>
      runMutation('save', async (activeApi, activeProjectId) => {
        const saved = parseProjectTaskDefinition(
          await activeApi.save({ ...draft, projectId: activeProjectId }),
        )
        return current => mergeUpsertedConfigTask(current, saved)
      }),
    [runMutation],
  )

  const removeTask = useCallback(
    (taskId: string) =>
      runMutation(taskId, async (activeApi, activeProjectId) => {
        await activeApi.remove(taskId, activeProjectId)
        return current => current.filter(task => task.id !== taskId)
      }),
    [runMutation],
  )

  const reorderTasks = useCallback(
    (taskIds: readonly string[]) =>
      runMutation('reorder', async (activeApi, activeProjectId) => {
        await activeApi.reorder(activeProjectId, taskIds)
        return current => applyConfigTaskOrder(current, taskIds)
      }),
    [runMutation],
  )

  return { saveTask, removeTask, reorderTasks }
}

/** 为工作区子组件提供当前项目的 `.mydsh` 脚本列表、增删改排和终端运行入口。 */
export function ProjectTasksProvider({ children }: { readonly children: ReactNode }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const bridge = getDesktopBridge()
  const api = bridge.projectTasks
  const project = resolveWorkspaceProject(snapshot)
  const projectId = project?.projectAccessId ?? null
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const loadSeqRef = useRef(0)
  const launchKeyRef = useRef(0)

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
        const rawList = await api.list(targetProjectId)
        if (projectIdRef.current !== targetProjectId || loadSeqRef.current !== seq) return
        setTasks(parseProjectTaskList(rawList))
        setError(null)
      } catch (caught) {
        if (projectIdRef.current === targetProjectId && loadSeqRef.current === seq) {
          setError(stripIpcErrorPrefix(caught))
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
    const activeId = projectIdRef.current
    if (activeId !== null) await loadTasksForProject(activeId, false)
  }, [loadTasksForProject])

  useEffect(() => {
    if (api === undefined) return undefined
    return api.onEvent(raw => {
      try {
        const event = parseProjectTaskEvent(raw)
        if (event.projectId !== projectIdRef.current) return
        setTasks(current => reduceTaskListByEvent(current, event))
      } catch (caught) {
        setError(stripIpcErrorPrefix(caught))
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
    const subscribe = bridge.projects?.onEvent
    if (api === undefined || projectId === null || typeof subscribe !== 'function') return undefined
    return subscribe(raw => {
      const event = parseDesktopProjectEvent(raw)
      if (event === null || event.type !== 'files-changed' || event.projectId !== projectId) return
      if (event.overflow || event.paths.length === 0 || affectsMydshScripts(event.paths)) {
        void loadTasksForProject(projectId, false)
      }
    })
  }, [api, bridge.projects, loadTasksForProject, projectId])

  const { saveTask, removeTask, reorderTasks } = useProjectTaskMutations({
    api,
    projectId,
    projectIdRef,
    loadSeqRef,
    setTasks,
    setMutation,
    setError,
  })

  const runTask = useCallback(
    (taskId: string) => {
      const matched = tasks.find(candidate => candidate.id === taskId)
      if (matched === undefined || projectId === null) {
        setError('要运行的项目任务不存在')
        return
      }
      launchKeyRef.current += 1
      setLaunchRequest({
        key: launchKeyRef.current,
        projectId,
        projectName: project?.name ?? '当前项目',
        taskId: matched.id,
        name: matched.name,
        allowConcurrent: matched.allowConcurrent,
      })
      if (snapshot.activeView !== 'terminal') store.setView('terminal')
    },
    [project?.name, projectId, snapshot.activeView, store, tasks],
  )

  const consumeLaunchRequest = useCallback((key: number) => {
    setLaunchRequest(current => (current?.key === key ? null : current))
  }, [])

  const contextValue = useMemo<ProjectTasksState>(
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
      clearError,
      consumeLaunchRequest,
      error,
      launchRequest,
      loading,
      mutation,
      projectId,
      refreshTasks,
      removeTask,
      reorderTasks,
      runTask,
      saveTask,
      tasks,
    ],
  )

  return (
    <ProjectTasksContext.Provider value={contextValue}>{children}</ProjectTasksContext.Provider>
  )
}

/** 读取当前上下文中的项目脚本状态与操作方法。 */
export function useProjectTasks(): ProjectTasksState {
  const value = useContext(ProjectTasksContext)
  if (value === null) throw new Error('ProjectTasksProvider 尚未挂载')
  return value
}
