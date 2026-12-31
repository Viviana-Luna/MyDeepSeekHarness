/**
 * 前端 ACP 工作区共享类型与静态展示元数据：镜像 `@mydsh/acp/types`，供 Provider 与各组件复用。
 * 运行在 renderer；纯类型与无状态展示常量，不持有副作用。
 */
import type { AcpQueuedPromptItem, AcpTerminalSummary } from './acp-terminal-types.ts'

export { normalizeAcpComparablePath } from './acp-terminal-types.ts'
export type {
  AcpQueueAction,
  AcpQueuedPromptItem,
  AcpTerminalOutputChunk,
  AcpTerminalOutputRead,
  AcpTerminalStatus,
  AcpTerminalSummary,
} from './acp-terminal-types.ts'

/** 允许经 ACP MCP Bridge 向外部引擎按需开放的 MyDSH 工具域。 */
export type AcpToolDomain =
  'database' | 'ssh' | 'browser' | 'computer' | 'sessions' | 'subagents' | 'github' | 'media'

/** 外围工具域的界面文案与默认风险提示。 */
export interface AcpToolDomainMeta {
  readonly id: AcpToolDomain
  readonly label: string
  readonly description: string
}

/** 全部可向 ACP 会话按需开放的 MyDSH 外围能力域。 */
export const ACP_TOOL_DOMAINS: readonly AcpToolDomainMeta[] = [
  {
    id: 'database',
    label: '数据库',
    description: '复用 MyDSH 数据库连接、表级规则与 SQL 变更确认卡',
  },
  {
    id: 'ssh',
    label: 'SSH',
    description: '复用已信任指纹且开放给模型的 SSH 连接与提权确认卡',
  },
  {
    id: 'browser',
    label: '内置浏览器',
    description: '按需开放受管浏览器导航、快照与截图能力',
  },
  {
    id: 'computer',
    label: 'Computer Use',
    description: '按需开放系统级桌面截屏与受控键鼠操控（需人工确认）',
  },
  {
    id: 'sessions',
    label: '跨会话只读引用',
    description: '允许按 Session ID 只读查阅其他 MyDSH 原生或 ACP 会话摘要与近期对话',
  },
  {
    id: 'subagents',
    label: '允许调用原生子代理',
    description: '开放只读模型/预设查询以及派生、发消息与中止原生子代理的受控编排能力',
  },
  {
    id: 'github',
    label: 'GitHub / PR 协作',
    description:
      '开放受控的 GitHub PR、CI Checks 与 Issue 读写工具（写操作受审批保护，不暴露 Token）',
  },
  {
    id: 'media',
    label: '多模态生图 / 修图',
    description:
      '按需开放 MyDSH 已配置的生图与参考图修图能力（适合本身不带生图工具的外部 ACP 代理）',
  },
]

/** 已保存的 ACP 引擎配置公开描述。 */
export interface AcpEngineProfile {
  readonly id: string
  readonly revision: number
  readonly name: string
  readonly builtin: 'antigravity' | null
  readonly command: string
  readonly args: readonly string[]
  readonly sandbox: boolean
  readonly defaultDomains: readonly AcpToolDomain[]
  readonly disabled: boolean
}

/** 保存 ACP 引擎配置的请求参数。 */
export interface SaveAcpProfileRequest {
  readonly id: string | null
  readonly revision: number | null
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly sandbox: boolean
  readonly defaultDomains: readonly AcpToolDomain[]
  readonly disabled: boolean
}

