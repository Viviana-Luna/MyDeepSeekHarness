/**
 * 子代理工具调用识别、元数据提取与统一摘要投影：运行在 renderer。
 * 统一识别原生 `subagent` / `acp_subagent` 与外部 ACP 引擎的 `invoke_subagent` / `Task` / `Agent` /
 * `spawn_agent` 等子代理派生调用，解析角色、类型、模型（支持 `inherit` 继承主会话模型回填）、
 * 工作区模式与 `conversationId`，并聚合同一子代理的后续关联 `send_message` 交互记录。
 */
import type {
  NativeSubagentSummary,
  OrchestratedSubagentRun,
} from '../../../../shared/multi-agent.ts'
import { isRecord } from '../../../../shared/validation.ts'
import type { AcpSessionSummary, AcpTimelineItem } from '../acp/acp-types.ts'

/** 子代理统一来源类别。 */
export type SubagentSourceKind = 'native-child' | 'orchestrated' | 'acp-tool'

/** 子代理展示状态枚举。 */
export type SubagentDisplayStatus = 'running' | 'completed' | 'aborted' | 'error' | 'timeout'

/** 从单条工具调用参数与输出中解析出的子代理结构化元数据。 */
export interface ParsedSubagentToolMeta {
  readonly role: string
  readonly agentType?: string | undefined
  readonly modelLabel: string
  readonly rawModel?: string | undefined
  readonly prompt?: string | undefined
  readonly workspaceMode?: string | undefined
  readonly conversationId?: string | undefined
  readonly childName?: string | undefined
}

/** 供底部胶囊、卡片与观察标签页共用的统一子代理摘要。 */
export interface UnifiedSubagentSummary {
  readonly id: string
  readonly source: SubagentSourceKind
  readonly mode?: 'one-shot' | 'continuable' | 'external' | undefined
  readonly title: string
  readonly agentType?: string | undefined
  readonly modelLabel: string
  readonly engineLabel: string
  readonly status: SubagentDisplayStatus
  readonly startedAt: number
  readonly endedAt?: number | undefined
  readonly latestActivity?: string | undefined
  readonly prompt?: string | undefined
  readonly outputText?: string | null | undefined
  readonly workspaceMode?: string | undefined
  readonly conversationId?: string | undefined
  readonly childSessionId?: string | undefined
  readonly parentSessionId?: string | undefined
  readonly runId?: string | undefined
  readonly acpSessionId?: string | undefined
  readonly toolCallId?: string | undefined
  readonly projectId?: string | undefined
  readonly projectCwd?: string | undefined
  readonly presetId?: string | undefined
  readonly depth?: number | undefined
  readonly toolCallCount?: number | undefined
}

/** 外部 ACP 子代理在同会话中串联出的关联交互事件（派生与消息往来）。 */
export interface AcpSubagentInteractionEntry {
  readonly id: string
  readonly kind: 'spawn' | 'message' | 'manage'
  readonly title: string
  readonly status: SubagentDisplayStatus
  readonly text: string | null
  readonly outputText: string | null
  readonly timestamp: number
}

const SUBAGENT_TOOL_NAMES = new Set([
  'subagent',
  'invoke_subagent',
  'spawn_subagent',
  'spawn_agent',
  'acp_subagent',
  'native_subagent_spawn',
  'agent',
  'task',
  'delegate_task',
])

const MAX_RECENT_SETTLED_SUBAGENTS = 24

function tryParseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function readString(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function extractConversationId(
  args: Record<string, unknown> | null,
  outputText: string | null | undefined,
): string | undefined {
  const fromArgs = readString(args, ['conversationId', 'conversation_id', 'agentId', 'agent_id'])
  if (fromArgs) return fromArgs
  if (!outputText) return undefined
  const parsedOutput = tryParseJsonObject(outputText)
  const fromOutputObj = readString(parsedOutput, [
    'conversationId',
    'conversation_id',
    'agentId',
    'agent_id',
    'runId',
  ])
  if (fromOutputObj) return fromOutputObj
  const match = /"conversationId"\s*:\s*"([^"]+)"|conversationId[:=\s]+([a-zA-Z0-9_-]{6,})/u.exec(
    outputText,
  )
  return match?.[1] ?? match?.[2]
}

