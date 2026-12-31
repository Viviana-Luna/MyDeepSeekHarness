/**
 * 会话模型目录、推理等级乐观切换、权限预设目录与斜杠命令目录操作模块。
 * 运行在 renderer；所有异步读取受请求代次与核心连接代次保护，不持有外部长连接。
 */

import {
  parseDesktopSlashCommandLine,
  parseDesktopSlashInvocation,
  type DesktopCommandExecutionResult,
} from '../../../../shared/session-capabilities.ts'
import {
  parsePermissionCatalog,
  parseSelectedModelResponse,
  parseSessionModels,
  permissionCommandError,
  permissionSelectionFrom,
  sessionModelsWithSelection,
  type ModelSelection,
  type SessionModels,
} from '../../domain/session-controls.ts'
import { setCommandDirectoryState, setCommandExecutionState } from './store-engine.ts'
import { formatStoreError } from './store-helpers.ts'
import {
  clearPendingEffortState,
  getSessionControls,
  recordLocalModelSelection,
  updateSessionViewPatch,
} from './store-projections.ts'
import type { WorkspaceStoreRuntime } from './store-types.ts'

/**
 * 并行读取指定会话的 Host Command 目录与 Skill 目录。
 * 同一会话非 force 调用复用在途请求；单侧失败时保留另一侧结果并记录降级原因。
 */
export async function loadSessionCommandDirectory(
  runtime: WorkspaceStoreRuntime,
  sessionIdInput: string | null = runtime.getSnapshot().selectedSessionId,
  force = false,
): Promise<boolean> {
  const sessionId = sessionIdInput
  if (sessionId === null) return false
  const { state, bridge } = runtime
  const current = state.commandDirectories.get(sessionId)
  if (!force && current?.status === 'ready') return true
  const inFlight = state.commandDirectoryRequests.get(sessionId)
  if (!force && inFlight !== undefined) return inFlight

  const api = bridge.commands
  if (api === undefined) {
    setCommandDirectoryState(runtime, sessionId, {
      status: 'error',
      value: null,
      error: '当前桌面桥版本不支持斜杠命令目录；请重新启动更新后的 MyDSH',
      commandError: '需要重新启动更新后的 MyDSH',
      skillError: '需要重新启动更新后的 MyDSH',
    })
    return false
  }

  const requestGeneration = ++state.nextCommandDirectoryGeneration
  state.commandDirectoryGenerations.set(sessionId, requestGeneration)
  const hostGeneration = state.hostGeneration
  setCommandDirectoryState(runtime, sessionId, {
    status: 'loading',
    value: current?.value ?? null,
    error: null,
    commandError: null,
    skillError: null,
  })

  const request = Promise.allSettled([
    Promise.resolve().then(() => api.list(sessionId)),
    Promise.resolve().then(() => api.listSkills(sessionId)),
  ])
    .then(([commandResult, skillResult]) => {
      if (
        hostGeneration !== state.hostGeneration ||
        requestGeneration !== state.commandDirectoryGenerations.get(sessionId)
      ) {
        return false
      }
      const commandError =
        commandResult.status === 'rejected' ? formatStoreError(commandResult.reason) : null
      const skillError =
        skillResult.status === 'rejected' ? formatStoreError(skillResult.reason) : null
      if (commandResult.status === 'rejected' && skillResult.status === 'rejected') {
        const error = `命令目录读取失败：${commandError ?? '未知错误'}；Skill 目录读取失败：${skillError ?? '未知错误'}`
        setCommandDirectoryState(runtime, sessionId, {
          status: 'error',
          value: current?.value ?? null,
          error,
          commandError,
          skillError,
        })
        return false
      }
      setCommandDirectoryState(runtime, sessionId, {
        status: 'ready',
        value: {
          commands: commandResult.status === 'fulfilled' ? commandResult.value : [],
          skills: skillResult.status === 'fulfilled' ? skillResult.value : [],
        },
        error: null,
        commandError,
        skillError,
      })
      return true
    })
    .finally(() => {
      if (state.commandDirectoryRequests.get(sessionId) === request) {
        state.commandDirectoryRequests.delete(sessionId)
      }
    })
  state.commandDirectoryRequests.set(sessionId, request)
  return request
}

/**
 * 读取进程级权限预设目录并与当前选中会话的权限值合成。
 * 目录属于运行核心全局状态，非 force 情况下仅加载一次。
 */
