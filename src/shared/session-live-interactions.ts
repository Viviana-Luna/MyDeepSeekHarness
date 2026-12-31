/**
 * 会话待响应交互（提问与一次性审批）的契约类型与边界解析器。
 *
 * 作为 `src/shared/session-live.ts` 的内部领域拆分模块，供主进程与 renderer 共用；
 * 仅保留受控回答与审批展示所需的字段白名单，剥离敏感内部字段，不持有任何运行时资源。
 */
import { boundedString, isRecord, type UnknownRecord } from './validation.ts'

/** 交互提问中的单个预设选项。 */
export interface DesktopQuestionOption {
  readonly label: string
  readonly description?: string
}

/** 面向用户展示的单道交互提问条目，支持计划审阅意图标记。 */
export interface DesktopQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly DesktopQuestionOption[]
  readonly multiSelect?: boolean
  readonly intent?: {
    readonly kind: 'plan-review'
    readonly approve: string
    readonly callId?: string
  }
}

/** 当前等待用户响应的会话交互请求：问答集或一次性工具执行审批。 */
export type DesktopPendingInteraction =
  | {
      readonly kind: 'question'
      readonly key: string
      readonly questions: readonly DesktopQuestionItem[]
    }
  | {
      readonly kind: 'approval'
      readonly key: string
      readonly approvalId: string
      readonly toolName: string
      readonly callId?: string
      readonly reason?: string
    }

/** 交互请求的权威终态通知。 */
export type DesktopInteractionResolution =
  | {
      readonly kind: 'question'
      readonly key: string
      readonly outcome: 'answered' | 'cancelled'
    }
  | {
      readonly kind: 'approval'
      readonly approvalId: string
      readonly outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
    }

/** 用户对单道提问提交的选项或自定义回答。 */
export interface DesktopQuestionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** renderer 向主进程提交的交互响应载荷。 */
export type DesktopInteractionSubmission =
  | {
      readonly kind: 'question'
      readonly sessionId: string
      readonly key: string
      readonly answers: readonly DesktopQuestionAnswerItem[]
    }
  | {
      readonly kind: 'question-cancel'
      readonly sessionId: string
      readonly key: string
    }
  | {
      readonly kind: 'approval'
      readonly sessionId: string
      readonly key: string
      readonly outcome: 'allowed-once' | 'rejected'
    }

/** 提交交互响应后宿主返回的受理回执。 */
export type DesktopInteractionReceipt =
  | {
      readonly accepted: true
    }
  | {
      readonly accepted: false
      readonly reason: 'not-pending' | 'bad-response' | 'in-flight'
    }

const MAX_INTERACTION_ID_LENGTH = 512
const MAX_OPTION_LABEL_LENGTH = 1_000
const MAX_OPTION_DESCRIPTION_LENGTH = 4_000
const MAX_HEADER_LENGTH = 240
const MAX_QUESTION_LENGTH = 16 * 1024
const MAX_DETAIL_LENGTH = 256 * 1024
const MAX_REASON_LENGTH = 16 * 1024
const MAX_QUESTIONS_PER_REQUEST = 32
const MAX_OPTIONS_PER_QUESTION = 64
const APPROVAL_OUTCOMES: ReadonlySet<string> = new Set([
  'allowed-once',
  'rejected',
  'cancelled',
  'unavailable',
])

function readOptionalBoundedString(value: unknown, maxLength: number): string | null | undefined {
  return value === undefined ? undefined : boundedString(value, maxLength)
}

function parseQuestionOption(value: unknown): DesktopQuestionOption | null {
  if (!isRecord(value)) return null
  const label = boundedString(value.label, MAX_OPTION_LABEL_LENGTH)
  const description = readOptionalBoundedString(value.description, MAX_OPTION_DESCRIPTION_LENGTH)
  if (label === null || description === null) return null
  return {
    label,
    ...(description === undefined ? {} : { description }),
  }
}

function parseQuestionOptionsList(
  raw: unknown,
): readonly DesktopQuestionOption[] | null | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > MAX_OPTIONS_PER_QUESTION) return null
  const parsed: DesktopQuestionOption[] = []
  for (const candidate of raw) {
    const option = parseQuestionOption(candidate)
    if (option === null) return null
    parsed.push(option)
  }
  return parsed
}

function parseQuestionIntent(raw: unknown): DesktopQuestionItem['intent'] | null {
  if (raw === undefined) return undefined
  if (!isRecord(raw) || raw.kind !== 'plan-review') return null
  const approve = boundedString(raw.approve, MAX_OPTION_LABEL_LENGTH)
  const callId = readOptionalBoundedString(raw.callId, MAX_INTERACTION_ID_LENGTH)
  if (approve === null || callId === null) return null
  return {
    kind: 'plan-review',
    approve,
    ...(callId === undefined ? {} : { callId }),
  }
}