/** 外部 ACP 服务端声明的认证方式摘要。 */
export interface AcpAuthMethod {
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly type?: 'agent' | 'terminal'
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

/** ACP 服务端通过 `available_commands_update` 下发的单条斜杠命令定义。 */
export interface AcpAvailableCommand {
  readonly name: string
  readonly description: string
  readonly inputHint?: string | null
}

/** 对单个 ACP 引擎执行探测后的结果摘要。 */
export interface AcpProbeResult {
  readonly profileId: string
  readonly available: boolean
  readonly executablePath: string | null
  readonly agentName: string | null
  readonly agentVersion: string | null
  readonly protocolVersion: number | null
  readonly supportsLoad: boolean
  readonly supportsList: boolean
  readonly supportsLogout?: boolean
  readonly mcpCapabilities?: { readonly http: boolean; readonly sse: boolean }
  readonly authMethods: readonly AcpAuthMethod[]
  readonly availableModels?: readonly AcpOptionItem[]
  readonly defaultModelId?: string | null
  readonly availableThoughtLevels?: readonly AcpOptionItem[]
  readonly defaultThoughtLevelId?: string | null
  readonly availableModes?: readonly AcpOptionItem[]
  readonly defaultModeId?: string | null
  readonly availableCommands?: readonly AcpAvailableCommand[]
  readonly missingExecutable?: boolean
  readonly authRequired?: boolean
  readonly error: string | null
  readonly checkedAt: number
}

/** 触发 ACP 引擎协议级登录（`authenticate`）后的结果摘要。 */
export interface AcpAuthResult {
  readonly profileId: string
  readonly methodId: string
  readonly authenticated: boolean
  readonly probe: AcpProbeResult
}

/** 触发 ACP 引擎协议级退出登录（`logout`）后的结果摘要。 */
export interface AcpLogoutResult {
  readonly profileId: string
  readonly loggedOut: boolean
  readonly probe: AcpProbeResult
}

/** 自动安装内置 ACP CLI（当前支持 Antigravity `agy`）的结果摘要。 */
export interface AcpInstallBuiltinResult {
  readonly profileId: string
  readonly installed: boolean
  readonly executablePath: string
  readonly probe: AcpProbeResult
}

/** 判断一条引擎配置与探测结果是否满足内置 Antigravity CLI 自动安装条件。 */
export function canAutoInstallAcpProfile(
  profile: Pick<AcpEngineProfile, 'builtin' | 'command'> | undefined,
  probe: Pick<AcpProbeResult, 'available' | 'missingExecutable'> | undefined,
): boolean {
  if (!profile || profile.builtin !== 'antigravity') return false
  const cmd = profile.command.trim().toLowerCase()
  if (cmd !== 'agy' && cmd !== 'agy.exe') return false
  return probe?.available === false && probe.missingExecutable === true
}

/** 单个 ACP 引擎缓存的模型、推理强度、权限模式与斜杠命令目录（供新会话草稿阶段直接使用）。 */
export interface AcpProfileCatalog {
  readonly profileId: string
  readonly availableModels: readonly AcpOptionItem[]
  readonly defaultModelId: string | null
  readonly availableThoughtLevels?: readonly AcpOptionItem[]
  readonly defaultThoughtLevelId?: string | null
  readonly availableModes: readonly AcpOptionItem[]
  readonly defaultModeId: string | null
  readonly availableCommands?: readonly AcpAvailableCommand[]
  readonly updatedAt: number
}

/** ACP 模型附带的剩余额度摘要（仅在外部 ACP 引擎主动上报时展示）。 */
export interface AcpModelQuota {
  readonly remainingPercent: number | null
  readonly resetAt: string | null
  readonly label: string | null
}

/** 单个 ACP 账号额度窗口条目（例如 5 小时窗口或每周额度）。 */
export interface AcpAccountQuotaBucket {
  readonly id: string
  readonly name: string
  readonly window: string | null
  readonly remainingPercent: number | null
  readonly resetAt: string | null
  readonly disabled: boolean
  readonly description: string | null
}

/** 按模型族聚合的 ACP 账号额度分组（例如 Gemini 模型、Claude 与 GPT 模型）。 */
export interface AcpAccountQuotaGroup {
  readonly name: string
  readonly description: string | null
  readonly buckets: readonly AcpAccountQuotaBucket[]
}

/** 单个 ACP 引擎的账号额度快照。 */
export interface AcpAccountQuotaSnapshot {
  readonly profileId: string
  readonly supported: boolean
  readonly groups: readonly AcpAccountQuotaGroup[]
  readonly description: string | null
  readonly error: string | null
  readonly fetchedAt: number
}

/** ACP 会话实时上下文占用与累计 Token/费用读数。 */
export interface AcpSessionUsage {
  readonly contextUsed: number | null
  readonly contextSize: number | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedReadTokens: number | null
  readonly totalTokens: number | null
  readonly costAmount: number | null
  readonly costCurrency: string | null
}

/** 模型、推理强度或模式候选项。 */
export interface AcpOptionItem {
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly efforts?: readonly AcpOptionItem[]
  readonly quota?: AcpModelQuota | null
}

/** 活动 ACP 会话状态枚举。 */
export type AcpSessionStatus = 'starting' | 'idle' | 'running' | 'closed' | 'error'

/** 活动 ACP 会话摘要。 */
export interface AcpSessionSummary {
  readonly id: string
  readonly remoteSessionId: string | null
  readonly profileId: string
  readonly profileName: string
  readonly projectId: string
  readonly workspaceId: string | null
  readonly cwd: string
  readonly title: string
  readonly status: AcpSessionStatus
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly currentModelId: string | null
  readonly availableModels: readonly AcpOptionItem[]
  readonly currentThoughtLevelId?: string | null
  readonly availableThoughtLevels?: readonly AcpOptionItem[]
  readonly currentModeId: string | null
  readonly availableModes: readonly AcpOptionItem[]
  readonly availableCommands?: readonly AcpAvailableCommand[]
  readonly turbo?: boolean
  readonly usage?: AcpSessionUsage | null
  readonly error: string | null
  readonly updatedAt: number
}

/** ACP 历史会话目录行。 */
export interface AcpHistorySessionItem {
  readonly remoteSessionId: string
  readonly profileId: string
  readonly projectId: string
  readonly workspaceId: string | null
  readonly cwd: string
  readonly modelId?: string | null
  readonly thoughtLevelId?: string | null
  readonly title: string
  readonly source: 'remote' | 'local'
  readonly updatedAt: number
}

/** 工具调用携带的内联代码差异块。 */
export interface AcpToolDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
  readonly patch?: string | null
  readonly additions?: number
  readonly deletions?: number
  readonly truncated?: boolean
}

