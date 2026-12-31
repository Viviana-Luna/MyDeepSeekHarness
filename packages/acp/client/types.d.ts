/**
 * `@mydsh/acp` 公开跨进程契约类型：引擎配置、探测摘要、活动会话、时间轴项目、
 * ACP 审批请求与 MyDSH 外围工具确认卡载荷；不包含任何密钥或进程句柄。
 */

/** 允许经 ACP MCP Bridge 向外部引擎按需开放的 MyDSH 工具域。 */
export type AcpToolDomain =
  'database' | 'ssh' | 'browser' | 'computer' | 'sessions' | 'subagents' | 'github' | 'media'

/** 已保存的 ACP 引擎配置公开描述。 */
export interface AcpEngineProfile {
  id: string
  revision: number
  name: string
  builtin: 'antigravity' | null
  command: string
  args: string[]
  sandbox: boolean
  defaultDomains: AcpToolDomain[]
  disabled: boolean
}

/** 新增或更新 ACP 引擎配置的请求参数。 */
export interface SaveAcpProfileRequest {
  id: string | null
  revision: number | null
  name: string
  command: string
  args: string[]
  sandbox: boolean
  defaultDomains: AcpToolDomain[]
  disabled: boolean
}

/** 外部 ACP 服务端声明的认证方式摘要。 */
export interface AcpAuthMethod {
  id: string
  name: string
  description: string | null
  type?: 'agent' | 'terminal'
  args?: string[]
  env?: Record<string, string>
}

/** ACP 服务端通过 `available_commands_update` 下发的单条斜杠命令定义。 */
export interface AcpAvailableCommand {
  name: string
  description: string
  inputHint?: string | null
}

/** 对单个 ACP 引擎执行可执行文件定位与 `initialize` 握手的探测结果。 */
export interface AcpProbeResult {
  profileId: string
  available: boolean
  executablePath: string | null
  agentName: string | null
  agentVersion: string | null
  protocolVersion: number | null
  supportsLoad: boolean
  supportsList: boolean
  supportsLogout?: boolean
  mcpCapabilities?: {
    http: boolean
    sse: boolean
  }
  authMethods: AcpAuthMethod[]
  availableModels?: AcpOptionItem[]
  defaultModelId?: string | null
  availableThoughtLevels?: AcpOptionItem[]
  defaultThoughtLevelId?: string | null
  availableModes?: AcpOptionItem[]
  defaultModeId?: string | null
  availableCommands?: AcpAvailableCommand[]
  missingExecutable?: boolean
  authRequired?: boolean
  error: string | null
  checkedAt: number
}

/** 触发 ACP 引擎协议级登录（`authenticate`）后的结果摘要。 */
export interface AcpAuthResult {
  profileId: string
  methodId: string
  authenticated: boolean
  probe: AcpProbeResult
}

/** 触发 ACP 引擎协议级退出登录（`logout`）后的结果摘要。 */
export interface AcpLogoutResult {
  profileId: string
  loggedOut: boolean
  probe: AcpProbeResult
}

/** 自动安装内置 ACP CLI（当前支持 Antigravity `agy`）的结果摘要。 */
export interface AcpInstallBuiltinResult {
  profileId: string
  installed: boolean
  executablePath: string
  probe: AcpProbeResult
}

/** 单个 ACP 引擎缓存的模型、推理强度、权限模式与斜杠命令目录（供新会话草稿阶段直接使用）。 */
export interface AcpProfileCatalog {
  profileId: string
  availableModels: AcpOptionItem[]
  defaultModelId: string | null
  availableThoughtLevels?: AcpOptionItem[]
  defaultThoughtLevelId?: string | null
  availableModes: AcpOptionItem[]
  defaultModeId: string | null
  availableCommands?: AcpAvailableCommand[]
  updatedAt: number
}

/** ACP 模型附带的剩余额度摘要（仅在外部 ACP 引擎主动上报时展示）。 */
export interface AcpModelQuota {
  remainingPercent: number | null
  resetAt: string | null
  label: string | null
}

