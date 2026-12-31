/**
 * Host 实时控制帧契约与边界收窄解析器。
 *
 * 在主进程事件流桥接、后台推送与 renderer 工作台状态同步间共用：
 * 将原始 Host 事件与 `host/remote-event` 包装帧统一归一为桌面端可信的 `DesktopHostFrame`，
 * 未知或不符合字段白名单的帧返回 null 并交由调用方安全忽略；本模块不持有任何连接或订阅。
 */
import { boundedString, isRecord, type UnknownRecord } from './validation.ts'
import {
  parseDesktopWorkspaceArchiveSnapshot,
  parseDesktopWorkspaceOrderResult,
  parseDesktopWorkspaceView,
  type DesktopWorkspaceView,
} from './workspace-capabilities.ts'

/** Host 实时帧中会话或工作区标识的最大字符长度。 */
export const DESKTOP_HOST_ID_MAX_LENGTH = 512

/** Host 实时帧中工作目录路径的最大字符长度。 */
export const DESKTOP_HOST_PATH_MAX_LENGTH = 8 * 1024

/** Host 实时帧中 Agent 预设名的最大字符长度。 */
export const DESKTOP_HOST_PRESET_MAX_LENGTH = 512

/** Host 实时帧中 Agent 错误消息的最大字符长度。 */
export const DESKTOP_HOST_ERROR_MAX_LENGTH = 64 * 1024

/** 面向桌面端消费的标准化 Host 实时事件帧联合类型。 */
export type DesktopHostFrame =
  | {
      readonly type: 'host/settings-updated'
      readonly namespace: string
      readonly revision: number
    }
  | {
      readonly type: 'host/model-adapters-updated'
    }
  | {
      readonly type: 'host/credential-updated'
      readonly reference: string
    }
  | {
      readonly type: 'host/goal-activation-changed'
      readonly sessionId: string
    }
  | {
      readonly type: 'host/session-status'
      readonly sessionId: string
      readonly running: boolean
    }
  | {
      readonly type: 'host/session-added'
      readonly sessionId: string
      readonly blank: boolean
      readonly parentSessionId?: string
      readonly origin?: 'subagent'
      readonly cwd?: string
      readonly agentPreset?: string
    }
  | {
      readonly type: 'host/session-removed'
      readonly sessionId: string
    }
  | {
      readonly type: 'host/agent-error'
      readonly sessionId: string
      readonly message: string
    }
  | {
      readonly type: 'host/commands-changed'
    }
  | {
      readonly type: 'host/agent-preset-selected'
      readonly sessionId: string
      readonly agentPreset: string
    }
  | {
      readonly type: 'host/archived-sessions-changed'
      readonly archivedSessionIds: readonly string[]
    }
  | {
      readonly type: 'host/workspace-changed'
      readonly workspace: DesktopWorkspaceView
    }
  | {
      readonly type: 'host/workspace-removed'
      readonly workspaceId: string
    }
  | {
      readonly type: 'host/workspace-order-changed'
      readonly workspaceIds: readonly string[]
    }

const MAX_SHORT_KEY_LENGTH = 160
const CREDENTIAL_REFERENCE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

function hasOnlyKeys(record: UnknownRecord, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed)
  return Object.keys(record).every(key => allowedSet.has(key))
}

function readOptionalBoundedString(
  record: UnknownRecord,
  key: string,
  maxLength: number,
): string | null | undefined {
  if (!Object.hasOwn(record, key)) return undefined
  return boundedString(record[key], maxLength)
}

function parseSessionAddedFields(
  record: UnknownRecord,
  includeAgentPreset: boolean,
): DesktopHostFrame | null {
  const sessionId = boundedString(record.sessionId, DESKTOP_HOST_ID_MAX_LENGTH)
  if (sessionId === null || typeof record.blank !== 'boolean') return null
  const parentSessionId = readOptionalBoundedString(
    record,
    'parentSessionId',
    DESKTOP_HOST_ID_MAX_LENGTH,
  )
  const cwd = readOptionalBoundedString(record, 'cwd', DESKTOP_HOST_PATH_MAX_LENGTH)
  const agentPreset = includeAgentPreset
    ? readOptionalBoundedString(record, 'agentPreset', DESKTOP_HOST_PRESET_MAX_LENGTH)
    : undefined
  if (parentSessionId === null || cwd === null || agentPreset === null) return null
  if (Object.hasOwn(record, 'origin') && record.origin !== 'subagent') return null
  return {
    type: 'host/session-added',
    sessionId,
    blank: record.blank,
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(record.origin === 'subagent' ? { origin: 'subagent' as const } : {}),
    ...(cwd === undefined ? {} : { cwd }),
    ...(agentPreset === undefined ? {} : { agentPreset }),
  }
}