function extractChildName(
  args: Record<string, unknown> | null,
  outputText: string | null | undefined,
): string | undefined {
  const fromArgs = readString(args, ['name', 'Name', 'label', 'Label'])
  if (fromArgs) return fromArgs
  if (!outputText) return undefined
  const match = /started\s+subagent\s+([a-z0-9][a-z0-9_-]*)/iu.exec(outputText)
  return match?.[1]
}

/** 判断工具名称或标题是否属于子代理派生调用（用于工具卡片分类与底部胶囊聚合）。 */
export function isSubagentSpawnTool(
  toolName: string | null | undefined,
  title?: string | null | undefined,
): boolean {
  const normalizedName = (toolName ?? '').trim().toLowerCase()
  if (normalizedName !== '') {
    if (SUBAGENT_TOOL_NAMES.has(normalizedName)) return true
    if (
      normalizedName.endsWith('_subagent') ||
      normalizedName.endsWith(':subagent') ||
      normalizedName.includes('invoke_subagent') ||
      normalizedName.includes('spawn_agent') ||
      normalizedName.includes('native_subagent_spawn')
    ) {
      return true
    }
  }
  const normalizedTitle = (title ?? '').trim().toLowerCase()
  return (
    normalizedTitle === 'invoke_subagent' ||
    normalizedTitle.startsWith('invoke_subagent ') ||
    normalizedTitle.startsWith('spawn subagent') ||
    normalizedTitle.startsWith('subagent:')
  )
}

/** 解析子代理实际模型展示名；遇到 `inherit` 或缺省时自动回填继承的主会话模型名称。 */
export function resolveSubagentModelLabel(
  rawModel: string | undefined,
  parentModelLabel?: string | null | undefined,
  provider?: string | undefined,
): string {
  const cleanRaw = rawModel?.trim()
  if (cleanRaw && cleanRaw.toLowerCase() !== 'inherit' && cleanRaw.toLowerCase() !== 'default') {
    return provider && !cleanRaw.includes('/') ? `${provider}/${cleanRaw}` : cleanRaw
  }
  const cleanParent = parentModelLabel?.trim()
  if (cleanParent) return `继承主会话 · ${cleanParent}`
  if (cleanRaw?.toLowerCase() === 'inherit') return '继承主会话模型'
  return '默认模型'
}