/** ACP 执行计划条目。 */
export interface AcpPlanEntry {
  readonly content: string
  readonly status: string
  readonly priority: string | null
}

/** 允许附带给 ACP 会话的图片媒体类型。 */
export type AcpImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** 发送给 ACP 引擎或在对话时间轴展示的单张图片附件（纯内存载荷，不含本机路径）。 */
export interface AcpImageAttachment {
  readonly name: string
  readonly mediaType: AcpImageMediaType
  readonly base64: string
  readonly bytes: number
}

/** 上传单个普通文件给后台 ACP 内容寻址存储的请求参数。 */
export interface AcpUploadFileRequest {
  readonly name: string
  readonly data: string
  readonly mimeType?: string | null
}

/** 已持久化在后台 ACP 私有目录中的无路径文件附件回执。 */
export interface AcpFileAttachment {
  readonly attachmentId: string
  readonly name: string
  readonly mimeType: string
  readonly bytes: number
}

/** 附加到 ACP 输入区的本机文件夹及其有界目录树摘要。 */
export interface AcpFolderAttachment {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly fileUri: string
  readonly entryCount: number
  readonly truncated: boolean
  readonly treeSummary: string
}

/** 展示在 ACP 用户气泡中的文件夹轻量摘要。 */
export interface AcpUserFolderSummary {
  readonly name: string
  readonly entryCount: number
  readonly truncated: boolean
}

/** ACP 助手或工具产出的轻量图片/媒体引用（不含原始 Base64）。 */
export interface AcpMediaRef {
  readonly attachmentId?: string | undefined
  readonly name: string
  readonly mimeType: string
  readonly bytes?: number | undefined
  readonly sourcePath?: string | undefined
}

/** 输入区待发送普通文件附件的本地上传状态项。 */
export interface AcpPendingFileAttachment {
  readonly id: string
  readonly name: string
  readonly bytes: number
  readonly status: 'uploading' | 'ready' | 'error'
  readonly attachment?: AcpFileAttachment | undefined
  readonly error?: string | undefined
}

/** 发送 ACP 提示词时的可选插队开关、文件与文件夹附件参数。 */
export interface AcpSendPromptOptions {
  readonly steer?: boolean
  readonly files?: readonly AcpFileAttachment[]
  readonly folders?: readonly AcpFolderAttachment[]
}