function parseQuestionItem(value: unknown): DesktopQuestionItem | null {
  if (!isRecord(value)) return null
  const id = boundedString(value.id, MAX_INTERACTION_ID_LENGTH)
  const question = boundedString(value.question, MAX_QUESTION_LENGTH)
  const header = readOptionalBoundedString(value.header, MAX_HEADER_LENGTH)
  const detail = readOptionalBoundedString(value.detail, MAX_DETAIL_LENGTH)
  if (id === null || question === null || header === null || detail === null) return null

  const options = parseQuestionOptionsList(value.options)
  if (options === null) return null
  if (value.multiSelect !== undefined && typeof value.multiSelect !== 'boolean') return null

  const intent = parseQuestionIntent(value.intent)
  if (intent === null) return null

  return {
    id,
    question,
    ...(header === undefined ? {} : { header }),
    ...(detail === undefined ? {} : { detail }),
    ...(options === undefined ? {} : { options }),
    ...(value.multiSelect === undefined ? {} : { multiSelect: value.multiSelect }),
    ...(intent === undefined ? {} : { intent }),
  }
}

/**
 * 解析来自原始 Mux 请求帧（`question/requested` 或 `approval/requested`）的待响应交互。
 */
export function parseRawPendingInteraction(
  input: UnknownRecord,
  requestRpcId: unknown,
): DesktopPendingInteraction | null {
  const rpcId = boundedString(requestRpcId, MAX_INTERACTION_ID_LENGTH)
  if (rpcId === null) return null

  if (input.type === 'question/requested') {
    if (
      !Array.isArray(input.questions) ||
      input.questions.length === 0 ||
      input.questions.length > MAX_QUESTIONS_PER_REQUEST
    ) {
      return null
    }
    const questions: DesktopQuestionItem[] = []
    for (const candidate of input.questions) {
      const item = parseQuestionItem(candidate)
      if (item === null) return null
      questions.push(item)
    }
    return {
      kind: 'question',
      key: `question:${rpcId}`,
      questions,
    }
  }

  if (input.type !== 'approval/requested') return null
  const approvalId = boundedString(input.approvalId, MAX_INTERACTION_ID_LENGTH)
  const toolName = boundedString(input.toolName, MAX_INTERACTION_ID_LENGTH)
  const callId = readOptionalBoundedString(input.callId, MAX_INTERACTION_ID_LENGTH)
  const reason = readOptionalBoundedString(input.reason, MAX_REASON_LENGTH)
  if (approvalId === null || toolName === null || callId === null || reason === null) return null
  return {
    kind: 'approval',
    key: `approval:${rpcId}`,
    approvalId,
    toolName,
    ...(callId === undefined ? {} : { callId }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * 解析来自原始 Mux 终态帧（`question/resolved` 或 `approval/resolved`）的交互解决结果。
 */
export function parseRawInteractionResolution(
  input: UnknownRecord,
): DesktopInteractionResolution | null {
  if (input.type === 'question/resolved') {
    const rpcId = boundedString(input.questionRpcId, MAX_INTERACTION_ID_LENGTH)
    if (rpcId === null || (input.outcome !== 'answered' && input.outcome !== 'cancelled')) {
      return null
    }
    return {
      kind: 'question',
      key: `question:${rpcId}`,
      outcome: input.outcome,
    }
  }
  if (input.type !== 'approval/resolved') return null
  const approvalId = boundedString(input.approvalId, MAX_INTERACTION_ID_LENGTH)
  if (
    approvalId === null ||
    typeof input.outcome !== 'string' ||
    !APPROVAL_OUTCOMES.has(input.outcome)
  ) {
    return null
  }
  return {
    kind: 'approval',
    approvalId,
    outcome: input.outcome as Extract<
      DesktopInteractionResolution,
      { kind: 'approval' }
    >['outcome'],
  }
}

/**
 * 复核已经过投影包装的待响应交互载荷（用于跨 IPC 边界二次校验）。
 */
export function parseProjectedPendingInteraction(value: unknown): DesktopPendingInteraction | null {
  if (!isRecord(value) || typeof value.key !== 'string') return null
  if (value.kind === 'question' && value.key.startsWith('question:')) {
    return parseRawPendingInteraction(
      { type: 'question/requested', questions: value.questions },
      value.key.slice('question:'.length),
    )
  }
  if (value.kind === 'approval' && value.key.startsWith('approval:')) {
    return parseRawPendingInteraction(
      {
        type: 'approval/requested',
        approvalId: value.approvalId,
        toolName: value.toolName,
        callId: value.callId,
        reason: value.reason,
      },
      value.key.slice('approval:'.length),
    )
  }
  return null
}

/**
 * 复核已经过投影包装的交互解决结果载荷（用于跨 IPC 边界二次校验）。
 */
export function parseProjectedInteractionResolution(
  value: unknown,
): DesktopInteractionResolution | null {
  if (!isRecord(value)) return null
  if (
    value.kind === 'question' &&
    typeof value.key === 'string' &&
    value.key.startsWith('question:')
  ) {
    return parseRawInteractionResolution({
      type: 'question/resolved',
      questionRpcId: value.key.slice('question:'.length),
      outcome: value.outcome,
    })
  }
  if (value.kind === 'approval') {
    return parseRawInteractionResolution({
      type: 'approval/resolved',
      approvalId: value.approvalId,
      outcome: value.outcome,
    })
  }
  return null
}
