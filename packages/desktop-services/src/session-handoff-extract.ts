/**
 * 跨引擎会话内容提取与预算裁剪纯函数：运行在后台 Runtime。
 * 将原生 SessionSurfaceSnapshot（及可选完整日志中的 Plan）与 ACP 时间轴数组
 * 统一投影为受字节预算约束的 `DesktopSessionSnapshotRead`，供交接弹窗、提及注入与 `read_session` 工具复用。
 */
import type {
  DesktopSessionReadOptions,
  DesktopSessionSnapshotRead,
  DesktopSessionTurnPreview,
} from '../../../src/shared/session-handoff.ts'

/** 后台原生会话查询服务最小视图（与 DSH SessionQuery 接口对齐）。 */
export interface NativeSessionQueryView<TId extends string = string> {
  listSessions(): Promise<
    readonly {
      readonly header: { readonly id: string; readonly cwd?: string; readonly createdAt?: number }
    }[]
  >
  readSession?(sessionId: TId): Promise<{
    readonly session: { readonly id: string; readonly cwd?: string; readonly createdAt?: number }
    readonly events: readonly NativeSurfaceEventLike[]
  }>
  readSurface(sessionId: TId): Promise<{
    readonly session: { readonly id: string; readonly cwd?: string; readonly createdAt?: number }
    readonly events: readonly NativeSurfaceEventLike[]
  }>
}

/** 后台原生会话持久化只读句柄最小视图（与 DSH SessionHandle 契约对齐）。 */
export interface NativeSessionHandleView {
  read(): Promise<{
    readonly events: readonly {
      readonly type: string
      readonly time?: number
      readonly data?: unknown
    }[]
  }>
  close(): Promise<void>
}

/** 后台原生会话持久化服务最小视图（与 DSH SessionPersistence.open 契约对齐）。 */
export interface NativeSessionPersistenceView<TId extends string = string> {
  open(id: TId, access: 'read'): Promise<NativeSessionHandleView>
}

/** 后台原生会话事件最小视图（与 DSH SessionQuery / SessionPersistence 结构兼容）。 */
export interface NativeSurfaceEventLike {
  readonly type: string
  readonly time?: number
  readonly data?: Record<string, unknown>
}

/** 后台 ACP 时间轴条目最小视图。 */
export interface AcpTimelineItemLike {
  readonly kind: string
  readonly text?: string
  readonly title?: string
  readonly name?: string
  readonly outputPreview?: string
  readonly entries?: readonly { readonly content?: string; readonly status?: string }[]
  readonly createdAt?: number
}

const DEFAULT_MAX_CHARS = 18_000
const DEFAULT_MAX_TURNS = 12
const MAX_SINGLE_TURN_CHARS = 3_200

function extractTextFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      const text = (block as { text: string }).text.trim()
      if (text !== '') parts.push(text)
    }
  }
  return parts.join('\n')
}

function extractPlanFromNativeEvents(
  events: readonly NativeSurfaceEventLike[],
): string | undefined {
  let latestPlan: string | undefined
  for (const event of events) {
    if (event.type !== 'tool/call' || !event.data) continue
    const name = typeof event.data.name === 'string' ? event.data.name : ''
    if (!name.toLowerCase().includes('plan')) continue
    const rawArgs = event.data.arguments
    let parsed: Record<string, unknown> | null = null
    if (typeof rawArgs === 'string') {
      try {
        const value: unknown = JSON.parse(rawArgs)
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>
        }
      } catch {
        parsed = null
      }
    } else if (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)) {
      parsed = rawArgs as Record<string, unknown>
    }
    const text =
      (typeof parsed?.plan === 'string' && parsed.plan.trim()) ||
      (typeof parsed?.content === 'string' && parsed.content.trim()) ||
      (typeof parsed?.markdown === 'string' && parsed.markdown.trim()) ||
      ''
    if (text !== '') latestPlan = text
  }
  return latestPlan
}

function clipText(
  text: string,
  limit: number,
): { readonly text: string; readonly omittedBytes: number } {
  if (text.length <= limit) return { text, omittedBytes: 0 }
  const kept = text.slice(0, Math.max(80, limit - 24)).trimEnd()
  const omittedBytes = Buffer.byteLength(text.slice(kept.length), 'utf8')
  return { text: `${kept}\n…（已截断）`, omittedBytes }
}

