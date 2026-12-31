/**
 * ACP 新会话创建与草稿偏好装配纯异步辅助：封装会话创建、草稿模型/推理强度/模式应用、
 * 首条消息提交以及失败回滚清理，保持 `useAcpActions.ts` 聚焦于 React Hook 组合。
 * 运行在 renderer；不持有组件状态或持久订阅。
 */
import {
  closeAcpSession,
  createAcpSession,
  selectAcpMode,
  selectAcpModel,
  selectAcpThoughtLevel,
  sendAcpPrompt,
  setAcpTurbo,
} from './acp-client.ts'
import {
  resolveAcpModelEfforts,
  type AcpFileAttachment,
  type AcpFolderAttachment,
  type AcpImageAttachment,
  type AcpSessionSummary,
  type AcpToolDomain,
} from './acp-types.ts'

/** 创建新 ACP 会话时的可选覆盖参数（支持空态首条消息直发并携带草稿所选模型、推理强度与权限模式）。 */
export interface StartNewAcpSessionOptions {
  readonly projectId?: string | undefined
  readonly workspaceId?: string | null | undefined
  readonly profileId?: string | undefined
  readonly enabledDomains?: readonly AcpToolDomain[] | undefined
  readonly modelId?: string | null | undefined
  readonly thoughtLevelId?: string | null | undefined
  readonly modeId?: string | null | undefined
  readonly turbo?: boolean | undefined
  readonly initialPrompt?: string | undefined
  readonly initialImages?: readonly AcpImageAttachment[] | undefined
  readonly initialFiles?: readonly AcpFileAttachment[] | undefined
  readonly initialFolders?: readonly AcpFolderAttachment[] | undefined
}

/** 归一化启动新 ACP 会话的可选参数（兼容旧式仅传工具域数组调用）。 */
export function normalizeStartOptions(
  input?: StartNewAcpSessionOptions | readonly AcpToolDomain[],
): StartNewAcpSessionOptions {
  if (!input) return {}
  return Array.isArray(input)
    ? { enabledDomains: input as readonly AcpToolDomain[] }
    : (input as StartNewAcpSessionOptions)
}

async function applyDraftPreferences(
  initialSummary: AcpSessionSummary,
  preferences: {
    readonly modelId: string | null
    readonly thoughtLevelId: string | null
    readonly modeId: string | null
    readonly turbo: boolean
  },
): Promise<AcpSessionSummary> {
  let summary = initialSummary
  const { modelId, thoughtLevelId, modeId, turbo } = preferences
  if (
    modelId &&
    modelId !== summary.currentModelId &&
    summary.availableModels.some(item => item.id === modelId)
  ) {
    summary = await selectAcpModel(summary.id, modelId)
  }
  const activeModel = summary.availableModels.find(item => item.id === summary.currentModelId)
  const supportedEfforts = resolveAcpModelEfforts(activeModel, summary.availableThoughtLevels ?? [])
  if (
    thoughtLevelId &&
    thoughtLevelId !== summary.currentThoughtLevelId &&
    supportedEfforts.some(item => item.id === thoughtLevelId)
  ) {
    summary = await selectAcpThoughtLevel(summary.id, thoughtLevelId)
  }
  if (turbo) {
    summary = await setAcpTurbo(summary.id, true)
  } else if (
    modeId &&
    modeId !== summary.currentModeId &&
    summary.availableModes.some(item => item.id === modeId)
  ) {
    summary = await selectAcpMode(summary.id, modeId)
  }
  return summary
}

async function dispatchInitialPrompt(
  sessionId: string,
  opts: StartNewAcpSessionOptions,
): Promise<void> {
  const prompt = opts.initialPrompt?.trim() ?? ''
  const initialImages = opts.initialImages ?? []
  const initialFiles = opts.initialFiles ?? []
  const initialFolders = opts.initialFolders ?? []
  if (prompt || initialImages.length > 0 || initialFiles.length > 0 || initialFolders.length > 0) {
    const hasExtras = initialFiles.length > 0 || initialFolders.length > 0
    await sendAcpPrompt(
      sessionId,
      prompt,
      initialImages,
      hasExtras
        ? {
            ...(initialFiles.length > 0 ? { files: initialFiles } : {}),
            ...(initialFolders.length > 0 ? { folders: initialFolders } : {}),
          }
        : undefined,
    )
  }
}

/** 创建 ACP 会话、应用草稿模型/模式偏好并可选提交首条消息；未注册前失败会自动回收后台会话。 */
export async function launchAndRegisterAcpSession(params: {
  readonly project: { readonly projectId: string; readonly workspaceId: string | null }
  readonly profileId: string
  readonly domains: readonly AcpToolDomain[]
  readonly opts: StartNewAcpSessionOptions
  readonly draft: {
    readonly modelId: string | null
    readonly thoughtLevelId: string | null
    readonly modeId: string | null
    readonly turbo: boolean
  }
  readonly registerOpenedSession: (summary: AcpSessionSummary) => void
}): Promise<void> {
  const { project, profileId, domains, opts, draft, registerOpenedSession } = params
  let createdSessionId: string | null = null
  let registered = false
  try {
    const created = await createAcpSession({
      profileId,
      projectId: project.projectId,
      workspaceId: opts.workspaceId !== undefined ? opts.workspaceId : project.workspaceId,
      enabledDomains: domains,
    })
    createdSessionId = created.id
    const configured = await applyDraftPreferences(created, {
      modelId: opts.modelId !== undefined ? opts.modelId : draft.modelId,
      thoughtLevelId:
        opts.thoughtLevelId !== undefined ? opts.thoughtLevelId : draft.thoughtLevelId,
      modeId: opts.modeId !== undefined ? opts.modeId : draft.modeId,
      turbo: opts.turbo !== undefined ? opts.turbo : draft.turbo,
    })
    // 先提交首条消息（后端同步完成载荷与队列校验即返回），失败时不切换标签以免卸载空态页丢失草稿与附件。
    await dispatchInitialPrompt(configured.id, opts)
    registerOpenedSession(configured)
    registered = true
  } catch (cause) {
    // 偏好应用失败导致会话未注册到界面时主动回收后台会话，避免孤立子进程/租约泄漏。
    if (createdSessionId !== null && !registered) {
      void closeAcpSession(createdSessionId).catch(() => undefined)
    }
    throw cause
  }
}
