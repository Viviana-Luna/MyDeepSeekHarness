/**
 * 前端 ACP Remote 客户端封装：经受限 `callRemote` 与 `followRemote` 调用后台 `mydshAcp/*` 服务。
 * 运行在 renderer；无持久状态，所有单次请求与订阅取消均由调用方生命周期管理。
 */
import { callRemote, followRemote } from '../../plugins/sdk.ts'
import type {
  AcpAccountQuotaSnapshot,
  AcpAuthResult,
  AcpEngineProfile,
  AcpFileAttachment,
  AcpHistorySessionItem,
  AcpImageAttachment,
  AcpInstallBuiltinResult,
  AcpInteractionAnswerItem,
  AcpLogoutResult,
  AcpProbeResult,
  AcpQueueAction,
  AcpQueuedPromptPayload,
  AcpSendPromptOptions,
  AcpSessionEvent,
  AcpSessionSummary,
  AcpStatusSnapshot,
  AcpTerminalOutputRead,
  AcpToolDomain,
  AcpUploadFileRequest,
  SaveAcpProfileRequest,
} from './acp-types.ts'

/** 读取 ACP 引擎配置、启用状态、探测缓存与当前活动会话总览。 */
export function fetchAcpStatus(signal?: AbortSignal): Promise<AcpStatusSnapshot> {
  return callRemote('mydshAcp/status', {}, signal) as Promise<AcpStatusSnapshot>
}

/** 切换内置 ACP 功能的全局启用开关（停用时后台立即释放全部会话与进程）。 */
export function setAcpEnabled(enabled: boolean): Promise<boolean> {
  return callRemote('mydshAcp/setEnabled', { enabled }) as Promise<boolean>
}

/** 对指定引擎执行本机动态探测与 `initialize` 握手。 */
export function probeAcpEngine(profileId: string, signal?: AbortSignal): Promise<AcpProbeResult> {
  return callRemote('mydshAcp/probeProfile', { profileId }, signal) as Promise<AcpProbeResult>
}

/** 读取或强制刷新指定 ACP 引擎的账号级剩余额度与重置时间。 */
export function fetchAcpAccountQuota(
  profileId: string,
  force = false,
  signal?: AbortSignal,
): Promise<AcpAccountQuotaSnapshot> {
  return callRemote(
    'mydshAcp/accountQuota',
    { profileId, force },
    signal,
  ) as Promise<AcpAccountQuotaSnapshot>
}

/** 自动安装内置 Antigravity CLI（`agy`）并在安装完成后立即执行探测。 */
export function installBuiltinAcpCli(
  profileId: string,
  signal?: AbortSignal,
): Promise<AcpInstallBuiltinResult> {
  return callRemote(
    'mydshAcp/installBuiltinCli',
    { profileId },
    signal,
  ) as Promise<AcpInstallBuiltinResult>
}

/** 触发指定 ACP 引擎的协议登录（`authenticate`），成功后返回刷新后的探测结果。 */
export function authenticateAcpEngine(
  profileId: string,
  methodId: string | null = null,
  signal?: AbortSignal,
): Promise<AcpAuthResult> {
  return callRemote(
    'mydshAcp/authenticate',
    { profileId, methodId },
    signal,
  ) as Promise<AcpAuthResult>
}

/** 触发指定 ACP 引擎的协议退出登录（`logout`），清理凭据与活动会话并返回最新探测结果。 */
export function logoutAcpEngine(profileId: string, signal?: AbortSignal): Promise<AcpLogoutResult> {
  return callRemote('mydshAcp/logout', { profileId }, signal) as Promise<AcpLogoutResult>
}

/** 新增或更新 ACP 引擎配置。 */
export function saveAcpEngineProfile(request: SaveAcpProfileRequest): Promise<AcpEngineProfile> {
  return callRemote('mydshAcp/saveProfile', { request }) as Promise<AcpEngineProfile>
}

