/**
 * `@mydsh/mcp-client` 主服务入口：同时驱动「MyDSH 原生内置会话 MCP 工具/资源挂载」
 * 与「外部 ACP 会话按能力过滤 MCP 注入」双通道。
 * 严格零本地监听端口；启动期后台异步挂载不阻塞核心就绪，所有子进程、工具与资源句柄绑定 Cordis `ctx.effect` 完整回收。
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { McpClientSession, type RemoteMcpTool } from './client-session.ts'
import {
  McpConfigStore,
  resolveMcpConfigFilePath,
  toPublicMcpServerConfig,
} from './config-store.ts'
import { OutboundHttpMcpTransport, type McpFetchLike } from './http-transport.ts'
import { StdioMcpTransport, type McpJsonRpcTransport } from './stdio-transport.ts'
import type {
  AcpInjectedMcpServer,
  AcpMcpCapabilities,
  McpDiscoveredTool,
  McpServerRuntimeStatus,
  McpServerViewItem,
  MydshMcpServiceApi,
  SaveMcpServerInput,
  StoredMcpServerRecord,
} from './types.ts'

export type * from './types.ts'
export {
  McpConfigStore,
  resolveMcpConfigFilePath,
  toPublicMcpServerConfig,
} from './config-store.ts'
export { OutboundHttpMcpTransport } from './http-transport.ts'
export { StdioMcpTransport } from './stdio-transport.ts'
export { McpClientSession } from './client-session.ts'

/** 供单测注入的传输工厂与路径覆盖。 */
export interface MydshMcpInternals {
  readonly configFilePath?: string | undefined
  readonly fetchImpl?: McpFetchLike | undefined
  readonly createTransport?:
    | ((
        record: StoredMcpServerRecord,
        secrets: {
          readonly env: Record<string, string>
          readonly headers: Record<string, string>
        },
      ) => McpJsonRpcTransport)
    | undefined
}

interface MountedServerState {
  readonly session: McpClientSession
  readonly disposeTools: (() => void)[]
  readonly disposeResources?: (() => void) | undefined
}

function slugifySegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
  return cleaned || 'server'
}

/** 生成原生 `ctx.tools` 中唯一的 `mcp__<server>__<tool>` 命名空间标识。 */
export function buildRegisteredMcpToolName(
  serverName: string,
  toolName: string,
  disambiguator?: string,
): string {
  const serverSlug = slugifySegment(serverName)
  const suffix = disambiguator ? `_${slugifySegment(disambiguator).slice(0, 8)}` : ''
  return `mcp__${serverSlug}${suffix}__${slugifySegment(toolName)}`
}

function normalizeMcpParametersSchema(
  inputSchema: Record<string, unknown>,
): ToolDefinition['parameters'] {
  const properties =
    inputSchema.properties &&
    typeof inputSchema.properties === 'object' &&
    !Array.isArray(inputSchema.properties)
      ? (inputSchema.properties as Record<string, unknown>)
      : {}
  const required = Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  } as unknown as ToolDefinition['parameters']
}

function idleStatus(record: StoredMcpServerRecord): McpServerRuntimeStatus {
  return {
    id: record.id,
    status: record.enabled ? 'idle' : 'disabled',
    connected: false,
    tools: [],
    resourceCount: 0,
  }
}

function runDisposersSafely(disposers: readonly (() => void)[]): void {
  for (const dispose of disposers) {
    try {
      dispose()
    } catch {
      // 忽略重复注销异常。
    }
  }
}

/** Cordis 插件标识。 */
export const name = 'mydsh-mcp'

/** 全通道零监听端口 MCP 客户端与配置管理服务。 */
export class MydshMcpService extends Service implements MydshMcpServiceApi {
  static inject = ['tools', 'credentials']

  private readonly store: McpConfigStore
  private readonly mounted = new Map<string, MountedServerState>()
  private readonly statuses = new Map<string, McpServerRuntimeStatus>()
  private readonly mountGenerations = new Map<string, number>()
  private readonly mountControllers = new Map<string, AbortController>()
  private readonly activeTestSessions = new Set<McpClientSession>()
  private readonly internals: MydshMcpInternals
  private closed = false

