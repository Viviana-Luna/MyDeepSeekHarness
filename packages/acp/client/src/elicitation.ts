/**
 * ACP `elicitation/create` 表单解析、响应编码与挂起队列：
 * 将外部 ACP 引擎（如 Antigravity `ask_question` 或其他标准 ACP 代理）发出的结构化表单提问
 * 映射为统一 `AcpUserInteractionRequest`，并在用户提交或取消后回传标准 `{ action, content }` 响应。
 * 运行在后台 Runtime；由 `LiveAcpSessionClient` 持有并在取消轮次或关闭会话时统一清理。
 */
import { randomUUID } from 'node:crypto'
import type {
  AcpInteractionAnswerItem,
  AcpInteractionOption,
  AcpInteractionQuestion,
  AcpSessionEvent,
  AcpUserInteractionRequest,
} from '../types.d.ts'

type PrimitiveSchemaValue = string | number | boolean

interface ParsedOptionMapping {
  readonly option: AcpInteractionOption
  readonly token: string
  readonly rawValue: PrimitiveSchemaValue
}

interface ParsedElicitationField {
  readonly id: string
  readonly kind: 'single-choice' | 'multi-choice' | 'boolean' | 'text' | 'number' | 'integer'
  readonly otherFieldKey: string | null
  readonly optionValues: ReadonlyMap<string, PrimitiveSchemaValue>
}

/** 解析后的单条 ACP 表单提问及其回填映射元信息。 */
export interface ParsedElicitationRequest {
  readonly view: AcpUserInteractionRequest
  readonly fields: readonly ParsedElicitationField[]
}

const MAX_ELICITATION_FIELDS = 32
const MAX_ELICITATION_OPTIONS = 32

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

