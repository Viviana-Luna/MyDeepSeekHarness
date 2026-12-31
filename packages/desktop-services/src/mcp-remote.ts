/**
 * 全通道 MCP 服务配置与诊断远程服务：运行在后台 Runtime，仅经主进程白名单控制器调用。
 * 委托 `@mydsh/mcp-client` 完成脱敏配置读写、原生会话热挂载与连通性探测，绝不向前端暴露凭据明文。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  McpDiscoveredTool,
  McpServerRemoveResult,
  McpServerSaveInput,
  McpServerViewItem,
} from '../../../src/shared/skills-mcp.ts'

interface RuntimeDiscoveredTool {
  readonly name: string
  readonly registeredName: string
  readonly description: string
  readonly inputSchema?: Record<string, unknown>
}

interface RuntimeMcpServerView {
  readonly config: McpServerViewItem['config']
  readonly runtime: Omit<McpServerViewItem['runtime'], 'tools'> & {
    readonly tools: readonly RuntimeDiscoveredTool[]
  }
}

interface McpRuntimeServiceView {
  listServers(): Promise<RuntimeMcpServerView[]>
  saveServer(input: McpServerSaveInput): Promise<RuntimeMcpServerView>
  removeServer(id: string): Promise<{ readonly removed: boolean }>
  setServerEnabled(id: string, enabled: boolean): Promise<RuntimeMcpServerView>
  testServer(id: string): Promise<RuntimeMcpServerView>
}

function toWireTool(tool: RuntimeDiscoveredTool): McpDiscoveredTool {
  let inputSchemaJson: string | undefined
  if (tool.inputSchema !== undefined) {
    try {
      inputSchemaJson = JSON.stringify(tool.inputSchema, null, 2)
    } catch {
      inputSchemaJson = undefined
    }
  }
  return {
    name: tool.name,
    registeredName: tool.registeredName,
    description: tool.description,
    ...(inputSchemaJson !== undefined ? { inputSchemaJson } : {}),
  }
}

function toWireView(item: RuntimeMcpServerView): McpServerViewItem {
  return {
    config: item.config,
    runtime: {
      id: item.runtime.id,
      status: item.runtime.status,
      connected: item.runtime.connected,
      ...(item.runtime.error !== undefined ? { error: item.runtime.error } : {}),
      tools: item.runtime.tools.map(toWireTool),
      resourceCount: item.runtime.resourceCount,
      ...(item.runtime.lastCheckedAt !== undefined
        ? { lastCheckedAt: item.runtime.lastCheckedAt }
        : {}),
    },
  }
}

/** 面向主进程暴露的 MCP 服务管理远程服务（仅暴露脱敏配置与运行状态）。 */
export class MydshMcpRemote extends TypertRemoteService {
  static inject = ['typert']

  constructor(ctx: Context) {
    super(ctx, 'mydshMcpRemote')
  }

  private requireService(): McpRuntimeServiceView {
    const service = this.ctx.get('mydshMcp' as never) as McpRuntimeServiceView | undefined
    if (!service) throw new Error('MCP 客户端服务尚未就绪')
    return service
  }

  /** 列出全部已保存 MCP 服务及其原生实时探测状态。 */
  @Remote
  async list(): Promise<McpServerViewItem[]> {
    const items = await this.requireService().listServers()
    return items.map(toWireView)
  }

  /** 新增或更新一条 MCP 服务配置，并热同步原生会话连接。 */
  @Remote
  async save(input: McpServerSaveInput): Promise<McpServerViewItem> {
    return toWireView(await this.requireService().saveServer(input))
  }

  /** 删除一条 MCP 服务配置、注销工具并清理关联凭据。 */
  @Remote
  remove(id: string): Promise<McpServerRemoveResult> {
    return this.requireService().removeServer(id)
  }

  /** 启用或停用指定 MCP 服务。 */
  @Remote
  async setEnabled(id: string, enabled: boolean): Promise<McpServerViewItem> {
    return toWireView(await this.requireService().setServerEnabled(id, enabled))
  }

  /** 测试连接并探测远端 MCP 工具列表与资源数量。 */
  @Remote
  async test(id: string): Promise<McpServerViewItem> {
    return toWireView(await this.requireService().testServer(id))
  }
}
