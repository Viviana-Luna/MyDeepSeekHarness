/**
 * 二级 CLI 桥的 MCP 结构化请求分发器：处理来自本地 stdio MCP Bridge 的 `mcp-list` 与 `mcp-call`。
 * 运行在后台 Runtime；强制执行租约绑定的能力域白名单与 JSON Schema 校验，禁止越权访问未开放工具。
 */
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  AttachmentId,
  type AttachmentStore,
  type ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment'
import {
  validateJsonSchemaValue,
  type JsonSchemaNode,
  type ToolDefinition,
  type ToolGuard,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { resolveExternalToolDomain, type CliToolSchema } from './catalog.ts'
import type {
  CliBridgeImagePayload,
  CliBridgeRequest,
  CliBridgeResponse,
  McpToolDescriptor,
} from './cli.ts'
import type { CliExecutionLease } from './lease-store.ts'

/** 隔离工具注册表向 MCP 分发器提供的最小只读与守卫接口。 */
export interface McpToolRegistryView {
  get(toolName: string): ToolDefinition | undefined
  schemas(): CliToolSchema[]
  checkGuards(execution: Parameters<ToolGuard>[0]): string | undefined
}

/** MCP 结构化请求执行参数。 */
export interface DispatchMcpOptions {
  readonly ctx: Context
  readonly registry: McpToolRegistryView
  readonly lease: CliExecutionLease
  readonly capturesDir: string
  readonly request: CliBridgeRequest
  readonly connectionSignal: AbortSignal
}

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

function isToolAllowedForLease(toolName: string, lease: CliExecutionLease): boolean {
  const domain = resolveExternalToolDomain(toolName)
  if (domain === undefined) return false
  if (lease.allowedDomains === undefined) return false
  return lease.allowedDomains.has(domain)
}

function toMcpInputSchema(parameters: unknown): Record<string, unknown> {
  if (parameters && typeof parameters === 'object' && !Array.isArray(parameters)) {
    const schema = parameters as Record<string, unknown>
    if (schema.type === 'object') return schema
  }
  return { type: 'object', properties: {}, additionalProperties: false }
}

async function extractScreenshotImage(
  ctx: Context,
  capturesDir: string,
  rawResult: unknown,
  signal: AbortSignal,
): Promise<CliBridgeImagePayload | undefined> {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return undefined
  const image = (rawResult as Record<string, unknown>).image
  if (!image || typeof image !== 'object' || Array.isArray(image)) return undefined
  const record = image as {
    attachmentId?: unknown
    mediaType?: unknown
    bytes?: unknown
    width?: unknown
    height?: unknown
  }
  if (typeof record.attachmentId !== 'string') return undefined
  const attachments = ctx.get('attachments') as AttachmentStore | undefined
  if (!attachments) return undefined
  const mediaType = (
    typeof record.mediaType === 'string' ? record.mediaType : 'image/png'
  ) as ImageAttachmentRef['mediaType']
  const ref: ImageAttachmentRef = {
    attachmentId: AttachmentId(record.attachmentId),
    mediaType,
    bytes: typeof record.bytes === 'number' ? record.bytes : 0,
    width: typeof record.width === 'number' ? record.width : 1,
    height: typeof record.height === 'number' ? record.height : 1,
  }
  const stored = await attachments.readImage(ref, signal)
  const ext = EXT_BY_MIME[mediaType] ?? 'png'
  const filePath = join(capturesDir, `acp-capture-${randomUUID().slice(0, 8)}.${ext}`)
  await writeFile(filePath, stored.data, { mode: 0o600 })
  return {
    dataBase64: Buffer.from(stored.data).toString('base64'),
    mediaType,
    filePath,
  }
}

function renderBaseToolText(
  definition: ToolDefinition,
  validatedArgs: Record<string, unknown>,
  rawResult: unknown,
): string {
  const blocks = definition.output.render(validatedArgs as never, rawResult as never)
  const textParts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') textParts.push(block.text)
  }
  return textParts.length > 0 ? textParts.join('\n') : JSON.stringify(rawResult, null, 2)
}

function listAllowedTools(
  registry: McpToolRegistryView,
  lease: CliExecutionLease,
): McpToolDescriptor[] {
  const results: McpToolDescriptor[] = []
  for (const schema of registry.schemas()) {
    if (!isToolAllowedForLease(schema.name, lease)) continue
    results.push({
      name: schema.name,
      description: schema.description,
      inputSchema: toMcpInputSchema(schema.parameters),
    })
  }
  return results
}

/**
 * 处理经本地 IPC 进入的 MCP 列表与调用请求。
 * 强制校验工具域白名单与参数 Schema，并在截图返回时附带落盘路径与 Base64 载荷。
 */
export async function dispatchMcpRequest(options: DispatchMcpOptions): Promise<CliBridgeResponse> {
  const { ctx, registry, lease, capturesDir, request, connectionSignal } = options
  if (request.mode === 'mcp-list') {
    return { ok: true, tools: listAllowedTools(registry, lease) }
  }
  const toolName = typeof request.toolName === 'string' ? request.toolName : ''
  if (!toolName || !isToolAllowedForLease(toolName, lease)) {
    return { ok: false, error: `当前 ACP 会话未开放工具 "${toolName || '未知'}"` }
  }
  const definition = registry.get(toolName)
  if (!definition) {
    return { ok: false, error: `工具 "${toolName}" 当前不可用` }
  }
  const rawArgs =
    request.arguments && typeof request.arguments === 'object' && !Array.isArray(request.arguments)
      ? request.arguments
      : {}
  const violations = validateJsonSchemaValue(
    definition.parameters as JsonSchemaNode,
    rawArgs,
    'arguments',
  )
  if (violations.length > 0) {
    return { ok: false, error: `参数校验失败：${violations.join('；')}` }
  }
  const callId = `acp-mcp-${randomUUID()}`
  const execContext = {
    callId: callId as never,
    rootCallId: callId as never,
    name: toolName,
    arguments: rawArgs as never,
    ...(lease.agent === undefined ? {} : { agent: lease.agent as never }),
    signal: connectionSignal,
    deferContext: () => undefined,
    concludeTurn: () => undefined,
  }
  const deniedReason = registry.checkGuards(execContext as unknown as Parameters<ToolGuard>[0])
  if (deniedReason !== undefined) return { ok: false, error: deniedReason }
  const rawResult = await definition.execute(
    rawArgs as never,
    execContext as unknown as ToolRunContext,
  )
  const output = renderBaseToolText(definition, rawArgs, rawResult)
  const image = await extractScreenshotImage(ctx, capturesDir, rawResult, connectionSignal)
  return image ? { ok: true, output, image } : { ok: true, output }
}