/** 删除自定义 ACP 引擎配置。 */
export function removeAcpEngineProfile(id: string, revision: number): Promise<boolean> {
  return callRemote('mydshAcp/removeProfile', { id, revision }) as Promise<boolean>
}

/** 读取指定项目与引擎下的历史 ACP 会话列表。 */
export function listAcpHistorySessions(request: {
  readonly profileId: string
  readonly projectId: string
  readonly workspaceId: string | null
}): Promise<AcpHistorySessionItem[]> {
  return callRemote('mydshAcp/listSessions', { request }) as Promise<AcpHistorySessionItem[]>
}

/** 创建新的活动 ACP 会话。 */
export function createAcpSession(request: {
  readonly profileId: string
  readonly projectId: string
  readonly workspaceId: string | null
  readonly enabledDomains: readonly AcpToolDomain[]
}): Promise<AcpSessionSummary> {
  return callRemote('mydshAcp/createSession', { request }) as Promise<AcpSessionSummary>
}

/** 打开或恢复历史 ACP 会话。 */
export function openAcpHistorySession(request: {
  readonly profileId: string
  readonly remoteSessionId: string
  readonly projectId: string
  readonly workspaceId: string | null
  readonly title: string | null
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly updatedAt?: number | null
}): Promise<AcpSessionSummary> {
  return callRemote('mydshAcp/openSession', { request }) as Promise<AcpSessionSummary>
}

/** 上传单个普通文件给后台 ACP 内容寻址存储，返回无本机路径的文件回执。 */
export function uploadAcpFile(request: AcpUploadFileRequest): Promise<AcpFileAttachment> {
  return callRemote('mydshAcp/uploadFile', { request }) as Promise<AcpFileAttachment>
}

/** 向活动 ACP 会话发送或排队用户提示词与可选图片/文件/文件夹附件（支持插队抢占）。 */
export function sendAcpPrompt(
  sessionId: string,
  text: string,
  images?: readonly AcpImageAttachment[],
  options?: boolean | AcpSendPromptOptions,
): Promise<boolean> {
  const steer = typeof options === 'boolean' ? options : options?.steer === true
  const files = typeof options === 'object' ? (options.files ?? []) : []
  const folders = typeof options === 'object' ? (options.folders ?? []) : []
  if (files.length > 0 || folders.length > 0) {
    const request = {
      sessionId,
      text,
      ...(images && images.length > 0 ? { images: [...images] } : {}),
      ...(files.length > 0 ? { files: [...files] } : {}),
      ...(folders.length > 0 ? { folders: [...folders] } : {}),
      ...(steer ? { steer: true } : {}),
    }
    return callRemote('mydshAcp/submitPrompt', { request }) as Promise<boolean>
  }
  const payload =
    images && images.length > 0 ? { sessionId, text, images: [...images] } : { sessionId, text }
  const endpoint = steer ? 'mydshAcp/steerPrompt' : 'mydshAcp/prompt'
  return callRemote(endpoint, payload) as Promise<boolean>
}

/** 修改活动 ACP 会话待发队列中的单条消息（移除、编辑、调整顺序或插队立即发送）。 */
export function updateAcpQueue(request: {
  readonly sessionId: string
  readonly itemId: string
  readonly action: AcpQueueAction
  readonly text?: string | null
  readonly targetIndex?: number | null
}): Promise<boolean> {
  return callRemote('mydshAcp/updateQueue', { request }) as Promise<boolean>
}

/** 按需读取活动 ACP 会话单条排队消息的完整文本与图片附件（不修改队列）。 */
export function readAcpQueueItem(request: {
  readonly sessionId: string
  readonly itemId: string
}): Promise<AcpQueuedPromptPayload | null> {
  return callRemote('mydshAcp/readQueueItem', { request }) as Promise<AcpQueuedPromptPayload | null>
}