function parseControlAndSettingsFrame(input: UnknownRecord): DesktopHostFrame | null {
  if (input.type === 'host/settings-updated') {
    const namespace = boundedString(input.namespace, MAX_SHORT_KEY_LENGTH)
    if (
      namespace === null ||
      typeof input.revision !== 'number' ||
      !Number.isSafeInteger(input.revision) ||
      input.revision < 0 ||
      !hasOnlyKeys(input, ['type', 'namespace', 'revision'])
    ) {
      return null
    }
    return { type: 'host/settings-updated', namespace, revision: input.revision }
  }
  if (input.type === 'host/model-adapters-updated') {
    return Object.keys(input).length === 1 ? { type: 'host/model-adapters-updated' } : null
  }
  if (input.type === 'host/credential-updated') {
    const reference = boundedString(input.reference, MAX_SHORT_KEY_LENGTH)
    if (
      reference === null ||
      !CREDENTIAL_REFERENCE_PATTERN.test(reference) ||
      !hasOnlyKeys(input, ['type', 'reference'])
    ) {
      return null
    }
    return { type: 'host/credential-updated', reference }
  }
  if (input.type === 'host/goal-activation-changed') {
    const sessionId = boundedString(input.sessionId, DESKTOP_HOST_ID_MAX_LENGTH)
    if (sessionId === null || !hasOnlyKeys(input, ['type', 'sessionId'])) return null
    return { type: 'host/goal-activation-changed', sessionId }
  }
  if (input.type === 'host/commands-changed') {
    return Object.keys(input).length === 1 ? { type: 'host/commands-changed' } : null
  }
  if (input.type === 'host/agent-preset-selected') {
    const sessionId = boundedString(input.sessionId, DESKTOP_HOST_ID_MAX_LENGTH)
    const agentPreset = boundedString(input.agentPreset, DESKTOP_HOST_PRESET_MAX_LENGTH)
    if (
      sessionId === null ||
      agentPreset === null ||
      !hasOnlyKeys(input, ['type', 'sessionId', 'agentPreset'])
    ) {
      return null
    }
    return { type: 'host/agent-preset-selected', sessionId, agentPreset }
  }
  return null
}

function parseWorkspaceFrame(input: UnknownRecord): DesktopHostFrame | null {
  if (input.type === 'host/archived-sessions-changed') {
    try {
      return {
        type: 'host/archived-sessions-changed',
        ...parseDesktopWorkspaceArchiveSnapshot(input),
      }
    } catch {
      return null
    }
  }
  if (input.type === 'host/workspace-changed') {
    if (!hasOnlyKeys(input, ['type', 'workspace'])) return null
    try {
      return {
        type: 'host/workspace-changed',
        workspace: parseDesktopWorkspaceView(input.workspace),
      }
    } catch {
      return null
    }
  }
  if (input.type === 'host/workspace-removed') {
    const workspaceId = boundedString(input.workspaceId, DESKTOP_HOST_ID_MAX_LENGTH)
    if (workspaceId === null || !hasOnlyKeys(input, ['type', 'workspaceId'])) return null
    return { type: 'host/workspace-removed', workspaceId }
  }
  if (input.type === 'host/workspace-order-changed') {
    if (!hasOnlyKeys(input, ['type', 'workspaceIds'])) return null
    try {
      const order = parseDesktopWorkspaceOrderResult({ workspaceIds: input.workspaceIds })
      return { type: 'host/workspace-order-changed', workspaceIds: order.workspaceIds }
    } catch {
      return null
    }
  }
  return null
}

