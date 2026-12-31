/**
 * ACP 会话时间轴展示分组器：
 * 1) 与原生对话对齐，将已完成且拥有最终正文回复的轮次过程（思考、工具调用与中间回复）折成可展开摘要，
 *    显著降低长会话中的常驻 DOM 数量与视觉干扰；
 * 2) 在展开的过程或运行中轮次里，将连续 2 条及以上已完成的只读探索操作（读取/搜索）聚合成紧凑摘要行。
 * 运行在 renderer；纯函数无副作用。
 */
import { isAcpStepOnlyPlan } from './acp-plan-utils.ts'
import type { AcpMediaRef, AcpTimelineItem } from './acp-types.ts'

type AcpToolItem = Extract<AcpTimelineItem, { kind: 'tool' }>

/** ACP 列表渲染层消费的展示节点：单条原始项、已结束轮次过程折叠或连续只读探索组。 */
export type AcpDisplayEntry =
  | {
      readonly kind: 'item'
      readonly key: string
      readonly item: AcpTimelineItem
      readonly turnFiles?: readonly string[] | undefined
      readonly deliverableImages?: readonly AcpMediaRef[] | undefined
    }
  | {
      readonly kind: 'turn-process'
      readonly key: string
      readonly turnKey: string
      readonly label: string
      readonly entries: readonly AcpDisplayEntry[]
    }
  | {
      readonly kind: 'explore-group'
      readonly key: string
      readonly label: string
      readonly items: readonly AcpToolItem[]
    }

function isSettledExploreTool(item: AcpTimelineItem): item is AcpToolItem {
  if (item.kind !== 'tool') return false
  if (
    item.status === 'pending' ||
    item.status === 'in_progress' ||
    item.status === 'failed' ||
    item.status === 'error'
  ) {
    return false
  }
  if (item.diffs.length > 0) return false
  const kind = (item.toolKind ?? '').toLowerCase()
  const merged = `${item.toolName ?? ''} ${item.title}`.toLowerCase()
  if (
    kind === 'read' ||
    merged === 'read' ||
    merged.includes('read_file') ||
    merged.includes('view_file')
  ) {
    return true
  }
  return (
    kind === 'search' ||
    merged.includes('grep') ||
    merged.includes('glob') ||
    merged.includes('find') ||
    merged.includes('search')
  )
}

function isReadExploreTool(item: AcpToolItem): boolean {
  const kind = (item.toolKind ?? '').toLowerCase()
  const merged = `${item.toolName ?? ''} ${item.title}`.toLowerCase()
  return (
    kind === 'read' ||
    merged === 'read' ||
    merged.includes('read_file') ||
    merged.includes('view_file')
  )
}

function formatExploreLabel(tools: readonly AcpToolItem[]): string {
  let reads = 0
  let searches = 0
  for (const tool of tools) {
    if (isReadExploreTool(tool)) reads += 1
    else searches += 1
  }
  const parts: string[] = []
  if (reads > 0) parts.push(`读取 ${String(reads)} 个文件`)
  if (searches > 0) parts.push(`${String(searches)} 次搜索`)
  return parts.join(' · ') || `${String(tools.length)} 次查阅`
}

function groupConsecutiveExploreTools(items: readonly AcpTimelineItem[]): AcpDisplayEntry[] {
  const result: AcpDisplayEntry[] = []
  let buffer: AcpToolItem[] = []
  const flush = () => {
    if (buffer.length === 0) return
    if (buffer.length === 1) {
      const single = buffer[0]!
      result.push({ kind: 'item', key: single.id, item: single })
    } else {
      result.push({
        kind: 'explore-group',
        key: `explore:${buffer[0]!.id}:${String(buffer.length)}`,
        label: formatExploreLabel(buffer),
        items: buffer,
      })
    }
    buffer = []
  }
  for (const item of items) {
    if (isSettledExploreTool(item)) {
      buffer.push(item)
      continue
    }
    flush()
    result.push({ kind: 'item', key: item.id, item })
  }
  flush()
  return result
}

function formatTurnProcessLabel(items: readonly AcpTimelineItem[]): string {
  let tools = 0
  let thoughts = 0
  let messages = 0
  for (const item of items) {
    if (item.kind === 'tool') tools += 1
    else if (item.kind === 'thought') thoughts += 1
    else if (item.kind === 'assistant') messages += 1
  }
  const parts: string[] = []
  if (tools > 0) parts.push(`${String(tools)} 次工具调用`)
  if (messages > 0) parts.push(`${String(messages)} 条中间回复`)
  if (thoughts > 0 && tools === 0 && messages === 0) parts.push('思考过程')
  else if (thoughts > 0) parts.push(`${String(thoughts)} 段思考`)
  return parts.join(' · ') || '执行过程'
}

interface TurnSlice {
  readonly key: string
  readonly user: AcpTimelineItem | null
  readonly rest: AcpTimelineItem[]
}