/** 单个 ACP 账号额度窗口条目（例如 5 小时窗口或每周额度）。 */
export interface AcpAccountQuotaBucket {
  id: string
  name: string
  window: string | null
  remainingPercent: number | null
  resetAt: string | null
  disabled: boolean
  description: string | null
}

/** 按模型族聚合的 ACP 账号额度分组（例如 Gemini 模型、Claude 与 GPT 模型）。 */
export interface AcpAccountQuotaGroup {
  name: string
  description: string | null
  buckets: AcpAccountQuotaBucket[]
}

/** 单个 ACP 引擎的账号额度快照。 */
export interface AcpAccountQuotaSnapshot {
  profileId: string
  supported: boolean
  groups: AcpAccountQuotaGroup[]
  description: string | null
  error: string | null
  fetchedAt: number
}

/** ACP 会话实时上下文占用与累计 Token/费用读数（来自 `usage_update` 或 `session/prompt`）。 */
export interface AcpSessionUsage {
  contextUsed: number | null
  contextSize: number | null
  inputTokens: number | null
  outputTokens: number | null
  cachedReadTokens: number | null
  totalTokens: number | null
  costAmount: number | null
  costCurrency: string | null
}

/** ACP 会话可切换的模型、推理强度或模式候选项。 */
export interface AcpOptionItem {
  id: string
  name: string
  description: string | null
  efforts?: AcpOptionItem[]
  quota?: AcpModelQuota | null
}

/** 活动 ACP 会话的状态枚举。 */
export type AcpSessionStatus = 'starting' | 'idle' | 'running' | 'closed' | 'error'

/** 活动或历史 ACP 会话摘要。 */
export interface AcpSessionSummary {
  id: string
  remoteSessionId: string | null
  profileId: string
  profileName: string
  projectId: string
  workspaceId: string | null
  cwd: string
  title: string
  status: AcpSessionStatus
  enabledDomains: AcpToolDomain[]
  currentModelId: string | null
  availableModels: AcpOptionItem[]
  currentThoughtLevelId?: string | null
  availableThoughtLevels?: AcpOptionItem[]
  currentModeId: string | null
  availableModes: AcpOptionItem[]
  availableCommands?: AcpAvailableCommand[]
  turbo: boolean
  usage?: AcpSessionUsage | null
  error: string | null
  updatedAt: number
}

/** ACP 历史会话目录行（仅记录由 MyDSH 创建并持久化在本地索引中的对话）。 */
export interface AcpHistorySessionItem {
  remoteSessionId: string
  profileId: string
  projectId: string
  workspaceId: string | null
  cwd: string
  /** 可选原始目录：项目删除迁移至 Work 或路径变更后保留，供按目录分桶索引历史的引擎降级恢复。 */
  sourceCwd?: string | null
  /** 该历史会话最后选定的模型标识，用于重开时按会话恢复而不受引擎全局默认值覆盖。 */
  modelId?: string | null
  /** 该历史会话最后选定的推理强度档位标识（不支持推理强度时为 `null`）。 */
  thoughtLevelId?: string | null
  title: string
  source: 'remote' | 'local'
  updatedAt: number
}

/** ACP 工具调用中携带的内联代码差异块。 */
export interface AcpToolDiff {
  path: string
  oldText: string | null
  newText: string
  patch?: string | null
  additions?: number
  deletions?: number
  truncated?: boolean
}

/** ACP 计划列表中的单个条目。 */
export interface AcpPlanEntry {
  content: string
  status: string
  priority: string | null
}

/** 允许附带给 ACP 会话的图片媒体类型（与 MyDSH 原生附件白名单保持一致）。 */
export type AcpImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** 发送给 ACP 引擎或在时间轴展示的单张图片附件（纯内存载荷，不含本机路径）。 */
export interface AcpImageAttachment {
  name: string
  mediaType: AcpImageMediaType
  base64: string
  bytes: number
}

/** 上传单个普通文件附件给后台 ACP 内容寻址存储的请求参数。 */
export interface AcpUploadFileRequest {
  name: string
  data: string
  mimeType?: string | null
}

/** 已由后台 ACP 存储持久化并返回给前端的无路径文件附件回执。 */
export interface AcpFileAttachment {
  attachmentId: string
  name: string
  mimeType: string
  bytes: number
}

