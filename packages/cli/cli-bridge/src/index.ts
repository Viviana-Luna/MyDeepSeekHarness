/**
 * `@mydsh/cli-bridge` 后台插件入口：在隔离 Cordis 作用域内装配外围业务工具、启动本地私有 IPC 服务端，
 * 并通过 `ctx.shellEnv` 向受管 Shell 会话签发一次性租约与 `mydsh` 垫片入口。
 * 运行在后台 Runtime；拥有本地 IPC 服务端、内存租约存储与临时垫片目录，在插件卸载时完整回收。
 */
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  AttachmentId,
  type AttachmentStore,
  type ImageAttachmentRef,
} from '@deepseek-ai/dsh-attachment'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { DSH_ENV_PREFIX } from '@deepseek-ai/dsh-shell'
import '@deepseek-ai/dsh-shell-env'
import * as CordisInspectTools from '@deepseek-ai/dsh-tool-cordis'
import {
  validateJsonSchemaValue,
  type JsonSchemaNode,
  type ToolDefinition,
  type ToolGuard,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import '@mydsh/browser-automation'
import * as BrowserTools from '@mydsh/browser-automation/tools'
import * as ComputerTools from '@mydsh/computer-use/tools'
import * as DatabaseTools from '@mydsh/database/tools'
import * as SshTools from '@mydsh/ssh/tools'
import { materializeToolArguments, parseCliArgv, type ParsedCliCommand } from './argv-parser.ts'
import {
  renderActionHelp,
  renderDomainHelp,
  renderRootHelp,
  type CliToolSchema,
  type ExternalToolDomain,
} from './catalog.ts'
import type { CliBridgeRequest, CliBridgeResponse } from './cli.ts'
import { IsolatedCliToolRegistry, startCliIpcServer } from './ipc-server.ts'
import { CliLeaseStore, type CliExecutionLease, type ScopedCliLeaseHandle } from './lease-store.ts'
import { dispatchMcpRequest } from './mcp-dispatch.ts'
import { createCliWorkspace, type CliWorkspaceHandle } from './shims.ts'

export type { ExternalToolDomain, ScopedCliLeaseHandle }

/** CLI 桥插件的可选配置项。 */
export interface CliBridgeConfig {
  readonly nodeExecutable?: string
  readonly mountExtraTools?: (isolatedCtx: Context) => Promise<void> | void
}

/** 签发带能力域白名单的受控长会话租约参数。 */
export interface IssueScopedCliLeaseOptions {
  readonly agent?: CliExecutionLease['agent']
  readonly allowedDomains: readonly ExternalToolDomain[]
  readonly ttlMs?: number
}

/** 挂载在 Cordis Context 上的二级 CLI 桥服务接口，供动态业务插件、ACP MCP Bridge 与评测使用。 */
export interface MydshCliBridgeService {
  readonly endpoint: string
  readonly cliBinaryPath: string
  readonly nodeExecutable: string
  readonly runtimeDir: string
  listHiddenSchemas(): CliToolSchema[]
  registerTool(definition: ToolDefinition): () => void
  issueTestLease(agent?: CliExecutionLease['agent']): string
  issueScopedLease(options: IssueScopedCliLeaseOptions): ScopedCliLeaseHandle
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshCliBridge: MydshCliBridgeService
  }
}

const IPC_ENV_KEY = `${DSH_ENV_PREFIX}MYDSH_IPC` as const
const LEASE_ENV_KEY = `${DSH_ENV_PREFIX}MYDSH_LEASE` as const
const CLI_BIN_ENV_KEY = `${DSH_ENV_PREFIX}MYDSH_CLI` as const
const SCREENSHOT_PATH_HINT =
  '截图已写入本地文件 image_path，可使用 read 或 view_image 查看画面内容。'

const IMAGE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

const NOOP_SYSTEM_PROMPT = {
  getSectionOrder: () => 0,
  section: () => () => undefined,
}

/** Cordis 插件标识。 */
export const name = 'mydsh-cli-bridge'

/** 必须先由宿主提供的 Shell 环境变量注册服务。 */
export const inject = ['shellEnv']