function splitTurns(items: readonly AcpTimelineItem[]): TurnSlice[] {
  const turns: TurnSlice[] = []
  let current: TurnSlice | null = null
  for (const item of items) {
    if (item.kind === 'user') {
      current = { key: item.id, user: item, rest: [] }
      turns.push(current)
      continue
    }
    if (current === null) {
      current = { key: `orphan:${item.id}`, user: null, rest: [] }
      turns.push(current)
    }
    current.rest.push(item)
  }
  return turns
}

function collectTurnAssets(items: readonly AcpTimelineItem[]): {
  readonly files: readonly string[]
  readonly toolImages: readonly AcpMediaRef[]
} {
  const files: string[] = []
  const toolImages: AcpMediaRef[] = []
  const pushPath = (raw: string | undefined) => {
    if (!raw) return
    if (!files.includes(raw)) files.push(raw)
  }
  const pushImage = (ref: AcpMediaRef) => {
    const duplicate = toolImages.some(
      existing =>
        (ref.attachmentId !== undefined && existing.attachmentId === ref.attachmentId) ||
        (ref.sourcePath !== undefined && existing.sourcePath === ref.sourcePath),
    )
    if (!duplicate) toolImages.push(ref)
  }
  for (const item of items) {
    if (item.kind === 'tool') {
      const failed = item.status === 'failed' || item.status === 'error'
      for (const diff of item.diffs) pushPath(diff.path)
      for (const path of item.paths ?? []) pushPath(path)
      if (!failed) {
        for (const image of item.images ?? []) pushImage(image)
      }
      continue
    }
    if (item.kind === 'assistant') {
      for (const path of item.assets ?? []) pushPath(path)
    }
  }
  return { files, toolImages }
}

function attachAssistantTurnContext(
  entries: AcpDisplayEntry[],
  files: readonly string[],
): AcpDisplayEntry[] {
  if (files.length === 0) return entries
  return entries.map(entry =>
    entry.kind === 'item' && entry.item.kind === 'assistant'
      ? { ...entry, turnFiles: files }
      : entry,
  )
}

/**
 * 将平铺的 ACP 时间轴整理为支持轮次过程折叠与连续只读探索聚合的展示节点列表。
 * 正在进行的最后一轮、失败轮次或无最终回答的轮次保持直接展开，不隐藏错误与活跃进度；
 * 工具产出的图片交付物会提炼挂载到该回合最终助手回复区直出展示，纯图片回复同样正常收口。
 */
export function buildAcpDisplayEntries(
  items: readonly AcpTimelineItem[],
  running: boolean,
): AcpDisplayEntry[] {
  const turns = splitTurns(items)
  const output: AcpDisplayEntry[] = []
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!
    if (turn.user !== null) {
      output.push({ kind: 'item', key: turn.user.id, item: turn.user })
    }
    // 纯步骤进度清单固定停靠在输入框上方，不再插入对话流中随消息上滚；Markdown 方案文档照旧留驻消息流。
    const visibleRest = turn.rest.filter(item => !(item.kind === 'plan' && isAcpStepOnlyPlan(item)))
    const { files: turnFiles, toolImages } = collectTurnAssets(visibleRest)
    const isCompletedTurn = index < turns.length - 1 || !running
    const last = visibleRest.at(-1)
    const hasErrorNotice = visibleRest.some(item => item.kind === 'notice' && item.tone === 'error')
    const hasFinalAssistantPayload =
      last?.kind === 'assistant' &&
      !last.streaming &&
      (last.text.trim().length > 0 || (last.images?.length ?? 0) > 0)
    const hasFinalAnswer =
      isCompletedTurn && !hasErrorNotice && hasFinalAssistantPayload && visibleRest.length >= 2
    if (!hasFinalAnswer || last === undefined) {
      output.push(
        ...attachAssistantTurnContext(groupConsecutiveExploreTools(visibleRest), turnFiles),
      )
      continue
    }
    const beforeLast = visibleRest.slice(0, -1)
    const planItems = beforeLast.filter(item => item.kind === 'plan')
    const processItems = beforeLast.filter(item => item.kind !== 'plan')
    if (processItems.length > 0) {
      output.push({
        kind: 'turn-process',
        key: `process:${turn.key}`,
        turnKey: turn.key,
        label: formatTurnProcessLabel(processItems),
        entries: attachAssistantTurnContext(groupConsecutiveExploreTools(processItems), turnFiles),
      })
    }
    // 执行计划与方案文档属于核心交付结果，不得随过程工具调用一并折入默认收起区。
    for (const planItem of planItems) {
      output.push({ kind: 'item', key: planItem.id, item: planItem })
    }
    output.push({
      kind: 'item',
      key: last.id,
      item: last,
      ...(turnFiles.length > 0 ? { turnFiles } : {}),
      ...(toolImages.length > 0 ? { deliverableImages: toolImages } : {}),
    })
  }
  return output
}
