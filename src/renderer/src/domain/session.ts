/**
 * 会话摘要领域模型：运行于 renderer，负责校验会话列表响应、派生展示标题、
 * 识别尚未产生内容的空白新会话，以及格式化相对活跃时间。纯数据模块，无外部资源。
 */
import { isRecord } from '../../../shared/validation.ts'

/** 会话摘要附带的投影集合元数据与键值表。 */
export interface SessionProjectionSet {
  asOfSeq?: number
  values?: Record<string, unknown>
  omitted?: number
}

/** 面向工作台列表与标签页消费的归一化会话摘要。 */
export interface SessionSummary {
  sessionId: string
  updatedAt: number
  running: boolean
  blank: boolean
  cwd?: string
  agentPreset?: string
  title?: string
  name?: string
  projections?: SessionProjectionSet
}

/** 按最近更新时间倒序排列的会话列表解析结果。 */
export interface SessionListResult {
  items: SessionSummary[]
}

const DEFAULT_BLANK_TITLE = '新会话'
const DEFAULT_UNTITLED_TITLE = '未命名会话'
const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3_600
const SECONDS_PER_DAY = 86_400

function parseSessionSummary(raw: unknown): SessionSummary | null {
  if (!isRecord(raw) || typeof raw.sessionId !== 'string' || raw.sessionId === '') return null

  const numericUpdatedAt = Number(raw.updatedAt)
  const summary: SessionSummary = {
    sessionId: raw.sessionId,
    updatedAt: Number.isFinite(numericUpdatedAt) ? numericUpdatedAt : 0,
    running: raw.running === true || raw.status === 'running',
    blank: raw.blank === true,
  }

  if (typeof raw.cwd === 'string' && raw.cwd !== '') summary.cwd = raw.cwd
  if (typeof raw.agentPreset === 'string' && raw.agentPreset !== '') {
    summary.agentPreset = raw.agentPreset
  }
  if (typeof raw.title === 'string') summary.title = raw.title
  if (typeof raw.name === 'string') summary.name = raw.name
  if (isRecord(raw.projections)) summary.projections = raw.projections
  return summary
}

/** 校验并归一化 Host 返回的会话列表载荷，过滤无效记录后按最近更新时间倒序排列。 */
export function parseSessionList(value: unknown): SessionListResult {
  if (!isRecord(value) || !Array.isArray(value.items)) return { items: [] }

  const items: SessionSummary[] = []
  for (const rawItem of value.items) {
    const parsed = parseSessionSummary(rawItem)
    if (parsed !== null) items.push(parsed)
  }
  items.sort((left, right) => right.updatedAt - left.updatedAt)
  return { items }
}

/**
 * 按「投影标题 → 显式标题 → 名称 → 空白/未命名兜底」的优先级返回会话标题。
 * 保留非空白标题的原始字符内容，不主动裁剪首尾空格。
 */
export function sessionTitle(session: SessionSummary): string {
  const projectedTitle = session.projections?.values?.title
  if (typeof projectedTitle === 'string' && projectedTitle.trim() !== '') return projectedTitle
  if (session.title !== undefined && session.title.trim() !== '') return session.title
  if (session.name !== undefined && session.name.trim() !== '') return session.name
  return session.blank ? DEFAULT_BLANK_TITLE : DEFAULT_UNTITLED_TITLE
}

/** 判断会话是否仍为未发消息且无自定义标题的空白「新会话」（不占据顶部工作标签栏）。 */
export function isUntitledBlankSession(session: SessionSummary): boolean {
  return session.blank === true && sessionTitle(session) === DEFAULT_BLANK_TITLE
}

/** 将毫秒时间戳格式化为面向中文界面的相对时间短语；无效时间戳返回「最近」。 */
export function relativeTime(value: number, now = Date.now()): string {
  if (!Number.isFinite(value) || value <= 0) return '最近'
  const elapsedSeconds = Math.max(0, Math.round((now - value) / 1_000))
  if (elapsedSeconds < SECONDS_PER_MINUTE) return '刚刚'
  if (elapsedSeconds < SECONDS_PER_HOUR) {
    return `${String(Math.floor(elapsedSeconds / SECONDS_PER_MINUTE))} 分钟前`
  }
  if (elapsedSeconds < SECONDS_PER_DAY) {
    return `${String(Math.floor(elapsedSeconds / SECONDS_PER_HOUR))} 小时前`
  }
  return `${String(Math.floor(elapsedSeconds / SECONDS_PER_DAY))} 天前`
}
