/**
 * 原生子代理会话可观测服务辅助：运行在后台 Runtime 进程。
 * 统一汇总指定父会话名下的活体与已落盘原生子代理，提取其模型路由（provider / model / reasoningEffort）、
 * Preset、角色标签、运行状态、工具调用计数、最新活动预览以及供前端 `ConversationView` 直接渲染的完整事件快照，
 * 并校验父子归属关系后提供受控中断能力。
 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {
  NativeSubagentDetailSnapshot,
  NativeSubagentSummary,
} from '../../../src/shared/multi-agent.ts'

const MAX_SUBAGENT_EVENTS = 600
const MAX_LISTED_SUBAGENTS = 64

interface RuntimeEventLike {
  readonly seq?: number
  readonly time?: number
  readonly type: string
  readonly data?: Record<string, unknown>
}

interface RuntimeHeaderLike {
  readonly id: unknown
  readonly cwd?: string
  readonly createdAt?: string | number
  readonly parentSession?: unknown
  readonly origin?: string
  readonly agentPreset?: string
  readonly delegationDepth?: number
}

interface RuntimeLiveAgentLike {
  readonly id: unknown
  readonly status?: string
  readonly options?: {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
    readonly subagentDepth?: number
  }
  readonly model?: {
    current?(): {
      readonly provider?: string
      readonly model?: string
      readonly reasoningEffort?: string
    }
  }
  readonly session: {
    readonly header: RuntimeHeaderLike
    readonly events?: readonly RuntimeEventLike[]
    snapshotEvents?(): readonly RuntimeEventLike[]
    readEvents?(): Promise<readonly RuntimeEventLike[]>
    ownEvents?(): readonly RuntimeEventLike[]
  }
  cancel(cause?: { readonly kind: 'user' | 'parent' | 'disposed' }): void
}

interface RuntimeSubagentsServiceLike {
  namesOf?(agent: RuntimeLiveAgentLike): { readonly self?: string; readonly parent?: string }
  interrupt?(targetSessionId: SessionId, authority: { readonly kind: 'user' }): void
}

interface RuntimeAgentsServiceLike {
  list(): readonly RuntimeLiveAgentLike[]
  get(id: SessionId): RuntimeLiveAgentLike | undefined
}

interface RuntimeSessionQueryLike {
  listSessions(): Promise<readonly { readonly header: RuntimeHeaderLike }[]>
  readSession?(sessionId: SessionId): Promise<{
    readonly session: RuntimeHeaderLike
    readonly events: readonly RuntimeEventLike[]
  }>
  readSurface?(sessionId: SessionId): Promise<{
    readonly session: RuntimeHeaderLike
    readonly events: readonly RuntimeEventLike[]
  }>
}

interface RuntimeSessionPersistenceLike {
  open(
    id: SessionId,
    access: 'read',
  ): Promise<{
    readonly header?: RuntimeHeaderLike
    read(): Promise<{
      readonly header?: RuntimeHeaderLike
      readonly events: readonly RuntimeEventLike[]
    }>
    close(): Promise<void>
  }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(
  record: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function parseTimestamp(value: string | number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return fallback
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim()
      if (trimmed) parts.push(trimmed)
    }
  }
  return parts.join('\n')
}

function formatModelLabel(
  provider: string | undefined,
  model: string | undefined,
  reasoningEffort: string | undefined,
): string {
  let base = '默认模型'
  if (provider && model) base = `${provider}/${model}`
  else if (model) base = model
  else if (provider) base = provider
  return reasoningEffort ? `${base} · ${reasoningEffort}` : base
}

function sanitizeEventForIpc(event: RuntimeEventLike, index: number): Record<string, unknown> {
  try {
    return JSON.parse(
      JSON.stringify({
        seq: typeof event.seq === 'number' ? event.seq : index,
        time: typeof event.time === 'number' ? event.time : Date.now(),
        type: event.type,
        data: event.data ?? {},
      }),
    ) as Record<string, unknown>
  } catch {
    return {
      seq: typeof event.seq === 'number' ? event.seq : index,
      time: typeof event.time === 'number' ? event.time : Date.now(),
      type: event.type,
      data: {},
    }
  }
}

interface FoldedChildEvents {
  readonly label?: string
  readonly name?: string
  readonly mode: 'one-shot' | 'continuable' | 'external'
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly status: 'running' | 'completed' | 'aborted' | 'error'
  readonly startedAt: number
  readonly endedAt?: number
  readonly latestActivity?: string
  readonly toolCallCount: number
  readonly turnCount: number
}

interface MutableChildFoldState {
  label: string | undefined
  name: string | undefined
  mode: 'one-shot' | 'continuable' | 'external'
  provider: string | undefined
  model: string | undefined
  reasoningEffort: string | undefined
  firstUserPreview: string | undefined
  latestActivity: string | undefined
  toolCallCount: number
  turnCount: number
  openTurn: boolean
  lastTurnReason: string | undefined
  firstEventTime: number | undefined
  lastEventTime: number | undefined
}

function applyChildEventToFoldState(state: MutableChildFoldState, event: RuntimeEventLike): void {
  if (typeof event.time === 'number' && Number.isFinite(event.time)) {
    if (state.firstEventTime === undefined) state.firstEventTime = event.time
    state.lastEventTime = event.time
  }
  const data = isRecord(event.data) ? event.data : undefined
  if (event.type === 'subagent/descriptor' && data) {
    state.label = readString(data, 'label') ?? state.label
    state.name = readString(data, 'name') ?? state.name
    state.provider = state.provider ?? readString(data, 'agentProvider')
    state.model = state.model ?? readString(data, 'agentModel')
    state.reasoningEffort = state.reasoningEffort ?? readString(data, 'agentReasoningEffort')
    const rawMode = readString(data, 'mode')
    if (rawMode === 'one-shot' || rawMode === 'continuable' || rawMode === 'external') {
      state.mode = rawMode
    }
    return
  }
  if (
    event.type === 'model/selection' ||
    event.type === 'model/select' ||
    event.type === 'model/request' ||
    event.type === 'session/model'
  ) {
    state.provider = readString(data, 'provider') ?? state.provider
    state.model = readString(data, 'model') ?? state.model
    state.reasoningEffort =
      readString(data, 'reasoningEffort', 'reasoning_effort') ?? state.reasoningEffort
    return
  }
  if (event.type === 'turn/start') {
    state.turnCount += 1
    state.openTurn = true
    state.provider = readString(data, 'provider') ?? state.provider
    state.model = readString(data, 'model') ?? state.model
    state.reasoningEffort =
      readString(data, 'reasoningEffort', 'reasoning_effort') ?? state.reasoningEffort
    return
  }
  if (event.type === 'turn/end') {
    state.openTurn = false
    const reason = data && isRecord(data.reason) ? readString(data.reason, 'kind') : undefined
    state.lastTurnReason = reason ?? 'completed'
    return
  }
  if (event.type === 'tool/call' && data) {
    state.toolCallCount += 1
    const toolName = readString(data, 'name') ?? '工具'
    state.latestActivity = `调用 ${toolName}`
    return
  }
  if (event.type === 'user/message' && data) {
    const text = extractTextFromMessageContent(data.content)
    if (state.firstUserPreview === undefined && text) {
      state.firstUserPreview = text.replace(/\s+/gu, ' ').slice(0, 72)
    }
    return
  }
  if (event.type === 'assistant/message' && data) {
    const msgContent = isRecord(data.message) ? data.message.content : data.content
    const text = extractTextFromMessageContent(msgContent)
    if (text) state.latestActivity = text.replace(/\s+/gu, ' ').slice(0, 120)
    return
  }
  if (event.type === 'message' && data) {
    const role = readString(data, 'role')
    const text = extractTextFromMessageContent(data.content)
    if (role === 'user' && state.firstUserPreview === undefined && text) {
      state.firstUserPreview = text.replace(/\s+/gu, ' ').slice(0, 72)
    } else if (role === 'assistant' && text) {
      state.latestActivity = text.replace(/\s+/gu, ' ').slice(0, 120)
    }
  }
}

function foldChildSessionEvents(
  header: RuntimeHeaderLike,
  events: readonly RuntimeEventLike[],
  liveAgent?: RuntimeLiveAgentLike,
): FoldedChildEvents {
  const state: MutableChildFoldState = {
    label: undefined,
    name: undefined,
    mode: 'one-shot',
    provider: liveAgent?.model?.current?.()?.provider ?? liveAgent?.options?.provider,
    model: liveAgent?.model?.current?.()?.model ?? liveAgent?.options?.model,
    reasoningEffort:
      liveAgent?.model?.current?.()?.reasoningEffort ?? liveAgent?.options?.reasoningEffort,
    firstUserPreview: undefined,
    latestActivity: undefined,
    toolCallCount: 0,
    turnCount: 0,
    openTurn: false,
    lastTurnReason: undefined,
    firstEventTime: undefined,
    lastEventTime: undefined,
  }
  for (const event of events) applyChildEventToFoldState(state, event)

  const startedAt = parseTimestamp(header.createdAt, state.firstEventTime ?? Date.now())
  const isLiveRunning =
    liveAgent !== undefined && (liveAgent.status === 'running' || liveAgent.status === 'busy')
  let status: 'running' | 'completed' | 'aborted' | 'error' = 'completed'
  if (isLiveRunning || (liveAgent !== undefined && state.openTurn)) {
    status = 'running'
  } else if (state.lastTurnReason === 'aborted' || state.lastTurnReason === 'cancelled') {
    status = 'aborted'
  } else if (state.lastTurnReason === 'error' || state.lastTurnReason === 'failed') {
    status = 'error'
  }
  const resolvedLabel = state.label ?? state.firstUserPreview

  return {
    ...(resolvedLabel ? { label: resolvedLabel } : {}),
    ...(state.name ? { name: state.name } : {}),
    mode: state.mode,
    ...(state.provider ? { provider: state.provider } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(state.reasoningEffort ? { reasoningEffort: state.reasoningEffort } : {}),
    status,
    startedAt,
    ...(status === 'running' ? {} : { endedAt: state.lastEventTime ?? startedAt }),
    ...(state.latestActivity ? { latestActivity: state.latestActivity } : {}),
    toolCallCount: state.toolCallCount,
    turnCount: state.turnCount,
  }
}

async function readLiveSessionEvents(
  session: RuntimeLiveAgentLike['session'],
): Promise<readonly RuntimeEventLike[]> {
  // 真实 DSH Session 通过 readEvents / snapshotEvents 暴露日志，而非 .events 字段。
  if (typeof session.readEvents === 'function') {
    try {
      return await session.readEvents()
    } catch {
      // 回退到同步内存快照，避免读取持久化前缀失败时丢失当前活跃事件。
    }
  }
  if (typeof session.snapshotEvents === 'function') {
    try {
      return session.snapshotEvents()
    } catch {
      // 忽略异常继续尝试兜底。
    }
  }
  if (typeof session.ownEvents === 'function') {
    try {
      return session.ownEvents()
    } catch {
      // 忽略异常继续尝试兜底。
    }
  }
  return Array.isArray(session.events) ? session.events : []
}

async function loadChildEvents(
  ctx: Context,
  childId: string,
  liveAgent?: RuntimeLiveAgentLike,
): Promise<{
  readonly header: RuntimeHeaderLike | null
  readonly events: readonly RuntimeEventLike[]
}> {
  const branded = SessionId(childId)
  const query = ctx.get('sessionQuery' as never) as RuntimeSessionQueryLike | undefined
  if (liveAgent !== undefined) {
    const liveEvents = await readLiveSessionEvents(liveAgent.session)
    if (liveEvents.length > 0 || !query || typeof query.readSession !== 'function') {
      return {
        header: liveAgent.session.header,
        events: liveEvents,
      }
    }
    try {
      const read = await query.readSession(branded)
      return { header: liveAgent.session.header ?? read.session, events: read.events }
    } catch {
      return { header: liveAgent.session.header, events: liveEvents }
    }
  }
  if (query && typeof query.readSession === 'function') {
    try {
      const read = await query.readSession(branded)
      return { header: read.session, events: read.events }
    } catch {
      // 回退到持久化只读打开。
    }
  }
  const persistence = ctx.get('sessionPersistence' as never) as
    RuntimeSessionPersistenceLike | undefined
  if (persistence && typeof persistence.open === 'function') {
    try {
      const handle = await persistence.open(branded, 'read')
      try {
        const read = await handle.read()
        return { header: handle.header ?? read.header ?? null, events: read.events }
      } finally {
        await handle.close().catch(() => undefined)
      }
    } catch {
      // 忽略损坏或尚未落盘的会话文件。
    }
  }
  if (query && typeof query.readSurface === 'function') {
    try {
      const surface = await query.readSurface(branded)
      return { header: surface.session, events: surface.events }
    } catch {
      return { header: null, events: [] }
    }
  }
  return { header: null, events: [] }
}

function resolveRuntimeMemberName(
  ctx: Context,
  childId: string,
  liveAgent?: RuntimeLiveAgentLike,
): string | undefined {
  if (!liveAgent) return undefined
  const subagents = ctx.get('subagents' as never) as RuntimeSubagentsServiceLike | undefined
  if (!subagents || typeof subagents.namesOf !== 'function') return undefined
  try {
    const selfName = subagents.namesOf(liveAgent)?.self?.trim()
    if (!selfName || selfName === 'lead' || selfName === childId) return undefined
    return selfName
  } catch {
    return undefined
  }
}

function buildSummary(input: {
  readonly childId: string
  readonly parentSessionId: string
  readonly header: RuntimeHeaderLike
  readonly folded: FoldedChildEvents
  readonly hasChildren: boolean
  readonly liveAgent?: RuntimeLiveAgentLike | undefined
}): NativeSubagentSummary {
  const { childId, parentSessionId, header, folded, hasChildren, liveAgent } = input
  const depth =
    typeof header.delegationDepth === 'number' && header.delegationDepth > 0
      ? header.delegationDepth
      : (liveAgent?.options?.subagentDepth ?? 1)
  return {
    childSessionId: childId,
    parentSessionId,
    ...(folded.name ? { name: folded.name } : {}),
    label: folded.label ?? folded.name ?? '原生子代理',
    mode: folded.mode,
    status: folded.status,
    ...(folded.provider ? { provider: folded.provider } : {}),
    ...(folded.model ? { model: folded.model } : {}),
    ...(folded.reasoningEffort ? { reasoningEffort: folded.reasoningEffort } : {}),
    modelLabel: formatModelLabel(folded.provider, folded.model, folded.reasoningEffort),
    ...(header.agentPreset ? { agentPreset: header.agentPreset } : {}),
    ...(header.cwd ? { cwd: header.cwd } : {}),
    depth,
    startedAt: folded.startedAt,
    ...(folded.endedAt === undefined ? {} : { endedAt: folded.endedAt }),
    ...(folded.latestActivity ? { latestActivity: folded.latestActivity } : {}),
    toolCallCount: folded.toolCallCount,
    turnCount: folded.turnCount,
    hasChildren,
  }
}

function matchesParentSession(actualParent: string, requestedParent: string): boolean {
  if (!actualParent || !requestedParent) return false
  if (actualParent === requestedParent) return true
  if (actualParent === `acp-bridge:${requestedParent}`) return true
  if (`acp-bridge:${actualParent}` === requestedParent) return true
  return false
}

/** 列出隶属于指定父会话的全部原生子代理实时摘要（活体优先，按启动时间倒序）。 */
export async function listNativeSubagentsForParent(
  ctx: Context,
  parentSessionId: string,
): Promise<NativeSubagentSummary[]> {
  const agents = ctx.get('agents' as never) as RuntimeAgentsServiceLike | undefined
  const query = ctx.get('sessionQuery' as never) as RuntimeSessionQueryLike | undefined
  const liveById = new Map<string, RuntimeLiveAgentLike>()
  const childHeaders = new Map<string, RuntimeHeaderLike>()
  const parentCounts = new Map<string, number>()

  for (const agent of agents?.list() ?? []) {
    const id = String(agent.id)
    liveById.set(id, agent)
    const parent = agent.session.header.parentSession
    if (parent !== undefined && parent !== null) {
      const parentKey = String(parent)
      parentCounts.set(parentKey, (parentCounts.get(parentKey) ?? 0) + 1)
      if (matchesParentSession(parentKey, parentSessionId)) {
        childHeaders.set(id, agent.session.header)
      }
    }
  }

  if (query && typeof query.listSessions === 'function') {
    const stored = await query.listSessions().catch(() => [])
    for (const item of stored) {
      const header = item.header
      const id = String(header.id)
      const parent = header.parentSession
      if (parent === undefined || parent === null) continue
      const parentKey = String(parent)
      parentCounts.set(parentKey, (parentCounts.get(parentKey) ?? 0) + 1)
      if (matchesParentSession(parentKey, parentSessionId) && !childHeaders.has(id)) {
        childHeaders.set(id, header)
      }
    }
  }

  const summaries: NativeSubagentSummary[] = []
  for (const [childId, fallbackHeader] of childHeaders) {
    if (summaries.length >= MAX_LISTED_SUBAGENTS) break
    const liveAgent = liveById.get(childId)
    // oxlint-disable-next-line no-await-in-loop -- 受限单父会话子代理列表顺序聚合，避免同时打开过多日志文件句柄。
    const loaded = await loadChildEvents(ctx, childId, liveAgent)
    const header = loaded.header ?? fallbackHeader
    const folded = foldChildSessionEvents(header, loaded.events, liveAgent)
    const runtimeName = folded.name ?? resolveRuntimeMemberName(ctx, childId, liveAgent)
    summaries.push(
      buildSummary({
        childId,
        parentSessionId,
        header,
        folded: runtimeName ? { ...folded, name: runtimeName } : folded,
        hasChildren: (parentCounts.get(childId) ?? 0) > 0,
        liveAgent,
      }),
    )
  }

  return summaries.toSorted((left, right) => {
    const leftRunning = left.status === 'running' ? 1 : 0
    const rightRunning = right.status === 'running' ? 1 : 0
    if (leftRunning !== rightRunning) return rightRunning - leftRunning
    return right.startedAt - left.startedAt
  })
}