async function persistScreenshotCapture(
  ctx: Context,
  capturesDir: string,
  rawResult: unknown,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) return undefined
  const image = (rawResult as Record<string, unknown>).image
  if (!image || typeof image !== 'object' || Array.isArray(image)) return undefined
  const meta = image as {
    attachmentId?: unknown
    mediaType?: unknown
    bytes?: unknown
    width?: unknown
    height?: unknown
  }
  if (typeof meta.attachmentId !== 'string') return undefined
  const attachments = ctx.get('attachments') as AttachmentStore | undefined
  if (!attachments) return undefined
  const mediaType = (
    typeof meta.mediaType === 'string' ? meta.mediaType : 'image/png'
  ) as ImageAttachmentRef['mediaType']
  const ref: ImageAttachmentRef = {
    attachmentId: AttachmentId(meta.attachmentId),
    mediaType,
    bytes: typeof meta.bytes === 'number' ? meta.bytes : 0,
    width: typeof meta.width === 'number' ? meta.width : 1,
    height: typeof meta.height === 'number' ? meta.height : 1,
  }
  const stored = await attachments.readImage(ref, signal)
  const ext = IMAGE_EXT_BY_MIME[mediaType] ?? 'png'
  const filePath = join(capturesDir, `capture-${randomUUID().slice(0, 8)}.${ext}`)
  await writeFile(filePath, stored.data, { mode: 0o600 })
  return filePath
}

function injectScreenshotPath(renderedText: string, imagePath: string): string {
  const splitIndex = renderedText.indexOf('\n')
  const firstLine = splitIndex >= 0 ? renderedText.slice(0, splitIndex) : renderedText
  const restLines = splitIndex >= 0 ? renderedText.slice(splitIndex) : ''
  try {
    const header = JSON.parse(firstLine) as unknown
    if (header && typeof header === 'object' && !Array.isArray(header)) {
      const merged = {
        ...(header as Record<string, unknown>),
        image_path: imagePath,
        hint: SCREENSHOT_PATH_HINT,
      }
      return `${JSON.stringify(merged, null, 2)}${restLines}`
    }
  } catch {
    // 非 JSON 渲染结果保持原清洗输出并在末尾追加可读路径 JSON。
  }
  const footer = JSON.stringify({ image_path: imagePath, hint: SCREENSHOT_PATH_HINT }, null, 2)
  return renderedText ? `${renderedText}\n\n${footer}` : footer
}

async function gatePluginInstallApproval(input: {
  readonly ctx: Context
  readonly toolName: string
  readonly callId: string
  readonly lease: CliExecutionLease
  readonly signal: AbortSignal
}): Promise<void> {
  if (input.toolName !== 'converter_install') return
  const approval = input.ctx.get('approval')
  if (!approval || typeof approval.request !== 'function' || !input.lease.agent) {
    throw new Error('当前环境缺少审批服务或活动会话，已拒绝安装受信任插件')
  }
  const outcome: ApprovalOutcome = await approval.request({
    agent: input.lease.agent as Agent,
    toolName: input.toolName,
    callId: input.callId as ToolCallId,
    reason: '安装此转换产物后，插件将作为受信任原生代码在 MyDSH 中运行。请确认安装。',
    signal: input.signal,
  })
  if (outcome === 'allowed-once') return
  if (outcome === 'cancelled') throw new Error('插件安装审批已取消')
  if (outcome === 'unavailable') {
    throw new Error('当前没有可用的审批通道，已拒绝安装受信任插件')
  }
  throw new Error('用户拒绝了受信任插件安装审批')
}

function buildHelpResponse(
  parsed: Extract<ParsedCliCommand, { kind: 'help' }>,
  schemas: readonly CliToolSchema[],
): CliBridgeResponse {
  if (!parsed.domain && !parsed.toolName) {
    return { ok: true, output: renderRootHelp() }
  }
  if (parsed.domain && !parsed.action) {
    const domainHelp = renderDomainHelp(parsed.domain)
    return domainHelp
      ? { ok: true, output: domainHelp }
      : { ok: false, error: `未知领域 "${parsed.domain}"` }
  }
  const targetName = parsed.toolName ?? ''
  const schema = schemas.find(item => item.name === targetName)
  if (!schema) return { ok: false, error: `未找到二级工具 "${targetName}"` }
  const invocationLabel =
    parsed.domain && parsed.action
      ? `mydsh ${parsed.domain} ${parsed.action}`
      : `mydsh call ${targetName}`
  return { ok: true, output: renderActionHelp(invocationLabel, schema) }
}

