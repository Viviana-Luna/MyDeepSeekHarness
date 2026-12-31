/**
 * 插件管理中心三分区（插件 / Skills / MCP 服务）的跨进程共享契约与 `mcpServers` JSON 导入解析器。
 * 纯类型与无副作用解析工具，供主进程、后台 Runtime 与 renderer 共用；绝不落盘或打印任何凭据明文。
 */

/** Skills 来源层级（按发现优先级从高到低排列）。 */
export type ManagedSkillSource =
  'project-dsh' | 'project-agents' | 'custom' | 'user-dsh' | 'user-agents' | 'bundled'

/** 宿主级 Skills 列表中的单条技能摘要。 */
export interface ManagedSkillEntry {
  readonly key: string
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly source: ManagedSkillSource
  readonly sourceLabel: string
  readonly path?: string
  readonly directory?: string
  readonly enabled: boolean
  /** 若存在更高优先级的同名 Skill，记录其来源标签便于界面标注覆盖关系。 */
  readonly overriddenBy?: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

/** 宿主级全量 Skills 扫描响应。 */
export interface ManagedSkillListResult {
  readonly skills: readonly ManagedSkillEntry[]
  readonly disabledNames: readonly string[]
  readonly projectCwd?: string
}

/** 切换 Skill 启用状态后的返回载荷。 */
export interface ManagedSkillToggleResult {
  readonly disabledNames: readonly string[]
}

/** 单个 Skill 的完整只读 `SKILL.md` 预览载荷。 */
export interface ManagedSkillDetail {
  readonly path: string
  readonly directory: string
  readonly content: string
}

/** MCP 服务支持的传输类型。 */
export type McpTransport = 'stdio' | 'http' | 'sse'

/** 公开给前端展示的脱敏 MCP 服务配置（仅含敏感字段键名与是否已配置标记，绝不含明文密钥）。 */
export interface McpServerPublicConfig {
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

/** 保存（新增或更新）MCP 服务配置的输入载荷。 */
export interface McpServerSaveInput {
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

/** 从远端 MCP 服务探测到的单条工具摘要。 */
export interface McpDiscoveredTool {
  readonly name: string
  readonly registeredName: string
  readonly description: string
  readonly inputSchemaJson?: string
}

/** 删除 MCP 服务配置的结果。 */
export interface McpServerRemoveResult {
  readonly removed: boolean
}

/** 单个 MCP 服务在原生内置 Runtime 中的实时连接与探测状态。 */
export interface McpServerRuntimeStatus {
  readonly id: string
  readonly status: 'idle' | 'connecting' | 'connected' | 'disabled' | 'error'
  readonly connected: boolean
  readonly error?: string
  readonly tools: readonly McpDiscoveredTool[]
  readonly resourceCount: number
  readonly lastCheckedAt?: number
}

/** 管理界面展示的完整 MCP 服务条目（脱敏配置 + 实时探测状态）。 */
export interface McpServerViewItem {
  readonly config: McpServerPublicConfig
  readonly runtime: McpServerRuntimeStatus
}

import { isRecord } from './validation.ts'

const SENSITIVE_KEY_PATTERN =
  /(?:token|secret|api[_-]?key|password|passwd|auth|authorization|bearer|cookie|credential|private[_-]?key|access[_-]?key)/iu
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/** 判断环境变量或 HTTP 请求头键名是否属于敏感凭据，决定是否剥离转存 `credentials.yaml`。 */
export function isSensitiveMcpFieldKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key.trim())
}

function splitStringRecord(raw: unknown): {
  readonly plain: Record<string, string>
  readonly secret: Record<string, string>
} {
  const plain: Record<string, string> = Object.create(null) as Record<string, string>
  const secret: Record<string, string> = Object.create(null) as Record<string, string>
  if (!isRecord(raw)) return { plain: {}, secret: {} }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue
    const k = key.trim()
    if (!k || FORBIDDEN_RECORD_KEYS.has(k)) continue
    if (isSensitiveMcpFieldKey(k)) secret[k] = value
    else plain[k] = value
  }
  return { plain: { ...plain }, secret: { ...secret } }
}

