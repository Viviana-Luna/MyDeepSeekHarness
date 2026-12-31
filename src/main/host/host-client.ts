/**
 * 主进程访问运行核心 Remote RPC 的传输客户端。
 * 运行在 Electron 主进程；仅负责通过受控传输通道发送白名单产品动作与待用户交互应答，
 * 施加请求/响应字节上限、有界超时与取消信号，不持有长生命周期资源。
 */

import { randomUUID } from 'node:crypto'
import type { DesktopInteractionReceipt } from '../../shared/session-live.ts'
import { isRecord } from '../../shared/validation.ts'
import {
  DSH_HOST_OPERATIONS,
  isPluginOperation,
  OPERATION_CANDIDATES,
  type DshHostOperation,
} from './host-operations.ts'
import { MAX_PROMPT_IMAGE_BYTES, parseEmptyArgument } from './host-payload-validators.ts'
import {
  OPERATION_RESULT_PARSERS,
  parseJoinedAgentPresetRoster,
  parseJoinedModelProviders,
  parseRpcResponse,
  parseSessionAttachmentDataUrl,
} from './host-result-parsers.ts'

export { DSH_HOST_OPERATIONS, type DshHostOperation } from './host-operations.ts'

const DEFAULT_REQUEST_MAX_BYTES = 256 * 1024
const PROMPT_REQUEST_MAX_BYTES = 48 * 1024 * 1024
const DEFAULT_RESPONSE_MAX_BYTES = 8 * 1024 * 1024
const INTERACTION_MAX_BYTES = 512 * 1024
const DEFAULT_RPC_TIMEOUT_MS = 15_000
const IDENTIFIER_MAX_LENGTH = 512

/** 斜杠命令执行（如上下文压缩）允许的最长超时毫秒数（10 分钟）。 */
export const SESSION_COMMAND_EXECUTION_TIMEOUT_MS = 10 * 60 * 1_000

/** 系统原生目录选择对话框允许的最长等待毫秒数（10 分钟）。 */
export const WORKSPACE_DIRECTORY_PICKER_TIMEOUT_MS = 10 * 60 * 1_000

/** 待响应交互提交给 `$events/result` 的结构化结果。 */
export type DshRemoteEventOutcome =
  | {
      readonly kind: 'result'
      readonly value?: unknown
    }
  | {
      readonly kind: 'rejected'
      readonly error: {
        readonly name: string
        readonly message: string
        readonly code?: string
      }
    }

/** `callDshHost` 可选的传输层参数元组（自定义 fetch、认证 Cookie 与取消信号）。 */
export type DshRpcTransportTuple = [fetchImpl?: typeof fetch, cookie?: string, signal?: AbortSignal]

/** `respondDshInteraction` 提交待用户交互回答的具名参数。 */
export interface RespondDshInteractionOptions {
  readonly targetUrl: URL
  readonly clientId: string
  readonly eventId: string
  readonly outcome: DshRemoteEventOutcome
  readonly fetchImpl?: typeof fetch
  readonly cookie?: string
  readonly signal?: AbortSignal
}

interface RpcTransportContext {
  readonly targetUrl: URL
  readonly operation: DshHostOperation
  readonly timeoutMs: number
  readonly fetchImpl: typeof fetch
  readonly cookie?: string
  readonly signal?: AbortSignal
}

interface RawEnvelopeRequest {
  readonly targetUrl: URL
  readonly endpoint: string
  readonly serializedBody: string
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly overflowMessage: string
  readonly invalidJsonMessage: string
  readonly fetchImpl: typeof fetch
  readonly cookie?: string
  readonly signal?: AbortSignal
  readonly mapFetchError?: (error: unknown) => Error
  readonly mapHttpStatus: (status: number) => Error
}

function assertValidOperation(value: unknown): DshHostOperation {
  if (typeof value !== 'string' || !DSH_HOST_OPERATIONS.includes(value as DshHostOperation)) {
    throw new Error('不支持的 MyDSH 运行核心 操作')
  }
  return value as DshHostOperation
}

function assertBoundedRequestObject(value: unknown, maxBytes: number): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('MyDSH 运行核心 请求参数必须是对象')
  const encoded = JSON.stringify(value)
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    throw new Error('MyDSH 运行核心 请求参数超过大小上限')
  }
  return value
}

