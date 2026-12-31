/**
 * 会话读数组与待办投影领域规则：运行于 renderer，负责解析运行核心发布的
 * Token 计费桶、上下文占用、上下文构成估算、耗时/解码速度与待办清单，
 * 并提供统一的紧凑数值和时长格式化方法。纯计算模块，不持有外部资源。
 */
import { asRecord, boundedString } from '../../../shared/validation.ts'

/** 会话累计 Token 用量，由四个互不重叠的计费桶组成。 */
export interface HubTokenUsage {
  /** 未命中缓存的提示词输入。 */
  readonly uncachedInput: number
  /** 命中缓存的提示词输入。 */
  readonly cacheRead: number
  /** 写入缓存的提示词输入。 */
  readonly cacheWrite: number
  /** 提供方返回的输出（含推理）。 */
  readonly output: number
}

/** 下一次请求的上下文窗口占用读数与压缩状态标记。 */
export interface HubContext {
  /** 预计请求占用 Token 数；无读数或等待压缩更新时为 null。 */
  readonly projectedTokens: number | null
  /** 模型声明的上下文窗口上限；未知或非正数时为 null。 */
  readonly window: number | null
  /** 整数占用百分比（允许超过 100）；缺少任一侧读数时为 null。 */
  readonly percent: number | null
  readonly awaitingUsage?: true
  readonly nativeCompaction?: true
}

/** 运行核心估算的上下文构成明细，仅作辅助参考，不能替代提供方锚定的请求占用。 */
export interface HubContextBreakdown {
  readonly systemTokens: number
  readonly toolsTokens: number
  readonly messageTokens: number
}

/** 模型输出解码速度读数。 */
export interface HubSpeed {
  /** 平均输出速率（单位：token/秒）。 */
  readonly tokensPerSecond: number
  /** 参与计算的输出 Token 总数。 */
  readonly outputTokens: number
  /** 参与计算的累计解码耗时（单位：毫秒）。 */
  readonly decodeMs: number
}

/** 会话累计轮次、步骤、耗时与输出速度统计。 */
export interface HubStats {
  readonly turns: number
  readonly steps: number
  readonly llmMs: number
  readonly toolMs: number
  /** 已记录首字延迟的步骤数；为 0 时平均首字延迟无意义。 */
  readonly ttftSteps: number
  readonly ttftMs: number
  readonly speed: HubSpeed | null
}

/** 待办事项的三态执行进度。 */
export type HubTodoStatus = 'pending' | 'in_progress' | 'completed'

/** 单条会话待办任务投影。 */
export interface HubTodo {
  readonly content: string
  readonly status: HubTodoStatus
}

const MAX_TODOS = 200
const MAX_TODO_TEXT = 500
/** 计数字段安全上界；超出该阈值视为投影损坏并按缺失处理。 */
const MAX_TELEMETRY_VALUE = 1e15

function parseSafeCount(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) return null
  return raw >= 0 && raw <= MAX_TELEMETRY_VALUE ? raw : null
}

function parseRoundedMillis(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  if (raw < 0 || raw > MAX_TELEMETRY_VALUE) return null
  return Math.round(raw)
}

function isHubTodoStatus(raw: unknown): raw is HubTodoStatus {
  return raw === 'pending' || raw === 'in_progress' || raw === 'completed'
}

function formatScaledValue(value: number, integerThreshold: number): string {
  if (value >= integerThreshold) return String(Math.round(value))
  return String(Math.round(value * 10) / 10)
}

/** 解析上下文构成估算；任一分段缺失或越界时返回 null。 */
export function parseHubContextBreakdown(value: unknown): HubContextBreakdown | null {
  const source = asRecord(value)
  if (source === null) return null
  const systemTokens = parseSafeCount(source.systemTokens)
  const toolsTokens = parseSafeCount(source.toolsTokens)
  const messageTokens = parseSafeCount(source.messageTokens)
  if (systemTokens === null || toolsTokens === null || messageTokens === null) return null
  return { systemTokens, toolsTokens, messageTokens }
}

/** 返回提示词侧三个计费桶（未缓存输入、缓存读取、缓存写入）的 Token 之和。 */
export function hubBilledInput(usage: HubTokenUsage): number {
  return usage.uncachedInput + usage.cacheRead + usage.cacheWrite
}

/** 返回会话累计 Token 总量（提示词侧三桶加输出）。 */
export function hubTotalTokens(usage: HubTokenUsage): number {
  return hubBilledInput(usage) + usage.output
}

/** 判断用量投影是否包含任意非零读数，避免在无消耗会话中渲染空面板。 */
export function hubHasUsage(usage: HubTokenUsage): boolean {
  return hubTotalTokens(usage) > 0
}

/**
 * 解析会话累计 Token 用量；四个计费桶必须全部合法，缺一即视为整份投影不可用，
 * 防止把半份账单误展成完整读数。
 */
export function parseHubTokenUsage(value: unknown): HubTokenUsage | null {
  const source = asRecord(value)
  if (source === null) return null
  const uncachedInput = parseSafeCount(source.uncachedInputTokens)
  const cacheRead = parseSafeCount(source.cacheReadTokens)
  const cacheWrite = parseSafeCount(source.cacheWriteTokens)
  const output = parseSafeCount(source.outputTokens)
  if (uncachedInput === null || cacheRead === null || cacheWrite === null || output === null) {
    return null
  }
  return { uncachedInput, cacheRead, cacheWrite, output }
}