/** 从工具调用的原始参数与返回文本中提取结构化子代理元数据。 */
export function parseSubagentToolCall(input: {
  readonly toolName?: string | null | undefined
  readonly title?: string | null | undefined
  readonly rawInput?: string | null | undefined
  readonly outputText?: string | null | undefined
  readonly parentModelLabel?: string | null | undefined
}): ParsedSubagentToolMeta {
  const args = tryParseJsonObject(input.rawInput)
  const role =
    readString(args, [
      'Role',
      'role',
      'description',
      'Description',
      'label',
      'Label',
      'name',
      'Name',
    ]) ??
    readString(args, ['TypeName', 'subagent_type', 'agentType']) ??
    (input.title?.trim() || input.toolName?.trim() || '子代理任务')
  const agentType = readString(args, [
    'TypeName',
    'typeName',
    'subagent_type',
    'agent_preset',
    'agentPreset',
    'profileId',
  ])
  const rawProvider = readString(args, ['provider', 'Provider'])
  const rawModel = readString(args, ['Model', 'model', 'modelId'])
  const effort = readString(args, ['reasoning_effort', 'reasoningEffort', 'thoughtLevel'])
  const baseModelLabel = resolveSubagentModelLabel(rawModel, input.parentModelLabel, rawProvider)
  const modelLabel = effort ? `${baseModelLabel} · ${effort}` : baseModelLabel
  const prompt = readString(args, ['Prompt', 'prompt', 'task', 'instruction'])
  const workspaceMode = readString(args, ['Workspace', 'workspace'])
  const conversationId = extractConversationId(args, input.outputText)
  const childName = extractChildName(args, input.outputText)
  return {
    role,
    ...(agentType ? { agentType } : {}),
    modelLabel,
    ...(rawModel ? { rawModel } : {}),
    ...(prompt ? { prompt } : {}),
    ...(workspaceMode ? { workspaceMode } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(childName ? { childName } : {}),
  }
}

/** 将 ACP 工具条目原始状态归一化为统一子代理状态枚举。 */
export function normalizeAcpSubagentStatus(rawStatus: string): SubagentDisplayStatus {
  const status = rawStatus.trim().toLowerCase()
  if (status === 'pending' || status === 'in_progress' || status === 'running') return 'running'
  if (status === 'cancelled' || status === 'canceled' || status === 'rejected') return 'aborted'
  if (status === 'failed' || status === 'error') return 'error'
  return 'completed'
}

/** 解析 ACP 会话当前正在使用的模型展示名（供继承子代理回填）。 */
export function resolveAcpSessionModelName(summary: AcpSessionSummary | undefined): string | null {
  if (!summary?.currentModelId) return null
  const matched = summary.availableModels.find(item => item.id === summary.currentModelId)
  const name = matched?.name || summary.currentModelId
  return summary.currentThoughtLevelId ? `${name} · ${summary.currentThoughtLevelId}` : name
}

/** 将原生子代理摘要转换为统一子代理视图摘要。 */
export function nativeSummaryToUnified(
  item: NativeSubagentSummary,
  projectId?: string,
): UnifiedSubagentSummary {
  return {
    id: `native:${item.childSessionId}`,
    source: 'native-child',
    mode: item.mode,
    title: item.name && item.name !== item.label ? `${item.label} (${item.name})` : item.label,
    ...(item.agentPreset ? { agentType: item.agentPreset, presetId: item.agentPreset } : {}),
    modelLabel: item.modelLabel,
    engineLabel: '原生子代理',
    status: item.status,
    startedAt: item.startedAt,
    ...(item.endedAt === undefined ? {} : { endedAt: item.endedAt }),
    ...(item.latestActivity ? { latestActivity: item.latestActivity } : {}),
    childSessionId: item.childSessionId,
    parentSessionId: item.parentSessionId,
    ...(projectId ? { projectId } : {}),
    ...(item.cwd ? { projectCwd: item.cwd } : {}),
    depth: item.depth,
    toolCallCount: item.toolCallCount,
  }
}

/** 将跨引擎编排子代理运行记录转换为统一子代理视图摘要。 */
export function orchestratedRunToUnified(
  run: OrchestratedSubagentRun,
  projectId?: string,
): UnifiedSubagentSummary {
  const latestStep = run.transcript.at(-1)
  return {
    id: `orch:${run.runId}`,
    source: 'orchestrated',
    title: run.label,
    ...(run.presetId ? { agentType: run.presetId, presetId: run.presetId } : {}),
    modelLabel: run.modelLabel ?? run.targetLabel,
    engineLabel: run.direction === 'native-to-acp' ? `ACP · ${run.targetLabel}` : '原生编排子代理',
    status: run.status,
    startedAt: run.startedAt,
    ...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
    latestActivity: run.resultSummary ?? run.diagnostic ?? latestStep?.title,
    prompt: run.prompt,
    outputText: run.fullOutput ?? null,
    ...(run.childSessionId ? { childSessionId: run.childSessionId } : {}),
    parentSessionId: run.parentSessionId,
    runId: run.runId,
    ...(projectId ? { projectId } : {}),
    depth: run.depth,
  }
}

/** 从 ACP 会话时间轴提取所有外部引擎内部子代理（如 `invoke_subagent` / `Task` / `Agent`）。 */
export function extractAcpSubagentTasks(
  timeline: readonly AcpTimelineItem[] | undefined,
  summary: AcpSessionSummary | undefined,
): readonly UnifiedSubagentSummary[] {
  if (!timeline || timeline.length === 0) return []
  const parentModelLabel = resolveAcpSessionModelName(summary)
  const engineName = summary?.profileName || 'ACP'
  const tasks: UnifiedSubagentSummary[] = []

  for (const item of timeline) {
    if (item.kind !== 'tool') continue
    if (!isSubagentSpawnTool(item.toolName, item.title)) continue
    const meta = parseSubagentToolCall({
      toolName: item.toolName,
      title: item.title,
      rawInput: item.inputPreview,
      outputText: item.outputText,
      parentModelLabel,
    })
    const status = normalizeAcpSubagentStatus(item.status)
    const startedAt = item.startedAt ?? item.updatedAt
    let endedAt: number | undefined
    if (status !== 'running') {
      endedAt = item.durationMs !== undefined ? startedAt + item.durationMs : item.updatedAt
    }
    const latestOutputLine = item.outputText
      ?.split(/\r?\n/u)
      .map(line => line.trim())
      .find(line => line.length > 0 && !line.startsWith('{'))
    tasks.push({
      id: `acp-tool:${summary?.id ?? 'acp'}:${item.toolCallId}`,
      source: 'acp-tool',
      title: meta.role,
      ...(meta.agentType ? { agentType: meta.agentType } : {}),
      modelLabel: meta.modelLabel,
      engineLabel: `${engineName} 子代理`,
      status,
      startedAt,
      ...(endedAt === undefined ? {} : { endedAt }),
      latestActivity:
        latestOutputLine ??
        (status === 'running' ? '正在执行子代理任务…' : meta.prompt?.slice(0, 96)),
      ...(meta.prompt ? { prompt: meta.prompt } : {}),
      outputText: item.outputText,
      ...(meta.workspaceMode ? { workspaceMode: meta.workspaceMode } : {}),
      ...(meta.conversationId ? { conversationId: meta.conversationId } : {}),
      ...(summary?.id ? { acpSessionId: summary.id } : {}),
      toolCallId: item.toolCallId,
      ...(summary?.projectId ? { projectId: summary.projectId } : {}),
      ...(summary?.cwd ? { projectCwd: summary.cwd } : {}),
    })
  }

  const running = tasks
    .filter(item => item.status === 'running')
    .toSorted((left, right) => right.startedAt - left.startedAt)
  const settled = tasks
    .filter(item => item.status !== 'running')
    .toSorted((left, right) => right.startedAt - left.startedAt)
    .slice(0, MAX_RECENT_SETTLED_SUBAGENTS)
  return [...running, ...settled]
}

/** 从 ACP 会话时间轴中串联出指定子代理的派生与后续 `send_message` 关联交互记录。 */
export function collectAcpSubagentInteractions(
  timeline: readonly AcpTimelineItem[] | undefined,
  toolCallId: string | undefined,
  conversationId: string | undefined,
): readonly AcpSubagentInteractionEntry[] {
  if (!timeline || timeline.length === 0) return []
  const entries: AcpSubagentInteractionEntry[] = []
  for (const item of timeline) {
    if (item.kind !== 'tool') continue
    if (toolCallId && item.toolCallId === toolCallId) {
      const meta = parseSubagentToolCall({
        toolName: item.toolName,
        title: item.title,
        rawInput: item.inputPreview,
        outputText: item.outputText,
      })
      entries.push({
        id: item.id,
        kind: 'spawn',
        title: `派生子代理 · ${meta.role}`,
        status: normalizeAcpSubagentStatus(item.status),
        text: meta.prompt ?? item.inputPreview,
        outputText: item.outputText,
        timestamp: item.startedAt ?? item.updatedAt,
      })
      continue
    }
    if (!conversationId) continue
    const nameLower = (item.toolName ?? item.title).toLowerCase()
    const isFollowup = nameLower.includes('send_message') || nameLower.includes('manage_subagents')
    if (!isFollowup) continue
    const matchesConv =
      (item.inputPreview?.includes(conversationId) ?? false) ||
      (item.outputText?.includes(conversationId) ?? false)
    if (!matchesConv) continue
    const args = tryParseJsonObject(item.inputPreview)
    const messageText = readString(args, ['Message', 'message', 'Action', 'action'])
    entries.push({
      id: item.id,
      kind: nameLower.includes('send_message') ? 'message' : 'manage',
      title: nameLower.includes('send_message') ? '发送协同消息' : '子代理状态管理',
      status: normalizeAcpSubagentStatus(item.status),
      text: messageText ?? item.inputPreview,
      outputText: item.outputText,
      timestamp: item.startedAt ?? item.updatedAt,
    })
  }
  return entries
}