/** ACP 对话时间轴单条项目。 */
export type AcpTimelineItem =
  | {
      readonly kind: 'user'
      readonly id: string
      readonly text: string
      readonly images?: readonly AcpImageAttachment[]
      readonly files?: readonly AcpFileAttachment[]
      readonly folders?: readonly AcpUserFolderSummary[]
      readonly createdAt: number
    }
  | {
      readonly kind: 'thought'
      readonly id: string
      readonly text: string
      readonly streaming?: boolean
      readonly createdAt: number
    }
  | {
      readonly kind: 'assistant'
      readonly id: string
      readonly text: string
      readonly streaming: boolean
      readonly images?: readonly AcpMediaRef[]
      readonly assets?: readonly string[]
      readonly createdAt: number
    }
  | {
      readonly kind: 'tool'
      readonly id: string
      readonly toolCallId: string
      readonly toolName?: string | null
      readonly title: string
      readonly toolKind: string | null
      readonly status: string
      readonly inputPreview: string | null
      readonly outputText: string | null
      readonly diffs: readonly AcpToolDiff[]
      readonly images?: readonly AcpMediaRef[]
      readonly paths?: readonly string[]
      readonly terminalId?: string
      readonly durationMs?: number
      readonly startedAt?: number
      readonly updatedAt: number
    }
  | {
      readonly kind: 'plan'
      readonly id: string
      readonly title?: string | null
      readonly summary?: string | null
      readonly markdown?: string | null
      readonly filePath?: string | null
      readonly entries: readonly AcpPlanEntry[]
      readonly updatedAt: number
    }
  | {
      readonly kind: 'notice'
      readonly id: string
      readonly tone: 'info' | 'error'
      readonly text: string
      readonly authRequired?: boolean
      readonly createdAt: number
    }

/** ACP 引擎审批选项。 */
export interface AcpPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: string
}

/** 待用户确认的 ACP 引擎权限审批请求。 */
export interface AcpPermissionRequest {
  readonly requestId: string
  readonly toolCallId: string | null
  readonly title: string
  readonly toolKind: string | null
  readonly inputPreview: string | null
  readonly options: readonly AcpPermissionOption[]
  readonly createdAt: number
}

/** MyDSH 外围工具确认卡或 ACP 引擎提问卡选项。 */
export interface AcpInteractionOption {
  readonly label: string
  readonly description: string | null
  readonly value?: string | null
}

/** MyDSH 外围工具确认卡或 ACP 引擎提问卡问题条目。 */
export interface AcpInteractionQuestion {
  readonly id: string
  readonly header: string
  readonly question: string
  readonly detail: string | null
  readonly multiSelect: boolean
  readonly options: readonly AcpInteractionOption[]
  readonly allowCustomText?: boolean
  readonly customPlaceholder?: string | null
  readonly inputKind?: 'text' | 'number' | 'integer'
  readonly required?: boolean
}

/** MyDSH 外围工具或外部 ACP 引擎转发至 ACP 浮岛的确认/选择卡片请求。 */
export interface AcpUserInteractionRequest {
  readonly interactionId: string
  readonly source?: 'mydsh-tool' | 'acp-elicitation'
  readonly message?: string | null
  readonly questions: readonly AcpInteractionQuestion[]
  readonly createdAt: number
}

/** 用户对单条确认卡问题的回答。 */
export interface AcpInteractionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly customText: string | null
}

/** ACP 工作区总览状态快照。 */
export interface AcpStatusSnapshot {
  readonly enabled: boolean
  readonly profiles: readonly AcpEngineProfile[]
  readonly probes: readonly AcpProbeResult[]
  readonly catalogs?: readonly AcpProfileCatalog[]
  readonly quotas?: readonly AcpAccountQuotaSnapshot[]
  readonly history?: readonly AcpHistorySessionItem[]
  readonly sessions: readonly AcpSessionSummary[]
}

/** 单条 ACP 排队消息的完整文本、图片、文件与文件夹附件载荷，供前端按需撤回编辑回填输入框。 */
export interface AcpQueuedPromptPayload {
  readonly id: string
  readonly text: string
  readonly images: readonly AcpImageAttachment[]
  readonly files?: readonly AcpFileAttachment[]
  readonly folders?: readonly AcpFolderAttachment[]
}

/** 单会话完整视图快照。 */
export interface AcpSessionDetailSnapshot {
  readonly session: AcpSessionSummary
  readonly timeline: readonly AcpTimelineItem[]
  readonly pendingPermissions: readonly AcpPermissionRequest[]
  readonly pendingInteractions: readonly AcpUserInteractionRequest[]
  readonly queuedPrompts?: readonly AcpQueuedPromptItem[]
  readonly terminals?: readonly AcpTerminalSummary[]
}