  constructor(
    private readonly ownerContext: Context,
    internals: MydshMcpInternals = {},
  ) {
    super(ownerContext, 'mydshMcp')
    this.internals = internals
    const filePath =
      internals.configFilePath ??
      resolveMcpConfigFilePath(
        ownerContext as Context & {
          dshHomePath?: (...parts: string[]) => string
          mydshConfigPath?: (...parts: string[]) => string
        },
      )
    this.store = new McpConfigStore(ownerContext, filePath)
    ownerContext.effect(() => async () => {
      this.closed = true
      for (const controller of this.mountControllers.values()) controller.abort()
      this.mountControllers.clear()
      await Promise.allSettled([
        this.unmountAll(),
        ...[...this.activeTestSessions].map(session => session.close()),
      ])
      this.activeTestSessions.clear()
    })
  }

  protected async [Service.init](): Promise<void> {
    const records = await this.store.load()
    // 异步拉起已启用 MCP 服务，防止单个慢速或离线远端服务拖慢或卡死应用 60 秒启动门禁。
    void Promise.allSettled(
      records.filter(item => item.enabled).map(record => this.mountServer(record)),
    )
  }

  private bumpMountGeneration(id: string): number {
    this.mountControllers.get(id)?.abort()
    this.mountControllers.delete(id)
    const next = (this.mountGenerations.get(id) ?? 0) + 1
    this.mountGenerations.set(id, next)
    return next
  }

  private createTransportFor(
    record: StoredMcpServerRecord,
    secrets: { readonly env: Record<string, string>; readonly headers: Record<string, string> },
    onUnexpectedExit?: (error: Error) => void,
  ): McpJsonRpcTransport {
    if (this.internals.createTransport) return this.internals.createTransport(record, secrets)
    if (record.transport === 'stdio') {
      return new StdioMcpTransport({
        command: record.command ?? '',
        args: record.args,
        cwd: record.cwd,
        env: secrets.env,
        onUnexpectedExit,
      })
    }
    return new OutboundHttpMcpTransport({
      transport: record.transport,
      url: record.url ?? '',
      headers: secrets.headers,
      fetchImpl: this.internals.fetchImpl,
    })
  }

  private async unmountServer(id: string): Promise<void> {
    const state = this.mounted.get(id)
    if (!state) return
    this.mounted.delete(id)
    runDisposersSafely(state.disposeTools)
    try {
      state.disposeResources?.()
    } catch {
      // 忽略资源注销异常。
    }
    await state.session.close().catch(() => undefined)
  }

  private async unmountAll(): Promise<void> {
    await Promise.allSettled([...this.mounted.keys()].map(id => this.unmountServer(id)))
  }

