/**
 * 跨 ACP / 原生双向多 Agent 编排共享契约、设置规范化与护栏校验：
 * 供主进程、后台 Runtime 与 renderer 共用，统一定义双向授权开关、Profile 白名单、
 * 默认兜底目标、嵌套深度/并发/超时护栏以及统一子代理状态卡事件模型。
 */

/** 桌面端多 Agent 编排私有 IPC 通道集合。 */
export const DESKTOP_ORCHESTRATION_CHANNELS = Object.freeze({
  readSettings: 'dsh-desktop:orchestration:read-settings',
  updateSettings: 'dsh-desktop:orchestration:update-settings',
  listRuns: 'dsh-desktop:orchestration:list-runs',
  cancelRun: 'dsh-desktop:orchestration:cancel-run',
  listNativeSubagents: 'dsh-desktop:orchestration:list-native-subagents',
  readNativeSubagent: 'dsh-desktop:orchestration:read-native-subagent',
  interruptNativeSubagent: 'dsh-desktop:orchestration:interrupt-native-subagent',
  event: 'dsh-desktop:orchestration:event',
})

/** 嵌套深度允许的最大硬上限（默认 1，设置页最高可调至 2）。 */
export const MAX_ALLOWED_NESTING_DEPTH = 2

/** 单会话并发子代理数的安全范围与默认值。 */
export const ORCHESTRATION_CONCURRENCY_LIMITS = Object.freeze({
  min: 1,
  max: 6,
  default: 3,
})

/** 单次跨引擎子代理调用的超时上下限（毫秒）。 */
export const ORCHESTRATION_TIMEOUT_LIMITS = Object.freeze({
  minMs: 30_000,
  maxMs: 1_800_000,
  defaultMs: 300_000,
})

/** 原生侧调用 ACP 子代理时的 Profile 白名单模式。 */
export type AcpSubagentAllowlistMode = 'all' | 'selected'

/** 跨引擎多 Agent 编排持久化设置。 */
export interface OrchestrationSettings {
  readonly allowNativeToAcp: boolean
  readonly acpProfileAllowlistMode: AcpSubagentAllowlistMode
  readonly allowedAcpProfileIds: readonly string[]
  readonly defaultAcpProfileId: string | null
  readonly allowAcpToNative: boolean
  readonly defaultNativePreset: string | null
  readonly defaultNativeProvider: string | null
  readonly defaultNativeModel: string | null
  readonly maxNestingDepth: 1 | 2
  readonly maxConcurrentPerSession: number
  readonly defaultTimeoutMs: number
}

/** 更新多 Agent 编排设置的部分补丁。 */
export type OrchestrationSettingsPatch = Partial<OrchestrationSettings>

/** 单条子代理执行过程步骤（用于展开查看实时轨迹）。 */
export interface OrchestratedSubagentStep {
  readonly id: string
  readonly kind: 'status' | 'thought' | 'tool' | 'assistant' | 'error'
  readonly title: string
  readonly detail?: string | undefined
  readonly timestamp: number
}

/** 原生会话派生的子代理实时摘要（包含实际运行模型、状态与进度统计）。 */
export interface NativeSubagentSummary {
  readonly childSessionId: string
  readonly parentSessionId: string
  readonly name?: string | undefined
  readonly label: string
  readonly mode: 'one-shot' | 'continuable' | 'external'
  readonly status: 'running' | 'completed' | 'aborted' | 'error'
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
  readonly modelLabel: string
  readonly agentPreset?: string | undefined
  readonly cwd?: string | undefined
  readonly depth: number
  readonly startedAt: number
  readonly endedAt?: number | undefined
  readonly latestActivity?: string | undefined
  readonly toolCallCount: number
  readonly turnCount: number
  readonly hasChildren: boolean
}

/** 原生子代理会话的完整实时详情快照，供子代理观察标签页直接渲染轨迹与对话流。 */
export interface NativeSubagentDetailSnapshot {
  readonly summary: NativeSubagentSummary
  readonly eventsJson: string
  readonly truncated: boolean
}

/** 双向统一的子代理运行态与结果卡片模型。 */
export interface OrchestratedSubagentRun {
  readonly runId: string
  readonly parentSessionId: string
  readonly parentEngine: 'native' | 'acp'
  readonly direction: 'native-to-acp' | 'acp-to-native'
  readonly targetEngine: 'acp' | 'native'
  readonly targetLabel: string
  readonly profileId?: string | undefined
  readonly presetId?: string | undefined
  readonly modelLabel?: string | undefined
  readonly label: string
  readonly prompt: string
  readonly status: 'running' | 'completed' | 'aborted' | 'error' | 'timeout'
  readonly depth: number
  readonly startedAt: number
  readonly endedAt?: number | undefined
  readonly resultSummary?: string | undefined
  readonly fullOutput?: string | undefined
  readonly transcript: readonly OrchestratedSubagentStep[]
  readonly diagnostic?: string | undefined
  readonly childSessionId?: string | undefined
}