export async function loadPermissionCatalog(
  runtime: WorkspaceStoreRuntime,
  force = false,
): Promise<boolean> {
  const { state, bridge } = runtime
  const snapshot = state.snapshot
  if (!force && snapshot.loadingPermissionCatalog) return false
  if (!force && snapshot.permissionCatalog !== null) return true
  const generation = ++state.permissionCatalogGeneration
  runtime.commit({ loadingPermissionCatalog: true, permissionCatalogError: null })
  try {
    const value = await bridge.host.call('listPermissionPresets', {})
    const catalog = parsePermissionCatalog(value)
    if (catalog === null) throw new Error('运行核心返回了无效的权限预设目录')
    if (generation !== state.permissionCatalogGeneration) return false
    const selectedId = state.snapshot.selectedSessionId
    const currentValue =
      selectedId === null ? null : getSessionControls(state, selectedId).permission
    runtime.commit({
      permissionCatalog: catalog,
      loadingPermissionCatalog: false,
      permissionCatalogError: null,
      sessionPermission: permissionSelectionFrom(currentValue, catalog),
    })
    return true
  } catch (error) {
    if (generation !== state.permissionCatalogGeneration) return false
    runtime.commit({
      loadingPermissionCatalog: false,
      permissionCatalogError: formatStoreError(error),
    })
    return false
  }
}

/**
 * 读取指定会话的模型目录并合成当前模型投影。
 * 已有目录时改为静默后台刷新，避免弹窗展开期间被加载态闪烁打断。
 */