function resolveTimeoutMs(operation: DshHostOperation): number {
  if (operation === 'executeSessionCommand') return SESSION_COMMAND_EXECUTION_TIMEOUT_MS
  if (operation === 'pickWorkspaceDirectory') return WORKSPACE_DIRECTORY_PICKER_TIMEOUT_MS
  return DEFAULT_RPC_TIMEOUT_MS
}

function createDeadlineSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  if (externalSignal === undefined) return timeoutSignal
  return AbortSignal.any([timeoutSignal, externalSignal])
}

function translatePluginTransportError(error: unknown): Error {
  const abortedOrTimedOut =
    error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
  if (abortedOrTimedOut) {
    return new Error('插件请求已取消或超时；写操作请先刷新状态再重试', { cause: error })
  }
  return new Error('无法访问插件服务，请检查运行核心状态', { cause: error })
}

function mapCommonHttpError(status: number, fallback: string): Error {
  if (status === 401) return new Error('MyDSH 运行核心拒绝未授权请求')
  if (status === 403) return new Error('MyDSH 运行核心 拒绝了当前传输来源')
  return new Error(fallback)
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  overflowMessage: string,
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(overflowMessage)
    }
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(overflowMessage)
  }
  return text
}

async function sendRpcEnvelope(request: RawEnvelopeRequest): Promise<unknown> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (request.cookie !== undefined) headers.cookie = request.cookie

  let response: Response
  try {
    response = await request.fetchImpl(new URL(`/api/${request.endpoint}`, request.targetUrl), {
      method: 'POST',
      headers,
      body: request.serializedBody,
      redirect: 'error',
      signal: createDeadlineSignal(request.timeoutMs, request.signal),
    })
  } catch (error) {
    throw request.mapFetchError === undefined ? error : request.mapFetchError(error)
  }

  if (!response.ok) {
    throw request.mapHttpStatus(response.status)
  }

  const rawText = await readBoundedText(response, request.maxResponseBytes, request.overflowMessage)
  try {
    return JSON.parse(rawText) as unknown
  } catch (error) {
    throw new Error(request.invalidJsonMessage, { cause: error })
  }
}

async function callSingleEndpoint(
  context: RpcTransportContext,
  endpoint: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  const rpcId = randomUUID()
  const pluginOp = isPluginOperation(context.operation)
  const maxResponseBytes =
    context.operation === 'getSessionAttachment'
      ? MAX_PROMPT_IMAGE_BYTES * 2
      : DEFAULT_RESPONSE_MAX_BYTES

  const parsed = await sendRpcEnvelope({
    targetUrl: context.targetUrl,
    endpoint,
    serializedBody: JSON.stringify({
      type: 'client-request',
      rpcId,
      method: endpoint,
      payload,
    }),
    timeoutMs: context.timeoutMs,
    maxResponseBytes,
    overflowMessage: 'MyDSH 运行核心 RPC 响应超过大小上限',
    invalidJsonMessage: 'MyDSH 运行核心 RPC 没有返回 JSON',
    fetchImpl: context.fetchImpl,
    ...(context.cookie === undefined ? {} : { cookie: context.cookie }),
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    ...(pluginOp ? { mapFetchError: translatePluginTransportError } : {}),
    mapHttpStatus: status => {
      if (pluginOp && status === 404) {
        return new Error('当前运行核心未提供此插件接口')
      }
      return mapCommonHttpError(status, `MyDSH 运行核心 传输失败：HTTP ${String(status)}`)
    },
  })

  return parseRpcResponse(parsed, rpcId, context.operation)
}

async function executeCompositeOperation(
  context: RpcTransportContext,
  payload: Record<string, unknown>,
): Promise<{ readonly handled: true; readonly value: unknown } | { readonly handled: false }> {
  if (context.operation === 'listModelProviders') {
    parseEmptyArgument(payload)
    const [configurable, active] = await Promise.all([
      callSingleEndpoint(context, 'llm/listConfigurableProviders', { args: {} }),
      callSingleEndpoint(context, 'llm/listProviders', { args: {} }),
    ])
    return { handled: true, value: parseJoinedModelProviders(configurable, active) }
  }
  if (context.operation === 'listAgentPresets') {
    parseEmptyArgument(payload)
    const [roster, hasDocument] = await Promise.all([
      callSingleEndpoint(context, 'agentPresets/list', { args: {} }),
      callSingleEndpoint(context, 'settings/canOpenAgentPresetDirectory', { args: {} }),
    ])
    return { handled: true, value: parseJoinedAgentPresetRoster(roster, hasDocument) }
  }
  return { handled: false }
}

