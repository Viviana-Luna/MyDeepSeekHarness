/**
 * 项目手动调序并发控制器：负责项目列表拖拽重排的乐观更新、手动排序模式同步、
 * 串行化 Host 写盘队列、过期请求跳过以及失败回滚。
 * 运行在 renderer；仅读写受控运行时与本地存储，不持有外部长连接。
 */

import { persistProjectManualOrder } from '../../domain/project-order.ts'
import { parseManagedProjectsResult } from './spaces.ts'
import { formatStoreError, reorderItemsByIds } from './store-helpers.ts'
import type { WorkspaceStoreRuntime } from './store-types.ts'

async function syncManualProjectSortMode(
  runtime: WorkspaceStoreRuntime,
  seq: number,
): Promise<boolean> {
  const { state, hooks } = runtime
  const ok = await hooks.updateSettings({ projectSortMode: 'manual' })
  if (ok) return true
  state.pendingManualSortModeSync = true
  if (seq === state.projectOrderRequestSeq) {
    const rollbackMode = state.confirmedProjectSortMode
    state.confirmedProjectSortMode = null
    if (
      rollbackMode !== null &&
      state.snapshot.settings !== null &&
      state.snapshot.settings.projectSortMode === 'manual'
    ) {
      runtime.commit({ settings: { ...state.snapshot.settings, projectSortMode: rollbackMode } })
    }
  }
  return false
}

function rollbackProjectOrder(
  runtime: WorkspaceStoreRuntime,
  rollbackIds: readonly string[],
  error: unknown,
): void {
  const snapshot = runtime.getSnapshot()
  const rolledBackProjects = reorderItemsByIds(snapshot.projects, rollbackIds)
  const rolledBackManaged = reorderItemsByIds(snapshot.managedProjects, rollbackIds)
  const rolledBackManualOrder = rolledBackProjects.map(project => project.id)
  persistProjectManualOrder(runtime.storage, rolledBackManualOrder)
  runtime.commit({
    projects: rolledBackProjects,
    managedProjects: rolledBackManaged,
    projectManualOrder: rolledBackManualOrder,
    error: formatStoreError(error),
  })
}

function captureProjectOrderBaseline(runtime: WorkspaceStoreRuntime): readonly string[] {
  const snapshot = runtime.getSnapshot()
  if (snapshot.projectManualOrder.length > 0) {
    return reorderItemsByIds(snapshot.projects, snapshot.projectManualOrder).map(
      project => project.id,
    )
  }
  return snapshot.projects.map(project => project.id)
}

function persistProjectOrderOnHost(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly seq: number
    readonly hostGeneration: number
    readonly projectIds: readonly string[]
    readonly nextManualOrder: readonly string[]
    readonly manualModePromise: Promise<boolean>
  },
): Promise<boolean> {
  const { state, bridge, hooks } = runtime
  const { seq, hostGeneration, projectIds, nextManualOrder, manualModePromise } = options
  const run = async (): Promise<boolean> => {
    if (hostGeneration !== state.hostGeneration) {
      await manualModePromise
      return false
    }
    // 等待前序落盘期间已被更新的调序取代，直接跳过过期 RPC 防止旧顺序覆盖新顺序。
    if (seq !== state.projectOrderRequestSeq) return manualModePromise
    try {
      const raw = await bridge.host.call('setManagedProjectOrder', { projectIds })
      if (hostGeneration !== state.hostGeneration) {
        await manualModePromise
        return false
      }
      if (seq !== state.projectOrderRequestSeq) {
        if (state.confirmedProjectOrderIds !== null) {
          state.confirmedProjectOrderIds = nextManualOrder
        }
        return manualModePromise
      }
      state.confirmedProjectOrderIds = null
      const parsed = parseManagedProjectsResult(raw)
      if (parsed !== null) runtime.commit({ managedProjects: parsed })
      await hooks.refreshSessions()
      return manualModePromise
    } catch (error) {
      await manualModePromise
      if (hostGeneration === state.hostGeneration && seq === state.projectOrderRequestSeq) {
        const rollbackIds = state.confirmedProjectOrderIds ?? []
        state.confirmedProjectOrderIds = null
        rollbackProjectOrder(runtime, rollbackIds, error)
      }
      return false
    }
  }

  const previousTail = state.projectOrderWriteTail
  const resultPromise = previousTail.then(run, run)
  state.projectOrderWriteTail = resultPromise.then(
    () => undefined,
    () => undefined,
  )
  return resultPromise
}

/**
 * 按完整 ID 序列重排项目并自动切换至手动排序模式。
 * 本地立即乐观更新，受管项目写盘按严格串行队列提交并在最后一次失败时完整回滚至基线。
 */
export async function reorderProjectsByIds(
  runtime: WorkspaceStoreRuntime,
  orderedProjectIds: readonly string[],
): Promise<boolean> {
  if (orderedProjectIds.length === 0) return false
  const { state, storage } = runtime
  const snapshot = state.snapshot
  const seq = ++state.projectOrderRequestSeq
  const hostGeneration = state.hostGeneration
  const canPersistOnHost =
    state.managedProjectsSupported && snapshot.workspaceCapability === 'available'
  if (canPersistOnHost && state.confirmedProjectOrderIds === null) {
    state.confirmedProjectOrderIds = captureProjectOrderBaseline(runtime)
  }

  const nextProjects = reorderItemsByIds(snapshot.projects, orderedProjectIds)
  const nextManaged = reorderItemsByIds(snapshot.managedProjects, orderedProjectIds)
  const nextManualOrder = nextProjects.map(project => project.id)
  const previousSortMode = snapshot.settings?.projectSortMode
  if (
    state.confirmedProjectSortMode === null &&
    previousSortMode !== undefined &&
    previousSortMode !== 'manual'
  ) {
    state.confirmedProjectSortMode = previousSortMode
  }
  const shouldSwitchToManual = previousSortMode !== 'manual'
  const needsManualModeSync =
    shouldSwitchToManual ||
    state.pendingManualSortModeSync ||
    state.confirmedProjectSortMode !== null

  persistProjectManualOrder(storage, nextManualOrder)
  runtime.commit({
    projects: nextProjects,
    managedProjects: nextManaged,
    projectManualOrder: nextManualOrder,
    ...(shouldSwitchToManual && snapshot.settings !== null
      ? { settings: { ...snapshot.settings, projectSortMode: 'manual' } }
      : {}),
    error: null,
  })

  const manualModePromise = needsManualModeSync
    ? syncManualProjectSortMode(runtime, seq)
    : Promise.resolve(true)
  if (!canPersistOnHost) {
    state.confirmedProjectOrderIds = null
    return manualModePromise
  }
  return persistProjectOrderOnHost(runtime, {
    seq,
    hostGeneration,
    projectIds: nextManaged.map(project => project.id),
    nextManualOrder,
    manualModePromise,
  })
}

/** 通过相对位置锚点调整单个受管项目的排列顺序。 */
export async function reorderManagedProject(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
  beforeProjectId: string | null,
): Promise<boolean> {
  if (runtime.getSnapshot().workspaceCapability !== 'available') return false
  try {
    await runtime.bridge.host.call('reorderManagedProject', { projectId, beforeProjectId })
    await runtime.hooks.refreshSessions()
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  }
}