/** 后台向前端实时推送的编排事件流载荷。 */
export type OrchestrationEvent =
  | { readonly type: 'run-upsert'; readonly run: OrchestratedSubagentRun }
  | { readonly type: 'run-removed'; readonly runId: string }
  | { readonly type: 'settings-changed'; readonly settings: OrchestrationSettings }

/** 默认多 Agent 编排配置：防套娃深度 1、单会话并发上限 3、默认 5 分钟超时。 */
export const DEFAULT_ORCHESTRATION_SETTINGS: OrchestrationSettings = Object.freeze({
  allowNativeToAcp: true,
  acpProfileAllowlistMode: 'all',
  allowedAcpProfileIds: Object.freeze([]),
  defaultAcpProfileId: null,
  allowAcpToNative: true,
  defaultNativePreset: null,
  defaultNativeProvider: null,
  defaultNativeModel: null,
  maxNestingDepth: 1,
  maxConcurrentPerSession: ORCHESTRATION_CONCURRENCY_LIMITS.default,
  defaultTimeoutMs: ORCHESTRATION_TIMEOUT_LIMITS.defaultMs,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeOptionalId(value: unknown, maxLength = 128): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > maxLength || trimmed.includes('\0')) return null
  return trimmed
}

function normalizeIdList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of value) {
    const id = normalizeOptionalId(item, 64)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    result.push(id)
    if (result.length >= 64) break
  }
  return result
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.round(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

/** 规范化持久化的编排配置对象，缺失或非法字段回退到安全默认值。 */
export function normalizeOrchestrationSettings(raw: unknown): OrchestrationSettings {
  const input = isRecord(raw) ? raw : {}
  const maxDepthNum = clampInteger(input.maxNestingDepth, 1, MAX_ALLOWED_NESTING_DEPTH, 1)
  return {
    allowNativeToAcp:
      typeof input.allowNativeToAcp === 'boolean'
        ? input.allowNativeToAcp
        : DEFAULT_ORCHESTRATION_SETTINGS.allowNativeToAcp,
    acpProfileAllowlistMode: input.acpProfileAllowlistMode === 'selected' ? 'selected' : 'all',
    allowedAcpProfileIds: normalizeIdList(input.allowedAcpProfileIds),
    defaultAcpProfileId: normalizeOptionalId(input.defaultAcpProfileId, 64),
    allowAcpToNative:
      typeof input.allowAcpToNative === 'boolean'
        ? input.allowAcpToNative
        : DEFAULT_ORCHESTRATION_SETTINGS.allowAcpToNative,
    defaultNativePreset: normalizeOptionalId(input.defaultNativePreset, 128),
    defaultNativeProvider: normalizeOptionalId(input.defaultNativeProvider, 128),
    defaultNativeModel: normalizeOptionalId(input.defaultNativeModel, 200),
    maxNestingDepth: maxDepthNum === 2 ? 2 : 1,
    maxConcurrentPerSession: clampInteger(
      input.maxConcurrentPerSession,
      ORCHESTRATION_CONCURRENCY_LIMITS.min,
      ORCHESTRATION_CONCURRENCY_LIMITS.max,
      ORCHESTRATION_CONCURRENCY_LIMITS.default,
    ),
    defaultTimeoutMs: clampInteger(
      input.defaultTimeoutMs,
      ORCHESTRATION_TIMEOUT_LIMITS.minMs,
      ORCHESTRATION_TIMEOUT_LIMITS.maxMs,
      ORCHESTRATION_TIMEOUT_LIMITS.defaultMs,
    ),
  }
}

/** 校验并合并客户端提交的编排设置局部补丁。 */
export function mergeOrchestrationSettings(
  current: OrchestrationSettings,
  patch: unknown,
): OrchestrationSettings {
  if (!isRecord(patch)) throw new Error('多 Agent 编排配置更新参数无效')
  return normalizeOrchestrationSettings({ ...current, ...patch })
}

/** 判断指定 ACP Profile 是否在当前原生侧白名单授权范围内。 */
export function isAcpProfileAllowedForSubagent(
  settings: OrchestrationSettings,
  profileId: string,
): boolean {
  if (!settings.allowNativeToAcp) return false
  if (settings.acpProfileAllowlistMode === 'all') return true
  return settings.allowedAcpProfileIds.includes(profileId)
}

/** 判断当前调用深度是否允许继续派生下一层子代理（防套娃深度护栏）。 */
export function canDelegateAtNextDepth(parentDepth: number, maxNestingDepth: 1 | 2): boolean {
  const safeParentDepth =
    Number.isFinite(parentDepth) && parentDepth > 0 ? Math.floor(parentDepth) : 0
  return safeParentDepth + 1 <= maxNestingDepth
}

/** 从子代理原始输出提取简短摘要用于卡片折叠态展示。 */
export function summarizeSubagentOutput(text: string, maxChars = 220): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars - 1)}…`
}