function synthesizeSummary(title: string, turns: readonly DesktopSessionTurnPreview[]): string {
  if (turns.length === 0) return `会话「${title}」暂无可读对话文本。`
  const firstUser = turns.find(item => item.role === 'user')
  const lastUser = turns.findLast(item => item.role === 'user')
  const lastAssistant = turns.findLast(item => item.role === 'assistant')
  const lines: string[] = []
  if (firstUser) {
    lines.push(`- 初始诉求：${clipText(firstUser.text.replace(/\s+/gu, ' '), 240).text}`)
  }
  if (lastUser && lastUser !== firstUser) {
    lines.push(`- 最近指令：${clipText(lastUser.text.replace(/\s+/gu, ' '), 240).text}`)
  }
  if (lastAssistant) {
    lines.push(`- 最新进展：${clipText(lastAssistant.text.replace(/\s+/gu, ' '), 420).text}`)
  }
  return lines.join('\n')
}

function applyTurnBudget(
  allTurns: readonly DesktopSessionTurnPreview[],
  options: DesktopSessionReadOptions,
): {
  readonly turns: DesktopSessionTurnPreview[]
  readonly omittedTurns: number
  readonly omittedBytes: number
} {
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const recentSlice = allTurns.slice(-maxTurns)
  const droppedPrefixCount = Math.max(0, allTurns.length - recentSlice.length)
  let omittedBytes = 0
  for (let i = 0; i < droppedPrefixCount; i += 1) {
    omittedBytes += Buffer.byteLength(allTurns[i]?.text ?? '', 'utf8')
  }

  const keptReversed: DesktopSessionTurnPreview[] = []
  let usedChars = 0
  let droppedByBudget = 0
  for (let i = recentSlice.length - 1; i >= 0; i -= 1) {
    const turn = recentSlice[i]!
    const single = clipText(turn.text, MAX_SINGLE_TURN_CHARS)
    omittedBytes += single.omittedBytes
    const remaining = maxChars - usedChars
    if (remaining < 160 && keptReversed.length > 0) {
      droppedByBudget += 1
      omittedBytes += Buffer.byteLength(single.text, 'utf8')
      continue
    }
    const fitted =
      single.text.length > remaining ? clipText(single.text, Math.max(160, remaining)) : single
    omittedBytes += fitted.omittedBytes
    usedChars += fitted.text.length
    keptReversed.push({ ...turn, text: fitted.text })
  }
  keptReversed.reverse()
  return {
    turns: keptReversed,
    omittedTurns: droppedPrefixCount + droppedByBudget,
    omittedBytes,
  }
}

async function readPersistedRawEvents<TId extends string>(
  persistence: NativeSessionPersistenceView<TId> | undefined,
  sessionId: TId,
): Promise<readonly NativeSurfaceEventLike[] | undefined> {
  if (!persistence || typeof persistence.open !== 'function') return undefined
  let handle: NativeSessionHandleView | undefined
  try {
    handle = await persistence.open(sessionId, 'read')
    const result = await handle.read()
    return result.events as readonly NativeSurfaceEventLike[]
  } catch {
    return undefined
  } finally {
    // 持久层只读句柄必须显式关闭，避免异常路径泄漏底层句柄资源。
    if (handle) await handle.close().catch(() => undefined)
  }
}

/**
 * 读取原生会话头信息与事件流：优先经 `sessionQuery.readSession` 一次获取活态优先的完整原始日志，
 * 不可用或失败时回退 `sessionQuery.readSurface` 并按 `SessionPersistence.open(..., 'read')` 句柄协议补读原始事件。
 * @throws 当会话查询服务无法定位或读取目标会话时向上抛出异常。
 */
export async function readNativeSessionLog<TId extends string>(options: {
  readonly sessionQuery: NativeSessionQueryView<TId>
  readonly persistence: NativeSessionPersistenceView<TId> | undefined
  readonly sessionId: TId
}): Promise<{
  readonly session: { readonly id: string; readonly cwd?: string; readonly createdAt?: number }
  readonly surfaceEvents: readonly NativeSurfaceEventLike[]
  readonly rawEvents?: readonly NativeSurfaceEventLike[]
}> {
  const { sessionQuery, persistence, sessionId } = options
  // 优先走 sessionQuery.readSession 一次拿到活态优先的完整原始日志，覆盖未刷盘事件与 tool/call。
  if (typeof sessionQuery.readSession === 'function') {
    const full = await sessionQuery.readSession(sessionId).catch(() => null)
    if (full !== null) {
      return {
        session: full.session,
        surfaceEvents: full.events,
        rawEvents: full.events,
      }
    }
  }
  const surface = await sessionQuery.readSurface(sessionId)
  const rawEvents = await readPersistedRawEvents(persistence, sessionId)
  return {
    session: surface.session,
    surfaceEvents: surface.events,
    ...(rawEvents ? { rawEvents } : {}),
  }
}