/** 附加到 ACP 消息的本机文件夹及其有界目录树摘要。 */
export interface AcpFolderAttachment {
  id: string
  name: string
  path: string
  fileUri: string
  entryCount: number
  truncated: boolean
  treeSummary: string
}

/** 展示在 ACP 用户气泡中的文件夹轻量摘要。 */
export interface AcpUserFolderSummary {
  name: string
  entryCount: number
  truncated: boolean
}

/** ACP 助手或工具产出的轻量图片/媒体引用（不内联原始 Base64，防止会话快照膨胀）。 */
export interface AcpMediaRef {
  attachmentId?: string
  name: string
  mimeType: string
  bytes?: number
  sourcePath?: string
}

/** 经 `mydshAcp/submitPrompt` 提交文本、图片、文件与文件夹附件的统一请求参数。 */
export interface AcpSubmitPromptRequest {
  sessionId: string
  text: string
  images?: AcpImageAttachment[]
  files?: AcpFileAttachment[]
  folders?: AcpFolderAttachment[]
  steer?: boolean
}

/** ACP 会话时间轴中的单条渲染记录。 */
export type AcpTimelineItem =
  | {
      kind: 'user'
      id: string
      text: string
      images?: AcpImageAttachment[]
      files?: AcpFileAttachment[]
      folders?: AcpUserFolderSummary[]
      createdAt: number
    }
  | {
      kind: 'thought'
      id: string
      text: string
      streaming?: boolean
      createdAt: number
    }
  | {
      kind: 'assistant'
      id: string
      text: string
      streaming: boolean
      images?: AcpMediaRef[]
      assets?: string[]
      createdAt: number
    }
  | {
      kind: 'tool'
      id: string
      toolCallId: string
      toolName?: string | null
      title: string
      toolKind: string | null
      status: string
      inputPreview: string | null
      outputText: string | null
      diffs: AcpToolDiff[]
      images?: AcpMediaRef[]
      paths?: string[]
      terminalId?: string
      durationMs?: number
      startedAt?: number
      updatedAt: number
    }
  | {
      kind: 'plan'
      id: string
      title?: string | null
      summary?: string | null
      markdown?: string | null
      filePath?: string | null
      entries: AcpPlanEntry[]
      updatedAt: number
    }
  | {
      kind: 'notice'
      id: string
      tone: 'info' | 'error'
      text: string
      authRequired?: boolean
      createdAt: number
    }

/** ACP 服务端 `session/request_permission` 提供的单个审批选项。 */
export interface AcpPermissionOption {
  optionId: string
  name: string
  kind: string
}

/** 待用户确认的 ACP 引擎权限审批请求。 */
export interface AcpPermissionRequest {
  requestId: string
  toolCallId: string | null
  title: string
  toolKind: string | null
  inputPreview: string | null
  options: AcpPermissionOption[]
  createdAt: number
}

/** MyDSH 外围工具确认卡或 ACP 引擎提问卡的单个可选项。 */
export interface AcpInteractionOption {
  label: string
  description: string | null
  /** 底层提交值（例如 ACP `elicitation/create` 的 `const` / `enum` 原始值）；缺省时按 `label` 提交。 */
  value?: string | null
}

/** MyDSH 外围工具确认卡或 ACP 引擎提问卡的单条问题项。 */
export interface AcpInteractionQuestion {
  id: string
  header: string
  question: string
  detail: string | null
  multiSelect: boolean
  options: AcpInteractionOption[]
  /** 是否展示自定义文本输入框（例如自由文本题或配套 `_other` 字段）。 */
  allowCustomText?: boolean
  /** 自定义文本输入框提示语。 */
  customPlaceholder?: string | null
  /** 自由输入的值类型约束，供前端校验数字与整数输入。 */
  inputKind?: 'text' | 'number' | 'integer'
  /** 是否为必填项；必填题不可跳过。 */
  required?: boolean
}