function isValidGoalActivationPayload(goal: unknown): boolean {
  if (goal === undefined) return true
  if (!isRecord(goal)) return false
  if (boundedString(goal.id, DESKTOP_HOST_ID_MAX_LENGTH) === null) return false
  if (
    typeof goal.revision !== 'number' ||
    !Number.isSafeInteger(goal.revision) ||
    goal.revision < 1
  ) {
    return false
  }
  return goal.activation === 'armed' || goal.activation === 'disarmed'
}

function parseRemoteSessionEvent(
  event: unknown,
  args: readonly unknown[],
): DesktopHostFrame | null {
  if (event === 'api-session/added') {
    if (args.length !== 1 || !isRecord(args[0])) return null
    return parseSessionAddedFields(args[0], false)
  }
  if (event === 'api-session/removed') {
    if (args.length !== 1) return null
    const sessionId = boundedString(args[0], DESKTOP_HOST_ID_MAX_LENGTH)
    return sessionId === null ? null : { type: 'host/session-removed', sessionId }
  }
  if (event === 'api-session/status') {
    if (args.length !== 2 || typeof args[1] !== 'boolean') return null
    const sessionId = boundedString(args[0], DESKTOP_HOST_ID_MAX_LENGTH)
    return sessionId === null ? null : { type: 'host/session-status', sessionId, running: args[1] }
  }
  if (event === 'api-session/error') {
    if (args.length !== 2) return null
    const sessionId = boundedString(args[0], DESKTOP_HOST_ID_MAX_LENGTH)
    const message = boundedString(args[1], DESKTOP_HOST_ERROR_MAX_LENGTH)
    return sessionId === null || message === null
      ? null
      : { type: 'host/agent-error', sessionId, message }
  }
  return null
}

function parseRemoteEventFrame(input: UnknownRecord): DesktopHostFrame | null {
  if (!Array.isArray(input.args)) return null
  const { event, args } = input
  if (event === 'settings/document-updated' && args.length === 2) {
    return parseControlAndSettingsFrame({
      type: 'host/settings-updated',
      namespace: args[0],
      revision: args[1],
    })
  }
  if (event === 'llm/adapters-updated' && args.length === 0) {
    return { type: 'host/model-adapters-updated' }
  }
  if (event === 'credentials/reference-updated' && args.length === 1) {
    return parseControlAndSettingsFrame({ type: 'host/credential-updated', reference: args[0] })
  }
  if (event === 'goal/activation-changed' && args.length === 1 && isRecord(args[0])) {
    if (!isValidGoalActivationPayload(args[0].goal)) return null
    return parseControlAndSettingsFrame({
      type: 'host/goal-activation-changed',
      sessionId: args[0].sessionId,
    })
  }
  if (event === 'commands/change') {
    return args.length === 0 ? { type: 'host/commands-changed' } : null
  }
  if (event === 'agent-preset/selected' && args.length === 2) {
    return parseControlAndSettingsFrame({
      type: 'host/agent-preset-selected',
      sessionId: args[0],
      agentPreset: args[1],
    })
  }
  return parseRemoteSessionEvent(event, args)
}

function parseDirectSessionFrame(input: UnknownRecord): DesktopHostFrame | null {
  const sessionId = boundedString(input.sessionId, DESKTOP_HOST_ID_MAX_LENGTH)
  if (sessionId === null) return null
  if (input.type === 'host/session-status') {
    return typeof input.running === 'boolean'
      ? { type: 'host/session-status', sessionId, running: input.running }
      : null
  }
  if (input.type === 'host/session-added') {
    return parseSessionAddedFields(input, true)
  }
  if (input.type === 'host/session-removed') {
    return { type: 'host/session-removed', sessionId }
  }
  if (input.type === 'host/agent-error') {
    const message = boundedString(input.message, DESKTOP_HOST_ERROR_MAX_LENGTH)
    return message === null ? null : { type: 'host/agent-error', sessionId, message }
  }
  return null
}

/**
 * 将原始 Host 实时事件帧收窄为桌面端可信状态帧；未知或格式不合规的帧返回 null 并由调用方忽略。
 */
export function parseDesktopHostFrame(input: unknown): DesktopHostFrame | null {
  if (!isRecord(input) || typeof input.type !== 'string') return null
  if (input.type === 'host/remote-event') return parseRemoteEventFrame(input)
  return (
    parseControlAndSettingsFrame(input) ??
    parseWorkspaceFrame(input) ??
    parseDirectSessionFrame(input)
  )
}