function normalizeOperationOutput(
  operation: DshHostOperation,
  payload: Record<string, unknown>,
  rawResult: unknown,
): unknown {
  if (operation === 'getSessionAttachment') {
    const attachmentRecord = isRecord(payload.attachment) ? payload.attachment : undefined
    const expectedId = payload.attachmentId ?? attachmentRecord?.attachmentId
    return parseSessionAttachmentDataUrl(rawResult, expectedId)
  }
  const parser = OPERATION_RESULT_PARSERS[operation]
  return parser === undefined ? rawResult : parser(rawResult)
}

/**
 * 通过固定运行核心传输通道执行一项白名单 Remote RPC。
 * renderer 只能选择产品动作，不能控制目标 URL、channel 或底层 endpoint。
 * @throws 动作不在白名单、载荷越界、传输失败或返回结构非法时抛出中文错误。
 */
export async function callDshHost(
  targetUrl: URL,
  operationInput: unknown,
  payloadInput: unknown,
  ...transport: DshRpcTransportTuple
): Promise<unknown> {
  const [fetchImpl = fetch, cookie, signal] = transport
  const operation = assertValidOperation(operationInput)
  const requestMaxBytes =
    operation === 'promptSession' ? PROMPT_REQUEST_MAX_BYTES : DEFAULT_REQUEST_MAX_BYTES
  const payload = assertBoundedRequestObject(payloadInput, requestMaxBytes)

  if (operation === 'listWorkspaces') {
    throw new Error('Workspace 列表必须从公开 workspace/follow 基线读取')
  }

  const context: RpcTransportContext = {
    targetUrl,
    operation,
    timeoutMs: resolveTimeoutMs(operation),
    fetchImpl,
    ...(cookie === undefined ? {} : { cookie }),
    ...(signal === undefined ? {} : { signal }),
  }

  const composite = await executeCompositeOperation(context, payload)
  if (composite.handled) return composite.value

  const candidate = OPERATION_CANDIDATES[operation][0]
  if (candidate === undefined) {
    throw new Error('当前 MyDSH 运行核心 不支持所需能力')
  }

  const rawResult = await callSingleEndpoint(
    context,
    candidate.endpoint,
    candidate.payload(payload),
  )
  return normalizeOperationOutput(operation, payload, rawResult)
}

function isValidCorrelationId(value: string): boolean {
  return value.length > 0 && value.length <= IDENTIFIER_MAX_LENGTH
}

/**
 * 回答一项由 `$events` 发起的待用户交互。
 * 关联标识绑定当前事件流 generation，并且仅通过固定的 `$events/result` 端点提交。
 * @throws 关联标识无效、应答载荷超限或运行核心拒绝时抛出中文错误。
 */
export async function respondDshInteraction(
  options: RespondDshInteractionOptions,
): Promise<DesktopInteractionReceipt> {
  const { targetUrl, clientId, eventId, outcome, fetchImpl = fetch, cookie, signal } = options
  if (!isValidCorrelationId(clientId) || !isValidCorrelationId(eventId)) {
    throw new Error('待响应交互缺少有效的 Remote 关联标识')
  }

  const rpcId = randomUUID()
  const endpoint = '$events/result'
  const serializedBody = JSON.stringify({
    type: 'client-request',
    rpcId,
    method: endpoint,
    payload: { args: { clientId, eventId, outcome } },
  })
  if (Buffer.byteLength(serializedBody, 'utf8') > INTERACTION_MAX_BYTES) {
    throw new Error('待响应交互的回答超过大小上限')
  }

  const parsed = await sendRpcEnvelope({
    targetUrl,
    endpoint,
    serializedBody,
    timeoutMs: DEFAULT_RPC_TIMEOUT_MS,
    maxResponseBytes: INTERACTION_MAX_BYTES,
    overflowMessage: 'MyDSH 运行核心 交互应答回执超过大小上限',
    invalidJsonMessage: 'MyDSH 运行核心 交互应答没有返回 JSON',
    fetchImpl,
    ...(cookie === undefined ? {} : { cookie }),
    ...(signal === undefined ? {} : { signal }),
    mapHttpStatus: status =>
      mapCommonHttpError(status, `MyDSH 运行核心 交互应答失败：HTTP ${String(status)}`),
  })

  parseRpcResponse(parsed, rpcId, 'describe')
  return { accepted: true }
}