/** 由 MyDSH 外围工具或外部 ACP 引擎（`elicitation/create`）转发至 ACP 浮岛的交互卡片请求。 */
export interface AcpUserInteractionRequest {
  interactionId: string
  /** 交互来源：`mydsh-tool` 为外围工具确认卡，`acp-elicitation` 为外部 ACP 引擎选择/表单卡。 */
  source?: 'mydsh-tool' | 'acp-elicitation'
  /** 卡片整体引导文案（如 ACP `elicitation/create` 的 `message`）。 */
  message?: string | null
  questions: AcpInteractionQuestion[]
  createdAt: number
}

/** 用户对单条 MyDSH 确认卡问题的回答。 */
export interface AcpInteractionAnswerItem {
  id: string
  selected: string[]
  customText: string | null
}

/** ACP 桌面工作区总览快照。 */
export interface AcpStatusSnapshot {
  enabled: boolean
  profiles: AcpEngineProfile[]
  probes: AcpProbeResult[]
  catalogs?: AcpProfileCatalog[]
  quotas?: AcpAccountQuotaSnapshot[]
  history?: AcpHistorySessionItem[]
  sessions: AcpSessionSummary[]
}

/** 创建新 ACP 会话的请求参数。 */
export interface AcpCreateSessionRequest {
  profileId: string
  projectId: string
  workspaceId: string | null
  enabledDomains: AcpToolDomain[]
}

/** 恢复或打开历史 ACP 会话的请求参数。 */
export interface AcpOpenSessionRequest {
  profileId: string
  remoteSessionId: string
  projectId: string
  workspaceId: string | null
  title: string | null
  enabledDomains: AcpToolDomain[]
  updatedAt?: number | null
}

/** 查询历史 ACP 会话列表的请求参数。 */
export interface AcpListSessionsRequest {
  profileId: string
  projectId: string
  workspaceId: string | null
}

/** 删除活动或历史 ACP 会话的请求参数。 */
export interface AcpDeleteSessionRequest {
  profileId: string
  sessionId: string | null
  remoteSessionId: string | null
}

/** 答复 ACP 引擎权限审批的请求参数。 */
export interface AcpRespondPermissionRequest {
  sessionId: string
  requestId: string
  optionId: string | null
}

/** 待发送队列中的单条 ACP 消息摘要（不含图片原始 Base64，避免事件流重复传输大载荷）。 */
export interface AcpQueuedPromptItem {
  id: string
  text: string
  imageCount: number
  fileCount?: number
  folderCount?: number
  editable: boolean
  createdAt: number
}

/** 按需读取 ACP 待发队列单条完整载荷（含图片与文件附件）的请求参数。 */
export interface AcpReadQueueItemRequest {
  sessionId: string
  itemId: string
}

/** 单条 ACP 排队消息的完整文本、图片、文件与文件夹附件载荷，供前端撤回编辑回填输入框。 */
export interface AcpQueuedPromptPayload {
  id: string
  text: string
  images: readonly AcpImageAttachment[]
  files?: readonly AcpFileAttachment[]
  folders?: readonly AcpFolderAttachment[]
}

/** 修改活动 ACP 会话待发队列单条项目的请求参数。 */
export interface AcpUpdateQueueRequest {
  sessionId: string
  itemId: string
  action: 'remove' | 'steer' | 'edit' | 'reorder'
  text?: string | null
  targetIndex?: number | null
}

/** 答复 MyDSH 外围工具确认卡的请求参数。 */
export interface AcpRespondInteractionRequest {
  sessionId: string
  interactionId: string
  cancelled: boolean
  answers: AcpInteractionAnswerItem[]
}

/** ACP 客户端托管终端的运行状态枚举。 */
export type AcpTerminalStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'

/** 单个 ACP 客户端托管终端的只读摘要。 */
export interface AcpTerminalSummary {
  readonly terminalId: string
  readonly command: string
  readonly cwd: string
  readonly status: AcpTerminalStatus
  readonly exitCode?: number
  readonly signal?: string
  readonly startedAt: number
  readonly finishedAt?: number
  readonly outputTotal: number
}

/** 单块 ACP 托管终端增量输出。 */
export interface AcpTerminalOutputChunk {
  readonly at: number
  readonly text: string
  readonly channel: 'stdout' | 'stderr'
  readonly gapBefore?: true
}