/** 中止活动 ACP 会话当前轮次。 */
export function cancelAcpTurn(sessionId: string): Promise<boolean> {
  return callRemote('mydshAcp/cancel', { sessionId }) as Promise<boolean>
}

/** 非消费式读取指定 ACP 托管终端的增量输出块。 */
export function readAcpTerminalOutput(request: {
  readonly sessionId: string
  readonly terminalId: string
  readonly from: number
}): Promise<AcpTerminalOutputRead> {
  return callRemote('mydshAcp/readTerminalOutput', { request }) as Promise<AcpTerminalOutputRead>
}

/** 经用户二次确认后精准终止单个 ACP 客户端托管终端进程。 */
export function killAcpTerminal(request: {
  readonly sessionId: string
  readonly terminalId: string
}): Promise<boolean> {
  return callRemote('mydshAcp/killTerminal', { request }) as Promise<boolean>
}

/** 答复 ACP 引擎的权限审批请求。 */
export function respondAcpPermission(request: {
  readonly sessionId: string
  readonly requestId: string
  readonly optionId: string | null
}): Promise<boolean> {
  return callRemote('mydshAcp/respondPermission', { request }) as Promise<boolean>
}

/** 答复由 MyDSH 外围工具转发的确认卡请求。 */
export function respondAcpInteraction(request: {
  readonly sessionId: string
  readonly interactionId: string
  readonly cancelled: boolean
  readonly answers: readonly AcpInteractionAnswerItem[]
}): Promise<boolean> {
  return callRemote('mydshAcp/respondInteraction', { request }) as Promise<boolean>
}

/** 切换活动 ACP 会话的模型。 */
export function selectAcpModel(sessionId: string, modelId: string): Promise<AcpSessionSummary> {
  return callRemote('mydshAcp/setModel', { sessionId, modelId }) as Promise<AcpSessionSummary>
}

/** 切换活动 ACP 会话的模型推理强度。 */
export function selectAcpThoughtLevel(
  sessionId: string,
  thoughtLevelId: string,
): Promise<AcpSessionSummary> {
  return callRemote('mydshAcp/setThoughtLevel', {
    sessionId,
    thoughtLevelId,
  }) as Promise<AcpSessionSummary>
}

/** 切换活动 ACP 会话的操作模式。 */
export function selectAcpMode(sessionId: string, modeId: string): Promise<AcpSessionSummary> {
  return callRemote('mydshAcp/setMode', { sessionId, modeId }) as Promise<AcpSessionSummary>
}

/** 开关活动 ACP 会话的客户端 Turbo 自动放行模式。 */
export function setAcpTurbo(sessionId: string, enabled: boolean): Promise<AcpSessionSummary> {
  return callRemote('mydshAcp/setTurbo', { sessionId, enabled }) as Promise<AcpSessionSummary>
}

/** 关闭单个活动 ACP 会话标签并释放其会话级租约（保留历史记录）。 */
export function closeAcpSession(sessionId: string): Promise<boolean> {
  return callRemote('mydshAcp/closeSession', { sessionId }) as Promise<boolean>
}

/** 彻底删除一条活动或历史 ACP 会话，并清理本地与远端历史记录。 */
export function deleteAcpSession(request: {
  readonly profileId: string
  readonly sessionId: string | null
  readonly remoteSessionId: string | null
}): Promise<boolean> {
  return callRemote('mydshAcp/deleteSession', { request }) as Promise<boolean>
}

/** 订阅单个活动 ACP 会话的实时事件流；调用方负责在卸载或关闭时执行返回的取消函数。 */
export function subscribeAcpSessionEvents(
  sessionId: string,
  onEvent: (event: AcpSessionEvent) => void,
  onError: (message: string) => void,
): () => void {
  return followRemote(
    'mydshAcp/events',
    { sessionId },
    value => {
      if (value && typeof value === 'object') onEvent(value as AcpSessionEvent)
    },
    onError,
  )
}