/** 读取指定原生子代理会话的实时元数据与规范化事件快照，校验其归属关系以防越权访问。 */
export async function readNativeSubagentDetail(
  ctx: Context,
  parentSessionId: string,
  childSessionId: string,
): Promise<NativeSubagentDetailSnapshot | null> {
  const agents = ctx.get('agents' as never) as RuntimeAgentsServiceLike | undefined
  const liveAgent = agents?.get(SessionId(childSessionId))
  const loaded = await loadChildEvents(ctx, childSessionId, liveAgent)
  if (loaded.header === null) return null
  const actualParent =
    loaded.header.parentSession !== undefined && loaded.header.parentSession !== null
      ? String(loaded.header.parentSession)
      : ''
  if (!matchesParentSession(actualParent, parentSessionId)) {
    throw new Error('该子代理会话不属于当前父会话，拒绝读取')
  }
  const folded = foldChildSessionEvents(loaded.header, loaded.events, liveAgent)
  const runtimeName = folded.name ?? resolveRuntimeMemberName(ctx, childSessionId, liveAgent)
  const summary = buildSummary({
    childId: childSessionId,
    parentSessionId,
    header: loaded.header,
    folded: runtimeName ? { ...folded, name: runtimeName } : folded,
    hasChildren: false,
    liveAgent,
  })
  const truncated = loaded.events.length > MAX_SUBAGENT_EVENTS
  const sliced = truncated
    ? loaded.events.slice(loaded.events.length - MAX_SUBAGENT_EVENTS)
    : loaded.events
  return {
    summary,
    eventsJson: JSON.stringify(sliced.map((event, index) => sanitizeEventForIpc(event, index))),
    truncated,
  }
}

/** 经用户二次确认后中止指定运行中的原生子代理（仅允许操作归属当前父会话的活体子代理）。 */
export function interruptNativeSubagent(
  ctx: Context,
  parentSessionId: string,
  childSessionId: string,
): boolean {
  const agents = ctx.get('agents' as never) as RuntimeAgentsServiceLike | undefined
  const liveAgent = agents?.get(SessionId(childSessionId))
  if (!liveAgent) return false
  const actualParent =
    liveAgent.session.header.parentSession !== undefined &&
    liveAgent.session.header.parentSession !== null
      ? String(liveAgent.session.header.parentSession)
      : ''
  if (!matchesParentSession(actualParent, parentSessionId)) {
    throw new Error('该子代理会话不属于当前父会话，拒绝中止')
  }
  const subagents = ctx.get('subagents' as never) as RuntimeSubagentsServiceLike | undefined
  if (subagents && typeof subagents.interrupt === 'function') {
    subagents.interrupt(SessionId(childSessionId), { kind: 'user' })
    return true
  }
  liveAgent.cancel({ kind: 'user' })
  return true
}