/** 从原生会话事件流提取结构化、受字节预算约束的只读快照。 */
export function buildNativeSessionSnapshotRead(input: {
  readonly sessionId: string
  readonly title: string
  readonly cwd?: string
  readonly updatedAt: number
  readonly surfaceEvents: readonly NativeSurfaceEventLike[]
  readonly rawEvents?: readonly NativeSurfaceEventLike[]
  readonly options?: DesktopSessionReadOptions
}): DesktopSessionSnapshotRead {
  const options = input.options ?? {}
  const turns: DesktopSessionTurnPreview[] = []
  let pendingTools: string[] = []
  const sourceEvents = input.rawEvents ?? input.surfaceEvents

  for (const event of sourceEvents) {
    if (event.type === 'tool/call' && event.data && typeof event.data.name === 'string') {
      pendingTools.push(event.data.name)
      continue
    }
    if (event.type === 'user/message' && event.data) {
      const source = event.data.source as { kind?: string } | undefined
      if (source?.kind !== undefined && source.kind !== 'user') continue
      const text = extractTextFromBlocks(event.data.content)
      if (text !== '') {
        turns.push({
          role: 'user',
          text,
          ...(event.time === undefined ? {} : { time: event.time }),
        })
      }
      continue
    }
    if (event.type === 'assistant/message' && event.data) {
      const message = event.data.message as { content?: unknown } | undefined
      const text = extractTextFromBlocks(message?.content)
      if (text !== '') {
        turns.push({
          role: 'assistant',
          text,
          ...(pendingTools.length > 0 ? { tools: [...new Set(pendingTools)].slice(0, 8) } : {}),
          ...(event.time === undefined ? {} : { time: event.time }),
        })
        pendingTools = []
      }
    }
  }

  const budgeted = applyTurnBudget(turns, options)
  const planMarkdown =
    options.includePlan !== false ? extractPlanFromNativeEvents(sourceEvents) : undefined
  return {
    refId: input.sessionId,
    kind: 'native',
    title: input.title,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    updatedAt: input.updatedAt,
    totalTurns: turns.length,
    includedTurns: budgeted.turns.length,
    omittedTurns: budgeted.omittedTurns,
    omittedBytes: budgeted.omittedBytes,
    summary: synthesizeSummary(input.title, turns),
    turns: budgeted.turns,
    ...(planMarkdown ? { planMarkdown } : {}),
  }
}

/** 从 ACP 会话时间轴提取结构化、受字节预算约束的只读快照。 */
export function buildAcpSessionSnapshotRead(input: {
  readonly refId: string
  readonly title: string
  readonly cwd?: string
  readonly profileName: string
  readonly updatedAt: number
  readonly timeline: readonly AcpTimelineItemLike[]
  readonly options?: DesktopSessionReadOptions
}): DesktopSessionSnapshotRead {
  const options = input.options ?? {}
  const turns: DesktopSessionTurnPreview[] = []
  let pendingTools: string[] = []
  let latestPlan: string | undefined

  for (const item of input.timeline) {
    if (item.kind === 'user' && typeof item.text === 'string' && item.text.trim() !== '') {
      turns.push({
        role: 'user',
        text: item.text.trim(),
        ...(item.createdAt === undefined ? {} : { time: item.createdAt }),
      })
      continue
    }
    if (item.kind === 'tool') {
      const label = (item.title || item.name || '').trim()
      if (label !== '') pendingTools.push(label)
      continue
    }
    if (item.kind === 'plan') {
      if (typeof item.text === 'string' && item.text.trim() !== '') {
        latestPlan = item.text.trim()
      } else if (Array.isArray(item.entries) && item.entries.length > 0) {
        latestPlan = item.entries
          .map(entry => `- [${entry.status === 'completed' ? 'x' : ' '}] ${entry.content ?? ''}`)
          .join('\n')
      }
      continue
    }
    if (item.kind === 'assistant' && typeof item.text === 'string' && item.text.trim() !== '') {
      turns.push({
        role: 'assistant',
        text: item.text.trim(),
        ...(pendingTools.length > 0 ? { tools: [...new Set(pendingTools)].slice(0, 8) } : {}),
        ...(item.createdAt === undefined ? {} : { time: item.createdAt }),
      })
      pendingTools = []
    }
  }

  const budgeted = applyTurnBudget(turns, options)
  return {
    refId: input.refId,
    kind: 'acp',
    title: input.title,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    profileName: input.profileName,
    updatedAt: input.updatedAt,
    totalTurns: turns.length,
    includedTurns: budgeted.turns.length,
    omittedTurns: budgeted.omittedTurns,
    omittedBytes: budgeted.omittedBytes,
    summary: synthesizeSummary(input.title, turns),
    turns: budgeted.turns,
    ...(options.includePlan !== false && latestPlan ? { planMarkdown: latestPlan } : {}),
  }
}