/**
 * 解析上下文窗口占用投影：等待原生压缩后新用量时显式清零旧读数；
 * 仅当预计占用与正数窗口上限成对存在时才计算整数百分比（超窗不封顶）。
 */
export function parseHubContext(value: unknown): HubContext {
  const source = asRecord(value)
  const rawWindow = parseSafeCount(source?.contextWindow)
  const window = rawWindow !== null && rawWindow > 0 ? rawWindow : null
  const awaitingUsage = source?.awaitingUsage === true
  const projectedTokens = awaitingUsage ? null : parseSafeCount(source?.projectedTokens)
  const percent =
    projectedTokens !== null && window !== null
      ? Math.max(0, Math.round((projectedTokens / window) * 100))
      : null

  return {
    projectedTokens,
    window,
    percent,
    ...(awaitingUsage ? { awaitingUsage: true as const } : {}),
    ...(source?.nativeCompaction === true ? { nativeCompaction: true as const } : {}),
  }
}

/**
 * 解析会话耗时与解码速度统计；任一基础统计字段缺失时返回 null，
 * 且仅在解码时长与解码输出量同时大于 0 时派生输出速率。
 */
export function parseHubStats(value: unknown): HubStats | null {
  const source = asRecord(value)
  if (source === null) return null

  const turns = parseSafeCount(source.turns)
  const steps = parseSafeCount(source.steps)
  const llmMs = parseRoundedMillis(source.llmMs)
  const toolMs = parseRoundedMillis(source.toolMs)
  const ttftMs = parseRoundedMillis(source.ttftMs)
  const ttftSteps = parseSafeCount(source.ttftSteps)
  const decodeMs = parseRoundedMillis(source.decodeMs)
  const decodeTokens = parseSafeCount(source.decodeTokens)

  if (
    turns === null ||
    steps === null ||
    llmMs === null ||
    toolMs === null ||
    ttftMs === null ||
    ttftSteps === null ||
    decodeMs === null ||
    decodeTokens === null
  ) {
    return null
  }

  const speed: HubSpeed | null =
    decodeMs > 0 && decodeTokens > 0
      ? {
          tokensPerSecond: decodeTokens / (decodeMs / 1_000),
          outputTokens: decodeTokens,
          decodeMs,
        }
      : null

  return { turns, steps, llmMs, toolMs, ttftSteps, ttftMs, speed }
}

/** 解析整表替换的待办任务快照，过滤非法结构、空文本与未知状态并截断到安全上限。 */
export function parseHubTodos(value: unknown): readonly HubTodo[] {
  if (!Array.isArray(value)) return []
  const items: HubTodo[] = []
  const limit = Math.min(value.length, MAX_TODOS)
  for (let index = 0; index < limit; index += 1) {
    const source = asRecord(value[index])
    if (source === null) continue
    const content = boundedString(source.content, MAX_TODO_TEXT)
    if (content === null || !isHubTodoStatus(source.status)) continue
    items.push({ content, status: source.status })
  }
  return items
}

/**
 * 计算提示词缓存命中率（0–100 整数）；提示词侧三桶之和为 0 时无分母，返回 null。
 */
export function hubCacheHitPercent(usage: HubTokenUsage): number | null {
  const promptTokens = hubBilledInput(usage)
  if (promptTokens <= 0) return null
  return Math.round((usage.cacheRead / promptTokens) * 100)
}

/** 以紧凑缩写格式输出 Token 数量（例如 `517`、`12.2K`、`1.2M`）。 */
export function formatHubTokens(value: number): string {
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return `${formatScaledValue(value / 1_000, 100)}K`
  return `${formatScaledValue(value / 1_000_000, 100)}M`
}

/** 按中文区域千分位输出精确 Token 计数，不进行四舍五入。 */
export function formatHubExactTokens(value: number): string {
  return value.toLocaleString('zh-CN')
}

/** 格式化输出解码速度：低于 10 保留一位小数，其余取整；无读数时返回 `—`。 */
export function formatHubSpeed(tokensPerSecond: number | null): string {
  if (tokensPerSecond === null) return '—'
  return `${formatScaledValue(tokensPerSecond, 10)} tok/s`
}

/** 将毫秒耗时格式化为紧凑文本：不足 60 秒按秒保留一位小数，否则按分秒展示。 */
export function formatHubDuration(ms: number): string {
  const seconds = ms / 1_000
  if (seconds < 60) return `${String(Math.round(seconds * 10) / 10)}s`
  const roundedSeconds = Math.round(seconds)
  const minutes = Math.floor(roundedSeconds / 60)
  const remainderSeconds = roundedSeconds % 60
  return `${String(minutes)}m${String(remainderSeconds)}s`
}

/** 生成待办进度摘要，仅拼接数量大于 0 的状态分段。 */
export function hubTodoProgress(todos: readonly HubTodo[]): string {
  let completed = 0
  let inProgress = 0
  let pending = 0
  for (const todo of todos) {
    if (todo.status === 'completed') completed += 1
    else if (todo.status === 'in_progress') inProgress += 1
    else pending += 1
  }

  const segments: string[] = []
  if (completed > 0) segments.push(`已完成 ${String(completed)}`)
  if (inProgress > 0) segments.push(`进行中 ${String(inProgress)}`)
  if (pending > 0) segments.push(`待处理 ${String(pending)}`)
  return segments.join(' · ')
}