/** 非消费式读取 ACP 托管终端输出的结果。 */
export interface AcpTerminalOutputRead {
  readonly chunks: readonly AcpTerminalOutputChunk[]
  readonly next: number
  readonly lossy: boolean
}

/** 读取 ACP 托管终端增量输出的请求参数。 */
export interface AcpReadTerminalOutputRequest {
  readonly sessionId: string
  readonly terminalId: string
  readonly from: number
}

/** 终止单个 ACP 托管终端的请求参数。 */
export interface AcpKillTerminalRequest {
  readonly sessionId: string
  readonly terminalId: string
}

/** 活动 ACP 会话的完整前端快照。 */
export interface AcpSessionDetailSnapshot {
  session: AcpSessionSummary
  timeline: AcpTimelineItem[]
  pendingPermissions: AcpPermissionRequest[]
  pendingInteractions: AcpUserInteractionRequest[]
  queuedPrompts?: AcpQueuedPromptItem[]
  terminals?: AcpTerminalSummary[]
}

/** 单个 ACP 会话流式事件（首帧为完整快照，后续推送实时增量）。 */
export type AcpSessionEvent =
  | {
      type: 'snapshot'
      snapshot: AcpSessionDetailSnapshot
    }
  | {
      type: 'session'
      session: AcpSessionSummary
    }
  | {
      type: 'item-upsert'
      item: AcpTimelineItem
    }
  | {
      type: 'item-delta'
      id: string
      kind: 'user' | 'thought' | 'assistant'
      delta: string
    }
  | {
      type: 'permission-added'
      permission: AcpPermissionRequest
    }
  | {
      type: 'permission-resolved'
      requestId: string
    }
  | {
      type: 'interaction-added'
      interaction: AcpUserInteractionRequest
    }
  | {
      type: 'interaction-resolved'
      interactionId: string
    }
  | {
      type: 'queue-updated'
      queue: AcpQueuedPromptItem[]
    }
  | {
      type: 'terminal-state'
      terminal: AcpTerminalSummary
    }
  | {
      type: 'terminal-output'
      terminalId: string
      total: number
    }

/** 跨引擎会话选择器所需的单条 ACP 会话只读摘要。 */
export interface AcpReadableSessionSummary {
  readonly refId: string
  readonly liveId?: string
  readonly profileId: string
  readonly profileName: string
  readonly remoteSessionId: string | null
  readonly title: string
  readonly cwd: string
  readonly updatedAt: number
}

/** 按引用标识读取出的单条 ACP 会话时间轴与基础元数据。 */
export interface AcpReadableSessionData {
  readonly refId: string
  readonly title: string
  readonly cwd: string
  readonly profileName: string
  readonly updatedAt: number
  readonly timeline: readonly AcpTimelineItem[]
}

/** 读取 ACP 会话时间轴的联合定位目标。 */
export type AcpReadableSessionTarget =
  | { readonly kind: 'acp-live'; readonly liveSessionId: string }
  | { readonly kind: 'acp'; readonly profileId: string; readonly remoteSessionId: string }

/** 无头 ACP 子代理执行过程中的轻量进度步骤。 */
export interface AcpSubagentProgressStep {
  readonly kind: 'status' | 'thought' | 'tool' | 'assistant' | 'error'
  readonly title: string
  readonly detail?: string | undefined
}

/** 外部调用 `AcpService.runSubagentTask` 的请求参数。 */
export interface RunAcpSubagentTaskRequest {
  readonly profileId: string
  readonly cwd: string
  readonly prompt: string
  readonly signal: AbortSignal
  readonly timeoutMs?: number | undefined
  readonly onStep?: ((step: AcpSubagentProgressStep) => void) | undefined
  readonly onModelResolved?: ((modelLabel: string) => void) | undefined
}

/** 无头 ACP 子代理任务的最终结算结果。 */
export interface RunHeadlessAcpSubagentResult {
  readonly stopReason: 'completed' | 'aborted' | 'error'
  readonly outputText: string
  readonly diagnostic?: string | undefined
}