/** 单会话流式推送事件。 */
export type AcpSessionEvent =
  | { readonly type: 'snapshot'; readonly snapshot: AcpSessionDetailSnapshot }
  | { readonly type: 'session'; readonly session: AcpSessionSummary }
  | { readonly type: 'item-upsert'; readonly item: AcpTimelineItem }
  | {
      readonly type: 'item-delta'
      readonly id: string
      readonly kind: 'user' | 'thought' | 'assistant'
      readonly delta: string
    }
  | { readonly type: 'permission-added'; readonly permission: AcpPermissionRequest }
  | { readonly type: 'permission-resolved'; readonly requestId: string }
  | { readonly type: 'interaction-added'; readonly interaction: AcpUserInteractionRequest }
  | { readonly type: 'interaction-resolved'; readonly interactionId: string }
  | { readonly type: 'queue-updated'; readonly queue: readonly AcpQueuedPromptItem[] }
  | { readonly type: 'terminal-state'; readonly terminal: AcpTerminalSummary }
  | { readonly type: 'terminal-output'; readonly terminalId: string; readonly total: number }

/** 前端为单个活动 ACP 会话持有的聚合视图状态。 */
export interface AcpLiveSessionState {
  readonly summary: AcpSessionSummary
  readonly timeline: readonly AcpTimelineItem[]
  readonly pendingPermissions: readonly AcpPermissionRequest[]
  readonly pendingInteractions: readonly AcpUserInteractionRequest[]
  readonly queuedPrompts: readonly AcpQueuedPromptItem[]
  readonly terminals?: Readonly<Record<string, AcpTerminalSummary>>
  readonly terminalOutputRevisions?: Readonly<Record<string, number>>
  readonly unread: boolean
}

/** 判断 ACP 错误消息是否指示尚未登录或登录态过期。 */
export function isAcpAuthErrorMessage(message: string): boolean {
  return /(?:^|\b)-32000\b|authentication\s+required|unauthenticated|not\s+authenticated|尚未登录|尚未完成认证|未完成登录认证|登录态已过期|登录态已失效|重新登录/iu.test(
    message,
  )
}

/** 清理 Electron IPC 包装前缀，保留可读的中文失败文案。 */
export function formatAcpError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback
  const cleaned = error.message
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u, '')
    .trim()
  if (!cleaned) return fallback
  if (isAcpAuthErrorMessage(cleaned)) {
    if (/尚未登录|登录态已过期|登录态已失效|请点击「/u.test(cleaned)) return cleaned
    return 'ACP 代理尚未登录或登录态已过期，请点击「重新登录」完成授权'
  }
  return cleaned
}

/** 根据工具域标识返回中文展示名。 */
export function domainLabel(domain: AcpToolDomain): string {
  return ACP_TOOL_DOMAINS.find(item => item.id === domain)?.label ?? domain
}

interface LocalizedModeCopy {
  readonly label: string
  readonly description: string
}

const MODE_COPY_MAP = new Map<string, LocalizedModeCopy>([
  ['default', { label: '默认询问', description: '编辑文件和执行命令前均先询问确认。' }],
  ['ask', { label: '默认询问', description: '编辑文件和执行命令前均先询问确认。' }],
  [
    'accept_edits',
    { label: '自动接受编辑', description: '自动批准工作区内的文件修改，执行命令前仍先询问。' },
  ],
  [
    'auto_edit',
    { label: '自动接受编辑', description: '自动批准工作区内的文件修改，执行命令前仍先询问。' },
  ],
  [
    'auto',
    { label: '智能自动', description: '自动批准文件编辑与安全命令，不可逆的高风险操作前询问。' },
  ],
  ['plan', { label: '计划模式', description: '执行任务前先仔细规划方案，不直接改动代码。' }],
  ['read_only', { label: '仅可查看', description: '仅读取与分析代码，不修改工作区文件。' }],
  ['code', { label: '编码模式', description: '直接编写与修改工作区代码。' }],
  ['architect', { label: '架构规划', description: '聚焦架构设计与技术方案规划。' }],
  [
    'full_access',
    { label: '完全权限', description: '不经额外询问直接执行编辑与命令，请谨慎使用。' },
  ],
  [
    'bypass_permissions',
    { label: '完全权限', description: '不经额外询问直接执行编辑与命令，请谨慎使用。' },
  ],
  [
    'turbo',
    {
      label: 'Turbo 模式',
      description: '自动批准 ACP 引擎的编辑与命令权限（保留 MyDSH 高危工具确认）。',
    },
  ],
])

