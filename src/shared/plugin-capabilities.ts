/**
 * 插件目标循环（Goal）与子智能体（Subagent）能力边界解析器。
 *
 * 在主进程、后台与 renderer 之间共享，用于校验插件返回的不可信目标与子智能体目录载荷。
 * 本模块为无状态类型契约与纯解析函数，不持有运行时资源。
 */
import { isRecord, type UnknownRecord } from './validation.ts'

/** 目标循环的最小引用标识与修订号。 */
export interface DesktopGoalRef {
  readonly id: string
  readonly revision: number
}

/** 目标循环完整状态快照。 */
export interface DesktopGoal extends DesktopGoalRef {
  readonly objective: string
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
  readonly activation: 'armed' | 'disarmed'
  readonly maxGoalRounds: number
  readonly roundsStarted: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly blockedReason?: { readonly code: string; readonly message: string }
}

/** 子智能体目录单项：正常子会话条目或诊断降级条目。 */
export type DesktopSubagent =
  | {
      readonly kind: 'child'
      readonly id: string
      readonly activity: 'running' | 'inactive'
      readonly hasChildren: boolean
      readonly mode: 'one-shot' | 'continuable' | 'external'
      readonly label?: string
    }
  | {
      readonly kind: 'diagnostic'
      readonly id: string
      readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    }

/** 当前会话关联的子智能体目录及父会话可用状态。 */
export interface DesktopSubagentCatalog {
  readonly entries: readonly DesktopSubagent[]
  readonly parentAvailable: boolean
}

const MAX_OBJECTIVE_LENGTH = 16 * 1024
const MAX_SUBAGENT_ENTRIES = 256
const GOAL_PHASES: ReadonlySet<string> = new Set(['active', 'paused', 'blocked', 'complete'])
const DIAGNOSTIC_REASONS: ReadonlySet<string> = new Set(['corrupt', 'unsupported', 'unavailable'])
const SUBAGENT_MODES: ReadonlySet<string> = new Set(['one-shot', 'continuable', 'external'])

function requireRecord(value: unknown): UnknownRecord {
  if (!isRecord(value)) {
    throw new Error('DSH 插件返回了无效的数据结构')
  }
  return value
}

function requireText(value: unknown, maxLength = 512): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > maxLength ||
    value.includes('\0')
  ) {
    throw new Error('DSH 插件返回了无效的文本字段')
  }
  return value
}

function requireInteger(value: unknown, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error('DSH 插件返回了无效的数字字段')
  }
  return value
}

function parseSubagentEntry(raw: unknown): DesktopSubagent {
  const item = requireRecord(raw)
  const id = requireText(item.id)
  if (item.kind === 'diagnostic') {
    if (typeof item.reason !== 'string' || !DIAGNOSTIC_REASONS.has(item.reason)) {
      throw new Error('DSH 子智能体条目无效')
    }
    return {
      kind: 'diagnostic',
      id,
      reason: item.reason as 'corrupt' | 'unsupported' | 'unavailable',
    }
  }
  if (
    item.kind !== 'child' ||
    (item.activity !== 'running' && item.activity !== 'inactive') ||
    typeof item.mode !== 'string' ||
    !SUBAGENT_MODES.has(item.mode) ||
    typeof item.hasChildren !== 'boolean'
  ) {
    throw new Error('DSH 子智能体条目无效')
  }
  const mode = item.mode as 'one-shot' | 'continuable' | 'external'
  // 可续接子智能体必须具备可读标签，单次与外部子智能体允许省略标签。
  const label =
    item.label === undefined && mode !== 'continuable' ? undefined : requireText(item.label, 1024)
  return {
    kind: 'child',
    id,
    activity: item.activity,
    hasChildren: item.hasChildren,
    mode,
    ...(label === undefined ? {} : { label }),
  }
}

/**
 * 解析目标引用（标识与正整数修订号）。
 * @throws 输入结构、标识或修订号不合法时抛出中文错误。
 */
export function parseDesktopGoalRef(value: unknown): DesktopGoalRef {
  const record = requireRecord(value)
  return {
    id: requireText(record.id),
    revision: requireInteger(record.revision, 1),
  }
}

/**
 * 解析目标循环状态快照；输入为 null 或 undefined 时返回 null。
 * @throws 目标阶段、激活态、阻塞原因一致性或计数字段不合法时抛出中文错误。
 */
export function parseDesktopGoal(value: unknown): DesktopGoal | null {
  if (value === undefined || value === null) return null
  const record = requireRecord(value)
  if (typeof record.phase !== 'string' || !GOAL_PHASES.has(record.phase)) {
    throw new Error('DSH 目标阶段无效')
  }
  if (record.activation !== 'armed' && record.activation !== 'disarmed') {
    throw new Error('DSH 目标激活状态无效')
  }
  const blocked =
    record.blockedReason === undefined ? undefined : requireRecord(record.blockedReason)
  if ((record.phase === 'blocked') !== (blocked !== undefined)) {
    throw new Error('DSH 目标阻塞原因无效')
  }
  const ref = parseDesktopGoalRef(record)
  return {
    ...ref,
    objective: requireText(record.objective, MAX_OBJECTIVE_LENGTH),
    phase: record.phase as DesktopGoal['phase'],
    activation: record.activation,
    maxGoalRounds: requireInteger(record.maxGoalRounds, 1),
    roundsStarted: requireInteger(record.roundsStarted),
    createdAt: requireInteger(record.createdAt),
    updatedAt: requireInteger(record.updatedAt),
    ...(blocked === undefined
      ? {}
      : {
          blockedReason: {
            code: requireText(blocked.code, 160),
            message: requireText(blocked.message, 4096),
          },
        }),
  }
}

/**
 * 解析子智能体目录，强制上限 256 项并拒绝重复会话标识。
 * @throws 目录结构、单项条目或重复标识校验失败时抛出中文错误。
 */
export function parseDesktopSubagentCatalog(value: unknown): DesktopSubagentCatalog {
  const catalog = requireRecord(value)
  if (
    !Array.isArray(catalog.entries) ||
    catalog.entries.length > MAX_SUBAGENT_ENTRIES ||
    typeof catalog.parentAvailable !== 'boolean'
  ) {
    throw new Error('DSH 子智能体目录无效或超过 256 项')
  }
  const entries = catalog.entries.map(parseSubagentEntry)
  const seenIds = new Set<string>()
  for (const entry of entries) {
    if (seenIds.has(entry.id)) {
      throw new Error('DSH 子智能体目录包含重复会话')
    }
    seenIds.add(entry.id)
  }
  return { entries, parentAvailable: catalog.parentAvailable }
}

/**
 * 解析向子智能体发送提示词后返回的消息回执。
 * @throws 回执对象或 messageId 文本不合法时抛出中文错误。
 */
export function parseDesktopSubagentPromptReceipt(value: unknown): { messageId: string } {
  const record = requireRecord(value)
  return { messageId: requireText(record.messageId) }
}

/**
 * 解析中断子智能体执行的确认回执。
 * @throws 回执未明确返回 `accepted: true` 时抛出中文错误。
 */
export function parseDesktopSubagentInterruptReceipt(value: unknown): { accepted: true } {
  if (requireRecord(value).accepted !== true) {
    throw new Error('DSH 未接受子智能体中断请求')
  }
  return { accepted: true }
}