export async function loadSessionModels(
  runtime: WorkspaceStoreRuntime,
  force = false,
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<boolean> {
  if (sessionId === null) return false
  const { state, bridge } = runtime
  const current = runtime.sessionSnapshot(sessionId)
  if (!force && current.loadingSessionModels) return false
  if (!force && current.sessionModels !== null) return true
  const generation = (state.sessionModelsRequests.get(sessionId) ?? 0) + 1
  const hostGeneration = state.hostGeneration
  state.sessionModelsRequests.set(sessionId, generation)
  if (current.sessionModels === null) {
    updateSessionViewPatch(runtime, sessionId, {
      loadingSessionModels: true,
      sessionModelsError: null,
    })
  }
  try {
    const value = await bridge.host.call('getSessionModels', { sessionId })
    const projected =
      state.pendingEffortSelections.get(sessionId) ?? getSessionControls(state, sessionId).model
    const sessionModels = parseSessionModels(value, projected)
    if (sessionModels === null) throw new Error('运行核心返回了无效的模型目录')
    if (
      generation !== state.sessionModelsRequests.get(sessionId) ||
      hostGeneration !== state.hostGeneration
    ) {
      return false
    }
    updateSessionViewPatch(runtime, sessionId, {
      sessionModels,
      loadingSessionModels: false,
      sessionModelsError: null,
    })
    return true
  } catch (error) {
    if (
      generation !== state.sessionModelsRequests.get(sessionId) ||
      hostGeneration !== state.hostGeneration
    ) {
      return false
    }
    updateSessionViewPatch(runtime, sessionId, {
      loadingSessionModels: false,
      sessionModelsError: formatStoreError(error),
    })
    return false
  }
}

async function selectSessionReasoningEffort(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  directory: SessionModels,
  selection: ModelSelection,
): Promise<boolean> {
  const { state, bridge } = runtime
  const hostGeneration = state.hostGeneration
  const effortGeneration = (state.sessionEffortGenerations.get(sessionId) ?? 0) + 1
  state.sessionEffortGenerations.set(sessionId, effortGeneration)
  if (!state.pendingEffortSelections.has(sessionId)) {
    state.confirmedEffortBaselines.set(
      sessionId,
      getSessionControls(state, sessionId).model ?? directory.current,
    )
  }
  state.pendingEffortSelections.set(sessionId, selection)
  updateSessionViewPatch(runtime, sessionId, {
    sessionModels: sessionModelsWithSelection(directory, selection),
    sessionModelsError: null,
  })
  try {
    const value = await bridge.host.call('selectSessionModel', {
      sessionId,
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    })
    const selected = parseSelectedModelResponse(value)
    if (selected === null) throw new Error('运行核心返回了无效的模型选择结果')
    if (hostGeneration !== state.hostGeneration) return false
    if (effortGeneration !== state.sessionEffortGenerations.get(sessionId)) return true
    state.pendingEffortSelections.delete(sessionId)
    state.confirmedEffortBaselines.delete(sessionId)
    recordLocalModelSelection(state, sessionId, selected)
    const latestDirectory = runtime.sessionSnapshot(sessionId).sessionModels ?? directory
    updateSessionViewPatch(runtime, sessionId, {
      sessionModels: sessionModelsWithSelection(latestDirectory, selected),
      sessionModelsError: null,
    })
    return true
  } catch (error) {
    if (hostGeneration !== state.hostGeneration) return false
    if (effortGeneration !== state.sessionEffortGenerations.get(sessionId)) return false
    const rollback =
      getSessionControls(state, sessionId).model ??
      state.confirmedEffortBaselines.get(sessionId) ??
      directory.current
    state.pendingEffortSelections.delete(sessionId)
    state.confirmedEffortBaselines.delete(sessionId)
    const latestDirectory = runtime.sessionSnapshot(sessionId).sessionModels ?? directory
    updateSessionViewPatch(runtime, sessionId, {
      sessionModels: sessionModelsWithSelection(latestDirectory, rollback),
      sessionModelsError: formatStoreError(error),
    })
    return false
  }
}

/**
 * 切换指定会话的模型或推理等级。
 * 同模型内切换推理等级走乐观更新与最新优先提交；切换模型时锁定切换态等待核心确认。
 */
export async function selectSessionModel(
  runtime: WorkspaceStoreRuntime,
  selection: ModelSelection,
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<boolean> {
  if (sessionId === null) return false
  const { state, bridge } = runtime
  const session = state.snapshot.sessions.find(item => item.sessionId === sessionId)
  const current = runtime.sessionSnapshot(sessionId)
  const directory = current.sessionModels
  if (session === undefined || directory === null || current.selectingSessionModel) return false

  const group = directory.groups.find(candidate => candidate.id === selection.provider)
  const model = group?.models.find(candidate => candidate.id === selection.model)
  const effortValid =
    selection.reasoningEffort === undefined ||
    model?.reasoning?.efforts.some(effort => effort.id === selection.reasoningEffort) === true
  if (model === undefined || !effortValid) return false

  const isEffortOnlySwitch =
    directory.current.provider === selection.provider &&
    directory.current.model === selection.model &&
    directory.current.reasoningEffort !== selection.reasoningEffort
  if (isEffortOnlySwitch) {
    return selectSessionReasoningEffort(runtime, sessionId, directory, selection)
  }

  clearPendingEffortState(state, sessionId)
  const generation = state.hostGeneration
  updateSessionViewPatch(runtime, sessionId, {
    selectingSessionModel: true,
    sessionModelsError: null,
  })
  try {
    const value = await bridge.host.call('selectSessionModel', {
      sessionId,
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    })
    const selected = parseSelectedModelResponse(value)
    if (selected === null) throw new Error('运行核心返回了无效的模型选择结果')
    if (generation !== state.hostGeneration) return false
    recordLocalModelSelection(state, sessionId, selected)
    const latestDirectory = runtime.sessionSnapshot(sessionId).sessionModels ?? directory
    updateSessionViewPatch(runtime, sessionId, {
      sessionModels: sessionModelsWithSelection(latestDirectory, selected),
      selectingSessionModel: false,
      sessionModelsError: null,
    })
    return true
  } catch (error) {
    if (generation !== state.hostGeneration) return false
    updateSessionViewPatch(runtime, sessionId, {
      selectingSessionModel: false,
      sessionModelsError: formatStoreError(error),
    })
    return false
  }
}

/**
 * 切换指定会话的权限预设；不做乐观更新，最终当前值由运行核心的权限投影帧权威收口。
 */
export async function selectPermissionPreset(
  runtime: WorkspaceStoreRuntime,
  preset: string,
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<boolean> {
  if (sessionId === null) return false
  const { state, bridge } = runtime
  const session = state.snapshot.sessions.find(item => item.sessionId === sessionId)
  const current = runtime.sessionSnapshot(sessionId)
  const selection = current.sessionPermission
  const option = selection?.options.find(candidate => candidate.value === preset)
  if (
    session === undefined ||
    selection === null ||
    option?.selectable !== true ||
    current.switchingPermissionPreset
  ) {
    return false
  }
  if (selection.currentValue === preset) return true

  const generation = state.hostGeneration
  updateSessionViewPatch(runtime, sessionId, { switchingPermissionPreset: true })
  try {
    const value = await bridge.host.call('selectPermissionPreset', { sessionId, preset })
    const commandError = permissionCommandError(value)
    if (commandError !== null) throw new Error(commandError)
    if (generation !== state.hostGeneration) return false
    updateSessionViewPatch(runtime, sessionId, { switchingPermissionPreset: false })
    return true
  } catch (error) {
    if (generation === state.hostGeneration) {
      updateSessionViewPatch(runtime, sessionId, { switchingPermissionPreset: false })
      runtime.commit({ error: formatStoreError(error) })
    }
    return false
  }
}

function validateCommandExecutionTarget(
  runtime: WorkspaceStoreRuntime,
  lineInput: string,
  sessionIdInput?: string,
): { readonly sessionId: string; readonly line: string; readonly name: string } | null {
  const { state, bridge } = runtime
  const line = parseDesktopSlashCommandLine(lineInput)
  const sessionId = sessionIdInput ?? state.snapshot.selectedSessionId
  const name = line === null ? null : (parseDesktopSlashInvocation(line)?.name ?? null)
  const api = bridge.commands
  const currentExecution =
    sessionId === null || sessionId === undefined
      ? undefined
      : state.commandExecutions.get(sessionId)
  if (currentExecution?.phase === 'submitting' || currentExecution?.phase === 'running') {
    return null
  }
  if (
    sessionId === null ||
    sessionId === undefined ||
    sessionId !== state.snapshot.selectedSessionId ||
    line === null ||
    name === null ||
    api === undefined
  ) {
    if (sessionId === state.snapshot.selectedSessionId) {
      runtime.commit({
        error:
          api === undefined
            ? '当前桌面桥版本不支持命令；请重新启动更新后的 MyDSH'
            : '请输入有效的斜杠命令',
      })
    }
    return null
  }
  const directory = state.commandDirectories.get(sessionId)
  if (
    directory?.status !== 'ready' ||
    directory.value?.commands.some(command => command.name === name) !== true
  ) {
    if (sessionId === state.snapshot.selectedSessionId) {
      runtime.commit({ error: `未知命令：/${name}` })
    }
    return null
  }
  return { sessionId, line, name }
}

/** 在当前焦点会话执行 Host 斜杠命令，跟踪 submitting/running/success/error 全周期。 */
export async function executeSessionCommand(
  runtime: WorkspaceStoreRuntime,
  lineInput: string,
  sessionIdInput?: string,
): Promise<boolean> {
  const target = validateCommandExecutionTarget(runtime, lineInput, sessionIdInput)
  if (target === null) return false
  const { state, bridge } = runtime
  const { sessionId, line, name } = target
  const requestGeneration = ++state.nextCommandExecutionGeneration
  state.commandExecutionGenerations.set(sessionId, requestGeneration)
  const hostGeneration = state.hostGeneration
  setCommandExecutionState(runtime, sessionId, {
    phase: 'submitting',
    name,
    submittedDraft: lineInput,
  })
  if (sessionId === state.snapshot.selectedSessionId) runtime.commit({ error: null })
  try {
    const result: DesktopCommandExecutionResult | undefined = await bridge.commands!.execute({
      sessionId,
      line,
    })
    if (
      hostGeneration !== state.hostGeneration ||
      requestGeneration !== state.commandExecutionGenerations.get(sessionId)
    ) {
      return false
    }
    if (result === undefined) {
      setCommandExecutionState(runtime, sessionId, {
        phase: 'error',
        name,
        text: '运行核心没有识别这个命令',
      })
      if (sessionId === state.snapshot.selectedSessionId) {
        runtime.commit({ error: `运行核心没有识别 /${name}` })
      }
      return false
    }
    const phase = result.result.kind === 'success' ? 'success' : 'error'
    setCommandExecutionState(runtime, sessionId, {
      phase,
      name,
      commandId: result.commandId,
      ...(result.result.text === undefined ? {} : { text: result.result.text }),
    })
    return phase === 'success'
  } catch (error) {
    if (
      hostGeneration !== state.hostGeneration ||
      requestGeneration !== state.commandExecutionGenerations.get(sessionId)
    ) {
      return false
    }
    const text = formatStoreError(error)
    setCommandExecutionState(runtime, sessionId, { phase: 'error', name, text })
    if (sessionId === state.snapshot.selectedSessionId) runtime.commit({ error: text })
    return false
  }
}
