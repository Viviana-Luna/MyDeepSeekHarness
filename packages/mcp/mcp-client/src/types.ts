/**
 * `@mydsh/mcp-client` 内部与公开类型定义：持久配置（非敏感）、凭据引用映射、实时连接状态、
 * 外部 ACP 注入项及 Cordis `ctx.mydshMcp` 服务契约。
 */

/** MCP 传输协议类型。 */
export type McpTransport = 'stdio' | 'http' | 'sse'

/** 落盘至 `~/.mydsh/config/mcp-servers.json`（0600）的无明文密钥配置记录。 */
export interface StoredMcpServerRecord {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
  readonly transport: McpTransport
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  /** 敏感环境变量名 → `credentials.yaml` 中的引用键名。 */
  readonly envRefs?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  /** 敏感请求头名 → `credentials.yaml` 中的引用键名。 */
  readonly headerRefs?: Readonly<Record<string, string>>
  readonly updatedAt: number
}

/** 面向前端展示的脱敏 MCP 服务配置。 */
export interface PublicMcpServerConfig {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
  readonly transport: McpTransport
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly secretEnvKeys?: readonly string[]
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly secretHeaderKeys?: readonly string[]
  readonly updatedAt: number
}

/** 新增或更新 MCP 服务的输入载荷。 */
export interface SaveMcpServerInput {
  readonly id?: string
  readonly name: string
  readonly enabled: boolean
  readonly transport: McpTransport
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly secretEnv?: Readonly<Record<string, string>>
  readonly removeSecretEnvKeys?: readonly string[]
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly secretHeaders?: Readonly<Record<string, string>>
  readonly removeSecretHeaderKeys?: readonly string[]
}

/** 单个远端 MCP 工具摘要。 */
export interface McpDiscoveredTool {
  readonly name: string
  readonly registeredName: string
  readonly description: string
  readonly inputSchema?: Record<string, unknown>
}

/** 单个 MCP 服务的运行时连接与探测状态。 */
export interface McpServerRuntimeStatus {
  readonly id: string
  readonly status: 'idle' | 'connecting' | 'connected' | 'disabled' | 'error'
  readonly connected: boolean
  readonly error?: string
  readonly tools: readonly McpDiscoveredTool[]
  readonly resourceCount: number
  readonly lastCheckedAt?: number
}

/** 管理视图合并条目。 */
export interface McpServerViewItem {
  readonly config: PublicMcpServerConfig
  readonly runtime: McpServerRuntimeStatus
}

/** 传给外部 ACP 会话 `session/new` / `session/load` 的单条 MCP 服务器配置（含内存临时解出的密钥）。 */
export type AcpInjectedMcpServer =
  | {
      readonly type?: 'stdio'
      readonly name: string
      readonly command: string
      readonly args: readonly string[]
      readonly env: readonly { readonly name: string; readonly value: string }[]
    }
  | {
      readonly type: 'http' | 'sse'
      readonly name: string
      readonly url: string
      readonly headers: readonly { readonly name: string; readonly value: string }[]
    }

/** 外部 ACP 引擎声明的 MCP 传输能力。 */
export interface AcpMcpCapabilities {
  readonly http?: boolean
  readonly sse?: boolean
}

/** 挂载在 Cordis Context 上的全通道 MCP 服务接口。 */
export interface MydshMcpServiceApi {
  /** 列出全部已保存 MCP 服务（脱敏配置 + 原生实时状态）。 */
  listServers(): Promise<McpServerViewItem[]>
  /** 新增或更新一条 MCP 服务配置（敏感字段自动转存 `credentials.yaml`），并热同步原生连接。 */
  saveServer(input: SaveMcpServerInput): Promise<McpServerViewItem>
  /** 删除一条 MCP 服务配置、注销其原生工具/资源并清理关联凭据。 */
  removeServer(id: string): Promise<{ readonly removed: boolean }>
  /** 启用或停用指定 MCP 服务，停用时立即销毁子进程与工具注册。 */
  setServerEnabled(id: string, enabled: boolean): Promise<McpServerViewItem>
  /** 测试连接并探测远端工具列表与资源数量，更新状态缓存。 */
  testServer(id: string): Promise<McpServerViewItem>
  /** 为外部 ACP 会话按引擎能力过滤并解析已启用的用户自定义 MCP 服务列表。 */
  resolveAcpServers(capabilities?: AcpMcpCapabilities): Promise<{
    readonly servers: AcpInjectedMcpServer[]
    readonly skippedUnsupported: readonly {
      readonly name: string
      readonly transport: McpTransport
    }[]
  }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshMcp: MydshMcpServiceApi
  }
}