function assertValidHttpUrl(rawUrl: string, serverName: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`MCP 服务「${serverName}」的 URL 格式无效`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`MCP 服务「${serverName}」的 URL 必须以 http:// 或 https:// 开头`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`MCP 服务「${serverName}」的 URL 不允许内嵌用户名或密码，请使用敏感请求头`)
  }
  return parsed.toString()
}

function parseSingleImportedServer(name: string, raw: Record<string, unknown>): McpServerSaveInput {
  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : ''
  const url = typeof raw.url === 'string' ? raw.url.trim() : ''
  const command = typeof raw.command === 'string' ? raw.command.trim() : ''
  let transport: McpTransport
  if (rawType === 'stdio') {
    if (!command) throw new Error(`MCP 服务「${name}」声明为 stdio，但缺少 command 字段`)
    transport = 'stdio'
  } else if (rawType === 'sse') {
    transport = 'sse'
  } else if (rawType === 'http' || rawType === 'streamable-http' || rawType === 'streamablehttp') {
    transport = 'http'
  } else if (url && !command) {
    transport = url.toLowerCase().endsWith('/sse') ? 'sse' : 'http'
  } else if (command) {
    transport = 'stdio'
  } else {
    throw new Error(`MCP 服务「${name}」缺少 command 或 url 字段`)
  }
  if (transport === 'stdio') {
    const args = Array.isArray(raw.args)
      ? raw.args.filter((item): item is string => typeof item === 'string')
      : []
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : undefined
    const envSplit = splitStringRecord(raw.env)
    return {
      name,
      enabled: raw.disabled !== true,
      transport: 'stdio',
      command,
      args,
      ...(cwd ? { cwd } : {}),
      ...(Object.keys(envSplit.plain).length > 0 ? { env: envSplit.plain } : {}),
      ...(Object.keys(envSplit.secret).length > 0 ? { secretEnv: envSplit.secret } : {}),
    }
  }
  const normalizedUrl = assertValidHttpUrl(url, name)
  const headerSplit = splitStringRecord(raw.headers)
  return {
    name,
    enabled: raw.disabled !== true,
    transport,
    url: normalizedUrl,
    ...(Object.keys(headerSplit.plain).length > 0 ? { headers: headerSplit.plain } : {}),
    ...(Object.keys(headerSplit.secret).length > 0 ? { secretHeaders: headerSplit.secret } : {}),
  }
}

/**
 * 解析主流客户端 `mcpServers` JSON 片段（支持 `{ "mcpServers": { ... } }`、多服务字典或单服务对象），
 * 并自动剥离敏感环境变量与请求头，避免凭据明文写入普通配置文件。
 */
export function parseMcpServersJsonSnippet(rawJson: string): McpServerSaveInput[] {
  const trimmed = rawJson.trim()
  if (!trimmed) throw new Error('请粘贴有效的 MCP JSON 配置片段')
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error('JSON 格式无效，请检查括号与引号后重试')
  }
  if (!isRecord(parsed)) throw new Error('MCP 配置根节点必须是 JSON 对象')
  let container: Record<string, unknown> = parsed
  if (isRecord(parsed.mcpServers)) container = parsed.mcpServers
  else if (isRecord(parsed.servers)) container = parsed.servers
  if (typeof container.command === 'string' || typeof container.url === 'string') {
    const serverName =
      typeof container.name === 'string' && container.name.trim()
        ? container.name.trim()
        : 'imported-mcp'
    return [parseSingleImportedServer(serverName, container)]
  }
  const results: McpServerSaveInput[] = []
  for (const [key, entry] of Object.entries(container)) {
    const cleanName = key.trim()
    if (!cleanName || FORBIDDEN_RECORD_KEYS.has(cleanName) || !isRecord(entry)) continue
    results.push(parseSingleImportedServer(cleanName, entry))
  }
  if (results.length === 0) {
    throw new Error('未在 JSON 中找到有效的 MCP 服务定义（需包含 command 或 url）')
  }
  return results
}