function isPrimitive(value: unknown): value is PrimitiveSchemaValue {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function extractSchemaVariants(schema: Record<string, unknown>): readonly unknown[] | null {
  if (Array.isArray(schema.oneOf)) return schema.oneOf
  if (Array.isArray(schema.anyOf)) return schema.anyOf
  return null
}

function parseChoiceList(schema: Record<string, unknown>): ParsedOptionMapping[] {
  const result: ParsedOptionMapping[] = []
  const variants = extractSchemaVariants(schema)
  if (variants) {
    for (const item of variants) {
      if (!isRecord(item) || !isPrimitive(item.const)) continue
      const token = String(item.const)
      const label = readString(item, 'title', 'label') ?? token
      result.push({
        option: {
          label,
          value: token,
          description: readString(item, 'description'),
        },
        token,
        rawValue: item.const,
      })
      if (result.length >= MAX_ELICITATION_OPTIONS) break
    }
    return result
  }
  if (!Array.isArray(schema.enum)) return result
  const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : []
  for (let index = 0; index < schema.enum.length; index += 1) {
    const raw = schema.enum[index]
    if (!isPrimitive(raw)) continue
    const token = String(raw)
    const rawName = enumNames[index]
    const label = typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : token
    result.push({
      option: { label, value: token, description: null },
      token,
      rawValue: raw,
    })
    if (result.length >= MAX_ELICITATION_OPTIONS) break
  }
  return result
}

function isPlainStringProperty(schema: unknown): schema is Record<string, unknown> {
  if (!isRecord(schema)) return false
  if (schema.type !== undefined && schema.type !== 'string') return false
  return parseChoiceList(schema).length === 0
}

function buildValueLookup(
  mappings: readonly ParsedOptionMapping[],
): Map<string, PrimitiveSchemaValue> {
  const map = new Map<string, PrimitiveSchemaValue>()
  for (const item of mappings) {
    map.set(item.token, item.rawValue)
    if (!map.has(item.option.label)) map.set(item.option.label, item.rawValue)
  }
  return map
}

function resolveInputKind(rawType: unknown): 'text' | 'number' | 'integer' {
  if (rawType === 'integer') return 'integer'
  if (rawType === 'number') return 'number'
  return 'text'
}

function buildChoiceProperty(input: {
  readonly key: string
  readonly title: string
  readonly detail: string | null
  readonly multiSelect: boolean
  readonly mappings: readonly ParsedOptionMapping[]
  readonly otherFieldKey: string | null
  readonly otherPlaceholder: string | null
  readonly required: boolean
}): { readonly question: AcpInteractionQuestion; readonly field: ParsedElicitationField } {
  const { key, title, detail, multiSelect, mappings, otherFieldKey, otherPlaceholder, required } =
    input
  return {
    question: {
      id: key,
      header: '',
      question: title,
      detail,
      multiSelect,
      options: mappings.map(item => item.option),
      allowCustomText: otherFieldKey !== null,
      customPlaceholder: otherPlaceholder,
      required,
    },
    field: {
      id: key,
      kind: multiSelect ? 'multi-choice' : 'single-choice',
      otherFieldKey,
      optionValues: buildValueLookup(mappings),
    },
  }
}

function buildBooleanProperty(
  key: string,
  title: string,
  detail: string | null,
  required: boolean,
): { readonly question: AcpInteractionQuestion; readonly field: ParsedElicitationField } {
  return {
    question: {
      id: key,
      header: '',
      question: title,
      detail,
      multiSelect: false,
      options: [
        { label: '是', value: 'true', description: null },
        { label: '否', value: 'false', description: null },
      ],
      allowCustomText: false,
      required,
    },
    field: {
      id: key,
      kind: 'boolean',
      otherFieldKey: null,
      optionValues: new Map<string, PrimitiveSchemaValue>([
        ['true', true],
        ['是', true],
        ['false', false],
        ['否', false],
      ]),
    },
  }
}

function buildTextProperty(input: {
  readonly key: string
  readonly title: string
  readonly detail: string | null
  readonly kind: 'text' | 'number' | 'integer'
  readonly required: boolean
}): { readonly question: AcpInteractionQuestion; readonly field: ParsedElicitationField } {
  const { key, title, detail, kind, required } = input
  return {
    question: {
      id: key,
      header: '',
      question: title,
      detail,
      multiSelect: false,
      options: [],
      allowCustomText: true,
      customPlaceholder: detail ?? `请输入${title}`,
      inputKind: kind,
      required,
    },
    field: {
      id: key,
      kind,
      otherFieldKey: null,
      optionValues: new Map(),
    },
  }
}

function parseSingleProperty(input: {
  readonly key: string
  readonly schema: Record<string, unknown>
  readonly otherSchema: Record<string, unknown> | null
  readonly required: boolean
}): { readonly question: AcpInteractionQuestion; readonly field: ParsedElicitationField } {
  const { key, schema, otherSchema, required } = input
  const title = readString(schema, 'title') ?? key
  const detail = readString(schema, 'description')
  const otherPlaceholder = otherSchema
    ? (readString(otherSchema, 'description') ?? '输入其他回答')
    : null
  const otherFieldKey = otherSchema ? `${key}_other` : null

  if (schema.type === 'array' && isRecord(schema.items)) {
    const mappings = parseChoiceList(schema.items)
    if (mappings.length > 0) {
      return buildChoiceProperty({
        key,
        title,
        detail,
        multiSelect: true,
        mappings,
        otherFieldKey,
        otherPlaceholder,
        required,
      })
    }
  }
  const singleMappings = parseChoiceList(schema)
  if (singleMappings.length > 0) {
    return buildChoiceProperty({
      key,
      title,
      detail,
      multiSelect: false,
      mappings: singleMappings,
      otherFieldKey,
      otherPlaceholder,
      required,
    })
  }
  if (schema.type === 'boolean') return buildBooleanProperty(key, title, detail, required)
  return buildTextProperty({ key, title, detail, kind: resolveInputKind(schema.type), required })
}

function readRequestedSchema(params: Record<string, unknown>): Record<string, unknown> | null {
  if (isRecord(params.requestedSchema)) return params.requestedSchema
  if (isRecord(params.requested_schema)) return params.requested_schema
  return null
}

/**
 * 解析 ACP 服务端发来的 `elicitation/create` 表单请求；
 * 仅接受 `form` 模式（缺省按 `form` 处理），非表单模式返回 `null` 由调用方拒绝。
 */
export function parseElicitationRequest(
  interactionId: string,
  params: unknown,
): ParsedElicitationRequest | null {
  if (!isRecord(params)) return null
  const mode = readString(params, 'mode')
  if (mode !== null && mode !== 'form') return null
  const message = readString(params, 'message')
  const rawSchema = readRequestedSchema(params)
  const properties = rawSchema && isRecord(rawSchema.properties) ? rawSchema.properties : {}
  const requiredSet = new Set<string>(
    rawSchema && Array.isArray(rawSchema.required)
      ? rawSchema.required.filter((item): item is string => typeof item === 'string')
      : [],
  )

  const consumedOtherKeys = new Set<string>()
  const entries = Object.entries(properties)
  for (const [key, rawProp] of entries) {
    if (!isRecord(rawProp)) continue
    const isChoice =
      parseChoiceList(rawProp).length > 0 ||
      (rawProp.type === 'array' &&
        isRecord(rawProp.items) &&
        parseChoiceList(rawProp.items).length > 0)
    const otherKey = `${key}_other`
    if (
      isChoice &&
      Object.hasOwn(properties, otherKey) &&
      isPlainStringProperty(properties[otherKey])
    ) {
      consumedOtherKeys.add(otherKey)
    }
  }

  const questions: AcpInteractionQuestion[] = []
  const fields: ParsedElicitationField[] = []
  for (const [key, rawProp] of entries) {
    if (consumedOtherKeys.has(key) || !isRecord(rawProp)) continue
    const otherKey = `${key}_other`
    const otherSchema = consumedOtherKeys.has(otherKey)
      ? (properties[otherKey] as Record<string, unknown>)
      : null
    const parsed = parseSingleProperty({
      key,
      schema: rawProp,
      otherSchema,
      required: requiredSet.has(key),
    })
    questions.push(parsed.question)
    fields.push(parsed.field)
    if (questions.length >= MAX_ELICITATION_FIELDS) break
  }

  if (questions.length === 0) {
    questions.push({
      id: '__confirm__',
      header: '',
      question: message ?? '代理请求确认操作',
      detail: null,
      multiSelect: false,
      options: [{ label: '确认继续', value: 'confirm', description: null }],
      allowCustomText: false,
      required: false,
    })
  }

  return {
    view: {
      interactionId,
      source: 'acp-elicitation',
      message,
      questions,
      createdAt: Date.now(),
    },
    fields,
  }
}

/** 将前端提交的回答数组编码为标准 ACP `elicitation/create` 响应（`accept` / `cancel`）。 */
export function buildElicitationResponse(
  parsed: ParsedElicitationRequest,
  cancelled: boolean,
  answers: readonly AcpInteractionAnswerItem[],
): Record<string, unknown> {
  if (cancelled) return { action: 'cancel' }
  const answerById = new Map(answers.map(item => [item.id, item]))
  const content: Record<string, unknown> = {}

  for (const field of parsed.fields) {
    const answer = answerById.get(field.id)
    if (!answer) continue
    const customText = answer.customText?.trim() ?? ''
    if (field.kind === 'single-choice') {
      const picked = answer.selected[0]
      if (picked !== undefined) {
        const mapped = field.optionValues.get(picked)
        if (mapped !== undefined) content[field.id] = mapped
      }
      if (field.otherFieldKey && customText) content[field.otherFieldKey] = customText
      continue
    }
    if (field.kind === 'multi-choice') {
      const mappedList: PrimitiveSchemaValue[] = []
      for (const picked of answer.selected) {
        const mapped = field.optionValues.get(picked)
        if (mapped !== undefined) mappedList.push(mapped)
      }
      if (mappedList.length > 0) content[field.id] = mappedList
      if (field.otherFieldKey && customText) content[field.otherFieldKey] = customText
      continue
    }
    if (field.kind === 'boolean') {
      const picked = answer.selected[0]
      const mapped = picked === undefined ? undefined : field.optionValues.get(picked)
      if (typeof mapped === 'boolean') content[field.id] = mapped
      continue
    }
    if (!customText) continue
    if (field.kind === 'number' || field.kind === 'integer') {
      const numeric = Number(customText)
      if (Number.isFinite(numeric)) {
        content[field.id] = field.kind === 'integer' ? Math.trunc(numeric) : numeric
      }
      continue
    }
    content[field.id] = customText
  }

  return { action: 'accept', content }
}

interface PendingElicitationEntry {
  readonly parsed: ParsedElicitationRequest
  resolve(response: Record<string, unknown>): void
  cleanup(): void
}

/** 单会话的 ACP `elicitation/create` 挂起队列：管理结构化选择/表单提问的推送、提交与取消清理。 */
export class AcpElicitationQueue {
  private readonly pending = new Map<string, PendingElicitationEntry>()

  constructor(private readonly emit: (event: AcpSessionEvent) => void) {}

  /** 返回当前挂起的全部 ACP 提问卡片不可变副本。 */
  snapshot(): AcpUserInteractionRequest[] {
    return Array.from(this.pending.values(), item => structuredClone(item.parsed.view))
  }

  /** 答复指定提问卡片；若已过期或不存在返回 `false`。 */
  respond(
    interactionId: string,
    cancelled: boolean,
    answers: readonly AcpInteractionAnswerItem[],
  ): boolean {
    const entry = this.pending.get(interactionId)
    if (!entry) return false
    this.pending.delete(interactionId)
    entry.cleanup()
    this.emit({ type: 'interaction-resolved', interactionId })
    entry.resolve(buildElicitationResponse(entry.parsed, cancelled, answers))
    return true
  }

  /** 批量取消全部在途提问卡片，避免中止轮次或关闭会话后服务端永久挂起。 */
  cancelAll(): void {
    for (const [interactionId, entry] of this.pending) {
      entry.cleanup()
      this.pending.delete(interactionId)
      this.emit({ type: 'interaction-resolved', interactionId })
      entry.resolve({ action: 'cancel' })
    }
  }

  /** 接收一条 ACP `elicitation/create` 反向请求并挂起等待用户在界面作答。 */
  request(input: {
    readonly params: unknown
    readonly signal: AbortSignal
    readonly closed: boolean
  }): Promise<Record<string, unknown>> {
    if (input.closed || input.signal.aborted) {
      return Promise.resolve({ action: 'cancel' })
    }
    const interactionId = randomUUID()
    const parsed = parseElicitationRequest(interactionId, input.params)
    if (!parsed) {
      return Promise.resolve({ action: 'decline' })
    }
    return new Promise(resolve => {
      const onAbort = (): void => {
        const entry = this.pending.get(interactionId)
        if (!entry) return
        this.pending.delete(interactionId)
        entry.cleanup()
        this.emit({ type: 'interaction-resolved', interactionId })
        resolve({ action: 'cancel' })
      }
      const cleanup = (): void => {
        input.signal.removeEventListener('abort', onAbort)
      }
      input.signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(interactionId, { parsed, resolve, cleanup })
      this.emit({ type: 'interaction-added', interaction: structuredClone(parsed.view) })
    })
  }
}