async function formatToolExecutionOutput(input: {
  readonly ctx: Context
  readonly capturesDir: string
  readonly definition: ToolDefinition
  readonly validatedArgs: Record<string, unknown>
  readonly rawResult: unknown
  readonly signal: AbortSignal
}): Promise<string> {
  // 必须先经原工具 output.render 输出，确保不可信内容隔离标记、截断预算与坐标提示不丢失。
  const blocks = input.definition.output.render(
    input.validatedArgs as never,
    input.rawResult as never,
  )
  const textBlocks = blocks
    .filter(block => block.type === 'text')
    .map(block => (block as { readonly text: string }).text)
  const baseText =
    textBlocks.length > 0 ? textBlocks.join('\n') : JSON.stringify(input.rawResult, null, 2)
  const imagePath = await persistScreenshotCapture(
    input.ctx,
    input.capturesDir,
    input.rawResult,
    input.signal,
  )
  return imagePath ? injectScreenshotPath(baseText, imagePath) : baseText
}

async function executeVerifiedCliCommand(input: {
  readonly ctx: Context
  readonly registry: IsolatedCliToolRegistry
  readonly lease: CliExecutionLease
  readonly capturesDir: string
  readonly request: CliBridgeRequest
  readonly connectionSignal: AbortSignal
}): Promise<CliBridgeResponse> {
  const parsed = parseCliArgv(Array.isArray(input.request.argv) ? input.request.argv : [])
  const schemas = input.registry.schemas()
  if (parsed.kind === 'help') return buildHelpResponse(parsed, schemas)

  const definition = input.registry.get(parsed.toolName)
  if (!definition) {
    return {
      ok: false,
      error: `未注册的二级工具 "${parsed.toolName}"；请运行 mydsh --help 查看支持命令`,
    }
  }
  const schema = schemas.find(item => item.name === parsed.toolName)
  const materializedArgs = materializeToolArguments(
    parsed,
    schema,
    typeof input.request.stdin === 'string' ? input.request.stdin : '',
  )
  const violations = validateJsonSchemaValue(
    definition.parameters as JsonSchemaNode,
    materializedArgs,
    'arguments',
  )
  if (violations.length > 0) {
    return { ok: false, error: `参数校验失败：${violations.join('；')}` }
  }

  const callId = `cli-${randomUUID()}`
  const execContext = {
    callId: callId as never,
    rootCallId: callId as never,
    name: parsed.toolName,
    arguments: materializedArgs as never,
    ...(input.lease.agent === undefined ? {} : { agent: input.lease.agent as never }),
    signal: input.connectionSignal,
    deferContext: () => undefined,
    concludeTurn: () => undefined,
  }
  const deniedReason = input.registry.checkGuards(
    execContext as unknown as Parameters<ToolGuard>[0],
  )
  if (deniedReason !== undefined) return { ok: false, error: deniedReason }

  await gatePluginInstallApproval({
    ctx: input.ctx,
    toolName: parsed.toolName,
    callId,
    lease: input.lease,
    signal: input.connectionSignal,
  })
  const rawResult = await definition.execute(
    materializedArgs as never,
    execContext as unknown as ToolRunContext,
  )
  const output = await formatToolExecutionOutput({
    ctx: input.ctx,
    capturesDir: input.capturesDir,
    definition,
    validatedArgs: materializedArgs,
    rawResult,
    signal: input.connectionSignal,
  })
  return { ok: true, output }
}

