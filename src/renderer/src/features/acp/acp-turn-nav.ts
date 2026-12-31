/**
 * ACP 会话轮次刻度导航数据投影：从时间轴条目与展平行中按用户提问切分轮次（1-indexed），
 * 生成每轮的提问/回复预览摘要、行级 `data-conversation-turn` 映射以及虚拟列表首行索引。
 * 运行在 renderer；纯函数无副作用。
 */
import type { FlatAcpRow } from './AcpMessageRows.tsx'
import type { AcpTimelineItem } from './acp-types.ts'

/** ACP 左侧轮次导航单条刻度摘要。 */
export interface AcpTurnMark {
  readonly turn: number
  readonly prompt: string
  readonly response: string
  readonly firstRowKey: string
}

/** ACP 轮次导航投影结果：供刻度导航组件与消息行渲染共用。 */
export interface AcpTurnNavModel {
  readonly marks: readonly AcpTurnMark[]
  readonly rowTurns: ReadonlyMap<string, number>
  readonly firstRowIndexByTurn: ReadonlyMap<number, number>
}

interface MutableTurnEntry {
  turn: number
  prompt: string
  response: string
  firstRowKey: string
}

function cleanPreview(text: string, limit: number): string {
  const plain = text
    .replace(/```[\s\S]*?```/gu, ' [代码块] ')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/[*_~]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return [...plain].slice(0, limit).join('')
}

function formatUserPromptPreview(item: Extract<AcpTimelineItem, { kind: 'user' }>): string {
  const text = cleanPreview(item.text, 50)
  const imageCount = item.images?.length ?? 0
  const fileCount = item.files?.length ?? 0
  const tags: string[] = []
  if (imageCount > 0) tags.push(`${String(imageCount)} 张图片`)
  if (fileCount > 0) tags.push(`${String(fileCount)} 个文件`)
  const badge = tags.length > 0 ? `[${tags.join(' · ')}]` : ''
  if (text && badge) return `${badge} ${text}`
  if (text) return text
  return badge
}

/** 按用户提问切分 ACP 时间轴轮次，并同步产出每条展平虚拟行对应的轮次编号。 */
export function buildAcpTurnNavModel(
  items: readonly AcpTimelineItem[],
  flatRows: readonly FlatAcpRow[],
): AcpTurnNavModel {
  const turns = new Map<number, MutableTurnEntry>()
  const itemTurnById = new Map<string, number>()
  let currentTurn = 0

  const ensureTurn = (turn: number): MutableTurnEntry => {
    const existing = turns.get(turn)
    if (existing !== undefined) return existing
    const created: MutableTurnEntry = { turn, prompt: '', response: '', firstRowKey: '' }
    turns.set(turn, created)
    return created
  }

  for (const item of items) {
    if (item.kind === 'user') {
      currentTurn += 1
      const entry = ensureTurn(currentTurn)
      entry.prompt = formatUserPromptPreview(item)
      itemTurnById.set(item.id, currentTurn)
      continue
    }
    if (currentTurn === 0) currentTurn = 1
    const entry = ensureTurn(currentTurn)
    itemTurnById.set(item.id, currentTurn)
    if (item.kind === 'assistant') {
      const summary = cleanPreview(item.text, 120)
      if (summary) entry.response = summary
    }
  }

  const rowTurns = new Map<string, number>()
  const firstRowIndexByTurn = new Map<number, number>()
  let lastAssignedTurn = 0

  for (let index = 0; index < flatRows.length; index += 1) {
    const row = flatRows[index]!
    let turn = lastAssignedTurn
    if (row.kind === 'item') {
      turn = itemTurnById.get(row.item.id) ?? (lastAssignedTurn || 1)
    } else if (turn === 0) {
      turn = 1
    }
    lastAssignedTurn = turn
    rowTurns.set(row.key, turn)
    if (!firstRowIndexByTurn.has(turn)) {
      firstRowIndexByTurn.set(turn, index)
      const entry = turns.get(turn)
      if (entry !== undefined) entry.firstRowKey = row.key
    }
  }

  const marks: AcpTurnMark[] = [...turns.values()]
    .filter(entry => firstRowIndexByTurn.has(entry.turn))
    .toSorted((left, right) => left.turn - right.turn)
    .map(entry => ({
      turn: entry.turn,
      prompt: entry.prompt,
      response: entry.response,
      firstRowKey: entry.firstRowKey,
    }))

  return { marks, rowTurns, firstRowIndexByTurn }
}
