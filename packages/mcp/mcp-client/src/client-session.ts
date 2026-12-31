/**
 * 单个远端 MCP 会话协议客户端：负责 `initialize` 握手、`tools/list`、`tools/call`、
 * `resources/list`、`resources/templates/list` 与 `resources/read` 标准化封装。
 */
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { McpJsonRpcTransport } from './stdio-transport.ts'

/** 远端 MCP 服务端返回的单条原始工具描述。 */
export interface RemoteMcpTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

/** MCP `initialize` 握手后的会话能力摘要。 */
export interface McpSessionCapabilities {
  readonly supportsTools: boolean
  readonly supportsResources: boolean
}

const PROTOCOL_VERSION = '2024-11-05'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 封装单条 MCP 传输上的协议握手与工具/资源调用。 */
export class McpClientSession {
  private capabilities: McpSessionCapabilities = { supportsTools: true, supportsResources: false }

  constructor(private readonly transport: McpJsonRpcTransport) {}

  /** 执行 MCP `initialize` + `notifications/initialized` 握手。 */
  async initialize(signal?: AbortSignal): Promise<McpSessionCapabilities> {
    const raw = await this.transport.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'mydsh-native-mcp', version: '0.1.0' },
      },
      signal,
    )
    const caps = isPlainRecord(raw) && isPlainRecord(raw.capabilities) ? raw.capabilities : {}
    this.capabilities = {
      supportsTools: caps.tools !== undefined || Object.keys(caps).length === 0,
      supportsResources: caps.resources !== undefined,
    }
    await this.transport.notify('notifications/initialized')
    return this.capabilities
  }

  /** 读取服务端已宣告的 MCP 能力。 */
  getCapabilities(): McpSessionCapabilities {
    return this.capabilities
  }

  /** 拉取远端 MCP 工具列表（自动翻页，最多拉取 20 页防止服务端死循环）。 */
  async listTools(signal?: AbortSignal): Promise<RemoteMcpTool[]> {
    const tools: RemoteMcpTool[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page += 1) {
      // oxlint-disable-next-line no-await-in-loop -- 按游标顺序分页拉取工具目录。
      const raw = await this.transport.request(
        'tools/list',
        cursor !== undefined ? { cursor } : {},
        signal,
      )
      const list = isPlainRecord(raw) && Array.isArray(raw.tools) ? raw.tools : []
      for (const item of list) {
        if (!isPlainRecord(item) || typeof item.name !== 'string' || !item.name.trim()) continue
        const schema = isPlainRecord(item.inputSchema)
          ? item.inputSchema
          : { type: 'object', properties: {} }
        tools.push({
          name: item.name.trim(),
          description: typeof item.description === 'string' ? item.description : '',
          inputSchema: schema,
        })
      }
      const nextCursor =
        isPlainRecord(raw) && typeof raw.nextCursor === 'string' && raw.nextCursor.length > 0
          ? raw.nextCursor
          : undefined
      if (!nextCursor || nextCursor === cursor) break
      cursor = nextCursor
    }
    return tools
  }

  /** 调用远端 MCP 工具并返回纯文本摘要。 */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly isError: boolean; readonly text: string }> {
    const raw = await this.transport.request('tools/call', { name, arguments: args }, signal)
    if (!isPlainRecord(raw)) return { isError: false, text: JSON.stringify(raw ?? {}) }
    const isError = raw.isError === true
    const content = Array.isArray(raw.content) ? raw.content : []
    const texts: string[] = []
    for (const block of content) {
      if (!isPlainRecord(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') {
        texts.push(block.text)
      } else if (block.type === 'resource' && isPlainRecord(block.resource)) {
        const resText = typeof block.resource.text === 'string' ? block.resource.text : ''
        if (resText) texts.push(resText)
      } else if (block.type === 'image') {
        texts.push(
          `[MCP 图片输出：${typeof block.mimeType === 'string' ? block.mimeType : 'image'}]`,
        )
      }
    }
    return {
      isError,
      text: texts.length > 0 ? texts.join('\n') : JSON.stringify(raw),
    }
  }

  /** 执行 MCP 资源列表/模板列表/内容读取操作。 */
  async requestResource(
    request:
      | { readonly method: 'resources/list' | 'resources/templates/list'; readonly cursor?: string }
      | { readonly method: 'resources/read'; readonly uri: string },
    signal?: AbortSignal,
  ): Promise<JsonValue> {
    let params: Record<string, unknown> = {}
    if (request.method === 'resources/read') {
      params = { uri: request.uri }
    } else if (request.cursor !== undefined) {
      params = { cursor: request.cursor }
    }
    const result = await this.transport.request(request.method, params, signal)
    return (result ?? {}) as JsonValue
  }

  /** 关闭底层传输连接并释放子进程或 SSE 流。 */
  close(): Promise<void> {
    return this.transport.close()
  }
}