async function routeBridgeRequest(input: {
  readonly ctx: Context
  readonly registry: IsolatedCliToolRegistry
  readonly leases: CliLeaseStore
  readonly capturesDir: string
  readonly request: CliBridgeRequest
  readonly connectionSignal: AbortSignal
}): Promise<CliBridgeResponse> {
  const lease = input.leases.verify(input.request.lease)
  if (!lease) {
    return { ok: false, error: '二级 CLI 会话租约无效或已过期，请从当前会话的 Shell 工具重试。' }
  }
  if (input.request.mode === 'mcp-list' || input.request.mode === 'mcp-call') {
    return dispatchMcpRequest({
      ctx: input.ctx,
      registry: input.registry,
      lease,
      capturesDir: input.capturesDir,
      request: input.request,
      connectionSignal: input.connectionSignal,
    })
  }
  if (lease.allowedDomains !== undefined) {
    return { ok: false, error: '当前受控租约仅允许经 MCP 协议调用已开放工具域。' }
  }
  return executeVerifiedCliCommand({
    ctx: input.ctx,
    registry: input.registry,
    lease,
    capturesDir: input.capturesDir,
    request: input.request,
    connectionSignal: input.connectionSignal,
  })
}

async function mountIsolatedPeripheralTools(
  ctx: Context,
  registry: IsolatedCliToolRegistry,
  mountExtraTools?: (isolatedCtx: Context) => Promise<void> | void,
): Promise<void> {
  const isolated = ctx.isolate('tools').isolate('systemPrompt')
  await isolated
    .plugin(async inner => {
      inner.provide('tools', registry as unknown as Context['tools'])
      inner.provide('systemPrompt', NOOP_SYSTEM_PROMPT as unknown as Context['systemPrompt'])
      inner.plugin(DatabaseTools)
      inner.plugin(SshTools)
      inner.plugin(BrowserTools)
      inner.plugin(ComputerTools)
      inner.plugin(CordisInspectTools)
      if (mountExtraTools) {
        await mountExtraTools(inner)
      }
    })
    .await()
}

/**
 * 安装后台二级 CLI 桥插件：在隔离作用域装配外围业务工具，启动经平台安全加固的本地 IPC 监听，
 * 向 `shellEnv` 注册租约注入器，并挂载 `ctx.mydshCliBridge` 服务。
 */
export async function apply(ctx: Context, config: CliBridgeConfig = {}): Promise<void> {
  ctx.provide('mydshCliBridge')
  const registry = new IsolatedCliToolRegistry()
  await mountIsolatedPeripheralTools(ctx, registry, config.mountExtraTools)

  const cliEntryPath = fileURLToPath(new URL('./cli.js', import.meta.url))
  const nodeExecutable =
    config.nodeExecutable ?? process.env.MYDSH_NODE_EXECUTABLE ?? process.execPath
  const workspace: CliWorkspaceHandle = await createCliWorkspace({
    nodeExecutable,
    cliEntryPath,
  })

  const leases = new CliLeaseStore()
  let ipcServer
  try {
    ipcServer = await startCliIpcServer(workspace.ipcEndpoint, (request, connectionSignal) =>
      routeBridgeRequest({
        ctx,
        registry,
        leases,
        capturesDir: workspace.capturesDir,
        request,
        connectionSignal,
      }),
    )
  } catch (error) {
    await workspace.dispose()
    throw error
  }

  const disposeShellEnv = ctx.shellEnv.register({
    name: 'mydsh-cli-bridge',
    variables: {
      [IPC_ENV_KEY]: { description: 'MyDSH 本地二级 CLI 桥接端点（内部使用）' },
      [LEASE_ENV_KEY]: { description: '当前会话一次性二级 CLI 授权租约（内部使用）' },
      [CLI_BIN_ENV_KEY]: { description: 'MyDSH 受控二级命令行可执行文件路径（亦已加入 PATH）' },
    },
    resolve: execution => ({
      [IPC_ENV_KEY]: workspace.ipcEndpoint,
      [LEASE_ENV_KEY]: leases.issue(execution.agent),
      [CLI_BIN_ENV_KEY]: workspace.cliBinaryPath,
    }),
  })

  ctx.mydshCliBridge = {
    endpoint: workspace.ipcEndpoint,
    cliBinaryPath: workspace.cliBinaryPath,
    nodeExecutable,
    runtimeDir: workspace.rootDir,
    listHiddenSchemas: () => registry.schemas(),
    registerTool: definition => registry.register(definition),
    issueTestLease: agent => leases.issue(agent),
    issueScopedLease: options => leases.issueScoped(options),
  }

  ctx.effect(() => async () => {
    disposeShellEnv()
    leases.clear()
    await ipcServer.close()
    await workspace.dispose()
  })
}