function normalizeModeKey(raw: string): string {
  return raw
    .trim()
    .replace(/([a-z])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .replace(/[\s-]+/gu, '_')
}

/** 将外部 ACP 引擎上报的权限/工作模式名称与英文说明映射为简体中文文案。 */
export function localizeAcpMode(mode: AcpOptionItem): {
  readonly label: string
  readonly description: string | null
} {
  const byId = MODE_COPY_MAP.get(normalizeModeKey(mode.id))
  const matched = byId ?? MODE_COPY_MAP.get(normalizeModeKey(mode.name))
  return matched ?? { label: mode.name, description: mode.description }
}

const PERMISSION_OPTION_LABELS = new Map<string, string>([
  ['allow_once', '允许本次'],
  ['allow_always', '始终允许'],
  ['reject_once', '拒绝本次'],
  ['reject_always', '始终拒绝'],
])

/** 将外部 ACP 引擎权限审批卡上的常见英文按钮文案转换为简体中文。 */
export function localizePermissionOptionName(option: AcpPermissionOption): string {
  const normalizedName = normalizeModeKey(option.name)
  const byName = PERMISSION_OPTION_LABELS.get(normalizedName)
  if (byName) return byName
  const hasCjk = /[\u4e00-\u9fff]/u.test(option.name)
  if (!hasCjk) {
    const byKind = PERMISSION_OPTION_LABELS.get(normalizeModeKey(option.kind))
    if (byKind) return byKind
  }
  return option.name
}

const THOUGHT_LEVEL_LABELS = new Map<string, string>([
  ['none', '关闭'],
  ['off', '关闭'],
  ['minimal', '关闭'],
  ['low', '低'],
  ['medium', '中'],
  ['med', '中'],
  ['high', '高'],
  ['xhigh', '极高'],
  ['extra', '极高'],
  ['extra_high', '极高'],
  ['max', '极高'],
])

/** 将外部 ACP 引擎上报的模型推理强度档位本地化为简体中文短标签。 */
export function localizeAcpThoughtLevel(option: AcpOptionItem): string {
  const byId = THOUGHT_LEVEL_LABELS.get(normalizeModeKey(option.id))
  return byId ?? THOUGHT_LEVEL_LABELS.get(normalizeModeKey(option.name)) ?? option.name
}

/** 读取单个模型可用的推理强度档位；若模型已显式标明档位列表（含空数组）则优先采用，否则回退至会话全局档位。 */
export function resolveAcpModelEfforts(
  model: AcpOptionItem | undefined,
  fallbackLevels: readonly AcpOptionItem[],
): readonly AcpOptionItem[] {
  if (!model) return []
  return model.efforts !== undefined ? model.efforts : fallbackLevels
}

/** 判断给定 ACP 引擎是否支持通过内置 CLI 查询账号级剩余额度。 */
export function isAcpAccountQuotaSupported(
  profile: Pick<AcpEngineProfile, 'builtin' | 'command'> | undefined,
): boolean {
  if (!profile) return false
  if (profile.builtin === 'antigravity') return true
  const base = profile.command.trim().split(/[\\/]/u).at(-1)?.toLowerCase() ?? ''
  return base === 'agy' || base === 'agy.exe' || base === 'agy.cmd' || base === 'agy.bat'
}

/** 格式化模型行右侧的剩余额度短标签；无可用额度数据时返回 `null`。 */
export function formatAcpQuotaBadge(quota: AcpModelQuota | null | undefined): string | null {
  if (!quota) return null
  if (quota.remainingPercent !== null) return `${String(quota.remainingPercent)}%`
  return quota.label
}

/** 格式化模型剩余额度的悬浮详情（含可选重置时间）。 */
export function formatAcpQuotaTooltip(quota: AcpModelQuota | null | undefined): string | null {
  if (!quota) return null
  const parts: string[] = []
  if (quota.remainingPercent !== null) parts.push(`剩余额度 ${String(quota.remainingPercent)}%`)
  else if (quota.label) parts.push(`额度：${quota.label}`)
  if (quota.resetAt) parts.push(`重置：${quota.resetAt}`)
  return parts.length > 0 ? parts.join(' · ') : null
}