  private registerOneTool(
    record: StoredMcpServerRecord,
    session: McpClientSession,
    remote: RemoteMcpTool,
    registeredName: string,
  ): () => void {
    const toolDef: ToolDefinition = {
      name: registeredName,
      description: `[MCP:${record.name}] ${remote.description || remote.name}`,
      parameters: normalizeMcpParametersSchema(remote.inputSchema),
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string' },
          },
          required: ['text'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text:
              value && typeof value === 'object' && 'text' in value
                ? String((value as { text?: unknown }).text ?? '')
                : JSON.stringify(value),
          },
        ],
      },
      async execute(args, exec) {
        const payload =
          args && typeof args === 'object' && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {}
        const result = await session.callTool(remote.name, payload, exec.signal)
        if (result.isError) throw new Error(result.text)
        return { text: result.text }
      },
    }
    return this.ownerContext.tools.register(toolDef)
  }

  private registerRemoteTools(
    record: StoredMcpServerRecord,
    session: McpClientSession,
    remoteTools: readonly RemoteMcpTool[],
  ): { readonly discovered: McpDiscoveredTool[]; readonly disposers: (() => void)[] } {
    const discovered: McpDiscoveredTool[] = []
    const disposers: (() => void)[] = []
    const idTag = record.id.replace(/^mcp-/u, '')
    try {
      for (const remote of remoteTools) {
        let registeredName = buildRegisteredMcpToolName(record.name, remote.name)
        let dispose: (() => void) | undefined
        try {
          dispose = this.registerOneTool(record, session, remote, registeredName)
        } catch {
          // 遇到中文重名或跨服务同名工具时追加短服务 ID 消歧，避免整批挂载失败。
          registeredName = buildRegisteredMcpToolName(record.name, remote.name, idTag)
          dispose = this.registerOneTool(record, session, remote, registeredName)
        }
        disposers.push(dispose)
        discovered.push({
          name: remote.name,
          registeredName,
          description: remote.description,
          inputSchema: remote.inputSchema,
        })
      }
      return { discovered, disposers }
    } catch (error) {
      runDisposersSafely(disposers)
      throw error
    }
  }

  private registerRemoteResources(
    record: StoredMcpServerRecord,
    session: McpClientSession,
  ): (() => void) | undefined {
    const mcpResources = this.ownerContext.get('mcpResources' as never) as
      { readonly register?: (name: string, provider: unknown) => () => void } | undefined
    if (!mcpResources || typeof mcpResources.register !== 'function') return undefined
    const provider = {
      request: (
        req: Parameters<McpClientSession['requestResource']>[0],
        exec: { signal?: AbortSignal },
      ) => session.requestResource(req, exec.signal),
    }
    try {
      return mcpResources.register(record.name, provider)
    } catch {
      return mcpResources.register(`${record.name} (${record.id})`, provider)
    }
  }

  private createMonitoredSession(
    record: StoredMcpServerRecord,
    secrets: { readonly env: Record<string, string>; readonly headers: Record<string, string> },
    generation: number,
  ): McpClientSession {
    return new McpClientSession(
      this.createTransportFor(record, secrets, exitError => {
        if (this.closed || this.mountGenerations.get(record.id) !== generation) return
        void this.unmountServer(record.id).finally(() => {
          if (this.closed || this.mountGenerations.get(record.id) !== generation) return
          this.statuses.set(record.id, {
            id: record.id,
            status: 'error',
            connected: false,
            error: exitError.message,
            tools: [],
            resourceCount: 0,
            lastCheckedAt: Date.now(),
          })
        })
      }),
    )
  }

  private async countRemoteResources(
    session: McpClientSession,
    signal: AbortSignal,
  ): Promise<number> {
    const resList = await session
      .requestResource({ method: 'resources/list' }, signal)
      .catch(() => ({ resources: [] }))
    if (resList && typeof resList === 'object' && !Array.isArray(resList)) {
      const items = (resList as { resources?: unknown }).resources
      if (Array.isArray(items)) return items.length
    }
    return 0
  }

  private async mountServer(record: StoredMcpServerRecord): Promise<McpServerRuntimeStatus> {
    const generation = this.bumpMountGeneration(record.id)
    await this.unmountServer(record.id)
    if (!record.enabled || this.closed || this.mountGenerations.get(record.id) !== generation) {
      const next = idleStatus(record)
      if (!this.closed && this.mountGenerations.get(record.id) === generation) {
        this.statuses.set(record.id, next)
      }
      return next
    }
    const controller = new AbortController()
    this.mountControllers.set(record.id, controller)
    this.statuses.set(record.id, {
      id: record.id,
      status: 'connecting',
      connected: false,
      tools: [],
      resourceCount: 0,
    })
    let session: McpClientSession | undefined
    let disposeResources: (() => void) | undefined
    try {
      const secrets = await this.store.resolveSecretsForServer(record)
      if (this.closed || this.mountGenerations.get(record.id) !== generation) {
        return idleStatus(record)
      }
      session = this.createMonitoredSession(record, secrets, generation)
      const caps = await session.initialize(controller.signal)
      const remoteTools = caps.supportsTools ? await session.listTools(controller.signal) : []
      const resourceCount = caps.supportsResources
        ? await this.countRemoteResources(session, controller.signal)
        : 0
      if (this.closed || this.mountGenerations.get(record.id) !== generation) {
        await session.close().catch(() => undefined)
        return idleStatus(record)
      }
      if (caps.supportsResources) {
        disposeResources = this.registerRemoteResources(record, session)
      }
      const { discovered, disposers } = this.registerRemoteTools(record, session, remoteTools)
      this.mounted.set(record.id, { session, disposeTools: disposers, disposeResources })
      const status: McpServerRuntimeStatus = {
        id: record.id,
        status: 'connected',
        connected: true,
        tools: discovered,
        resourceCount,
        lastCheckedAt: Date.now(),
      }
      this.statuses.set(record.id, status)
      return status
    } catch (error) {
      try {
        disposeResources?.()
      } catch {
        // 忽略回滚注销异常。
      }
      await session?.close().catch(() => undefined)
      if (this.closed || this.mountGenerations.get(record.id) !== generation) {
        return idleStatus(record)
      }
      const status: McpServerRuntimeStatus = {
        id: record.id,
        status: 'error',
        connected: false,
        error: error instanceof Error ? error.message : String(error),
        tools: [],
        resourceCount: 0,
        lastCheckedAt: Date.now(),
      }
      this.statuses.set(record.id, status)
      return status
    } finally {
      if (this.mountControllers.get(record.id) === controller) {
        this.mountControllers.delete(record.id)
      }
    }
  }

  private viewFor(record: StoredMcpServerRecord): McpServerViewItem {
    return {
      config: toPublicMcpServerConfig(record),
      runtime: this.statuses.get(record.id) ?? idleStatus(record),
    }
  }

  async listServers(): Promise<McpServerViewItem[]> {
    const records = await this.store.load()
    return records.map(record => this.viewFor(record))
  }

  async saveServer(input: SaveMcpServerInput): Promise<McpServerViewItem> {
    const saved = await this.store.save(input)
    await this.mountServer(saved)
    return this.viewFor(saved)
  }

  async removeServer(id: string): Promise<{ readonly removed: boolean }> {
    this.bumpMountGeneration(id)
    await this.unmountServer(id)
    this.statuses.delete(id)
    return { removed: await this.store.remove(id) }
  }

  async setServerEnabled(id: string, enabled: boolean): Promise<McpServerViewItem> {
    const updated = await this.store.setEnabled(id, enabled)
    await this.mountServer(updated)
    return this.viewFor(updated)
  }

  async testServer(id: string): Promise<McpServerViewItem> {
    const records = await this.store.load()
    const target = records.find(item => item.id === id)
    if (!target) throw new Error('未找到指定的 MCP 服务配置')
    if (target.enabled) {
      await this.mountServer(target)
      return this.viewFor(target)
    }
    // 停用态执行一次性探测：追踪会话句柄确保停用服务时可强制关闭，不向活动会话挂载工具。
    let session: McpClientSession | undefined
    try {
      const secrets = await this.store.resolveSecretsForServer(target)
      session = new McpClientSession(this.createTransportFor(target, secrets))
      this.activeTestSessions.add(session)
      const caps = await session.initialize()
      const remoteTools = caps.supportsTools ? await session.listTools() : []
      let resourceCount = 0
      if (caps.supportsResources) {
        const resList = await session
          .requestResource({ method: 'resources/list' })
          .catch(() => ({ resources: [] }))
        if (resList && typeof resList === 'object' && !Array.isArray(resList)) {
          const items = (resList as { resources?: unknown }).resources
          if (Array.isArray(items)) resourceCount = items.length
        }
      }
      this.statuses.set(target.id, {
        id: target.id,
        status: 'disabled',
        connected: false,
        tools: remoteTools.map(tool => ({
          name: tool.name,
          registeredName: buildRegisteredMcpToolName(target.name, tool.name),
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
        resourceCount,
        lastCheckedAt: Date.now(),
      })
    } catch (error) {
      this.statuses.set(target.id, {
        id: target.id,
        status: 'error',
        connected: false,
        error: error instanceof Error ? error.message : String(error),
        tools: [],
        resourceCount: 0,
        lastCheckedAt: Date.now(),
      })
    } finally {
      if (session) {
        this.activeTestSessions.delete(session)
        await session.close().catch(() => undefined)
      }
    }
    return this.viewFor(target)
  }

  async resolveAcpServers(capabilities: AcpMcpCapabilities = {}): Promise<{
    readonly servers: AcpInjectedMcpServer[]
    readonly skippedUnsupported: readonly {
      readonly name: string
      readonly transport: StoredMcpServerRecord['transport']
    }[]
  }> {
    const records = await this.store.load()
    const servers: AcpInjectedMcpServer[] = []
    const skippedUnsupported: {
      readonly name: string
      readonly transport: StoredMcpServerRecord['transport']
    }[] = []
    for (const record of records) {
      if (!record.enabled) continue
      if (record.transport === 'http' && capabilities.http !== true) {
        skippedUnsupported.push({ name: record.name, transport: 'http' })
        continue
      }
      if (record.transport === 'sse' && capabilities.sse !== true) {
        skippedUnsupported.push({ name: record.name, transport: 'sse' })
        continue
      }
      // oxlint-disable-next-line no-await-in-loop -- 仅在会话启动时解析少量已启用服务凭据。
      const secrets = await this.store.resolveSecretsForServer(record)
      if (record.transport === 'stdio') {
        servers.push({
          type: 'stdio',
          name: record.name,
          command: record.command ?? '',
          args: [...(record.args ?? [])],
          env: Object.entries(secrets.env).map(([k, v]) => ({ name: k, value: v })),
        })
      } else {
        servers.push({
          type: record.transport,
          name: record.name,
          url: record.url ?? '',
          headers: Object.entries(secrets.headers).map(([k, v]) => ({ name: k, value: v })),
        })
      }
    }
    return { servers, skippedUnsupported }
  }
}

/** 默认导出全通道 MCP 客户端服务类。 */
export default MydshMcpService
