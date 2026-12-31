/**
 * MCP 服务配置与凭据分离存储层：非敏感配置原子落盘至 `~/.mydsh/config/mcp-servers.json`（POSIX 0600），
 * 所有 API Token、敏感请求头与敏感环境变量值统一经 `ctx.credentials` 写入受保护的 `credentials.yaml`，
 * 界面侧仅暴露键名与配置状态，严禁将明文密钥写入 JSON 配置文件或普通日志。
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {
  McpTransport,
  PublicMcpServerConfig,
  SaveMcpServerInput,
  StoredMcpServerRecord,
} from './types.ts'

interface StoredMcpFile {
  readonly version: 1
  readonly servers: readonly StoredMcpServerRecord[]
}

const MAX_SERVERS = 64
const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const SENSITIVE_KEY_PATTERN =
  /(?:token|secret|api[_-]?key|password|passwd|auth|authorization|bearer|cookie|credential|private[_-]?key|access[_-]?key)/iu

// 独立工作区包无法直接导入 src/shared/validation.ts，因此保留最小对象守卫。
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key.trim())
}

function hasControlChars(value: string): boolean {
  return value.includes('\0') || value.includes('\r') || value.includes('\n')
}

function sanitizeStringRecord(
  raw: unknown,
  options?: { readonly maxEntries?: number; readonly rejectHeaderControl?: boolean },
): Record<string, string> {
  if (!isPlainRecord(raw)) return {}
  const maxEntries = options?.maxEntries ?? 64
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    const cleanKey = key.trim()
    if (
      !cleanKey ||
      FORBIDDEN_RECORD_KEYS.has(cleanKey) ||
      typeof value !== 'string' ||
      cleanKey.includes('\0') ||
      value.includes('\0')
    ) {
      continue
    }
    if (options?.rejectHeaderControl && (hasControlChars(cleanKey) || hasControlChars(value))) {
      throw new Error(`请求头「${cleanKey}」包含非法换行或控制字符`)
    }
    out[cleanKey] = value
    count += 1
    if (count >= maxEntries) break
  }
  return out
}

function sanitizeCredentialRefMap(raw: unknown): Record<string, string> {
  const cleaned = sanitizeStringRecord(raw)
  const out: Record<string, string> = {}
  for (const [key, refName] of Object.entries(cleaned)) {
    if (CREDENTIAL_REF_PATTERN.test(refName)) out[key] = refName
  }
  return out
}

function makeCredentialRefName(serverId: string, scope: 'ENV' | 'HDR', fieldKey: string): string {
  const safeId = serverId
    .replace(/[^A-Za-z0-9]/gu, '_')
    .toUpperCase()
    .slice(0, 20)
  const safeKey = fieldKey
    .replace(/[^A-Za-z0-9]/gu, '_')
    .toUpperCase()
    .slice(0, 24)
  const digest = createHash('sha256')
    .update(`${serverId}:${scope}:${fieldKey}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase()
  return `MYDSH_MCP_${safeId}_${scope}_${safeKey}_${digest}`
}

async function renameWithRetry(fromPath: string, toPath: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Windows 杀软/索引瞬态 EPERM/EBUSY 退避重试。
      await rename(fromPath, toPath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || attempt === 4) {
        throw error
      }
      // oxlint-disable-next-line no-await-in-loop -- 短暂等待后重试原子替换。
      await new Promise<void>(done => setTimeout(done, 40 * (attempt + 1)))
    }
  }
}

/** 解析 `~/.mydsh/config/mcp-servers.json` 绝对路径。 */
export function resolveMcpConfigFilePath(ctx: {
  readonly dshHomePath?: (...parts: string[]) => string
  readonly mydshConfigPath?: (...parts: string[]) => string
}): string {
  if (typeof ctx.mydshConfigPath === 'function') return ctx.mydshConfigPath('mcp-servers.json')
  if (typeof ctx.dshHomePath === 'function') {
    return join(dirname(ctx.dshHomePath()), 'config', 'mcp-servers.json')
  }
  return join(homedir(), '.mydsh', 'config', 'mcp-servers.json')
}

function normalizeStoredRecord(raw: unknown): StoredMcpServerRecord | null {
  if (!isPlainRecord(raw)) return null
  const id = typeof raw.id === 'string' && SERVER_ID_PATTERN.test(raw.id) ? raw.id : null
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const transport = raw.transport
  if (!id || !name || (transport !== 'stdio' && transport !== 'http' && transport !== 'sse')) {
    return null
  }
  const command = typeof raw.command === 'string' ? raw.command.trim() : undefined
  const args = Array.isArray(raw.args)
    ? raw.args.filter((item): item is string => typeof item === 'string' && !item.includes('\0'))
    : undefined
  const cwd =
    typeof raw.cwd === 'string' && raw.cwd.trim() && !raw.cwd.includes('\0')
      ? raw.cwd.trim()
      : undefined
  const env = sanitizeStringRecord(raw.env)
  const envRefs = sanitizeCredentialRefMap(raw.envRefs)
  const url = typeof raw.url === 'string' ? raw.url.trim() : undefined
  const headers = sanitizeStringRecord(raw.headers)
  const headerRefs = sanitizeCredentialRefMap(raw.headerRefs)
  return {
    id,
    name,
    enabled: raw.enabled !== false,
    transport,
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(cwd ? { cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(Object.keys(envRefs).length > 0 ? { envRefs } : {}),
    ...(url ? { url } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(Object.keys(headerRefs).length > 0 ? { headerRefs } : {}),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  }
}

/** 将落盘配置转换为给前端展示的脱敏公开视图。 */
export function toPublicMcpServerConfig(record: StoredMcpServerRecord): PublicMcpServerConfig {
  const secretEnvKeys = record.envRefs ? Object.keys(record.envRefs) : []
  const secretHeaderKeys = record.headerRefs ? Object.keys(record.headerRefs) : []
  return {
    id: record.id,
    name: record.name,
    enabled: record.enabled,
    transport: record.transport,
    ...(record.command ? { command: record.command } : {}),
    ...(record.args ? { args: [...record.args] } : {}),
    ...(record.cwd ? { cwd: record.cwd } : {}),
    ...(record.env ? { env: { ...record.env } } : {}),
    ...(secretEnvKeys.length > 0 ? { secretEnvKeys } : {}),
    ...(record.url ? { url: record.url } : {}),
    ...(record.headers ? { headers: { ...record.headers } } : {}),
    ...(secretHeaderKeys.length > 0 ? { secretHeaderKeys } : {}),
    updatedAt: record.updatedAt,
  }
}

function validateRemoteUrl(rawUrl: unknown): string {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!url || url.length > 2048 || hasControlChars(url)) {
    throw new Error('HTTP / SSE MCP 服务必须填写有效的 http:// 或 https:// 地址')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('HTTP / SSE MCP 服务 URL 格式无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('HTTP / SSE MCP 服务仅支持 http:// 或 https:// 协议')
  }
  if (parsed.username || parsed.password) {
    throw new Error('MCP 服务 URL 不允许内嵌用户名或密码，请使用敏感请求头')
  }
  return parsed.toString()
}

function validateSaveInput(input: SaveMcpServerInput): {
  readonly name: string
  readonly transport: McpTransport
  readonly normalizedUrl?: string
} {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 80 || hasControlChars(name)) {
    throw new Error('MCP 服务名称必须为 1 到 80 个字符')
  }
  if (input.transport !== 'stdio' && input.transport !== 'http' && input.transport !== 'sse') {
    throw new Error('不支持的 MCP 传输类型')
  }
  if (input.transport === 'stdio') {
    const command = typeof input.command === 'string' ? input.command.trim() : ''
    if (!command || command.length > 512 || hasControlChars(command)) {
      throw new Error('stdio MCP 服务必须填写有效的启动命令')
    }
    if (input.args?.some(item => typeof item !== 'string' || item.includes('\0'))) {
      throw new Error('stdio MCP 启动参数包含非法控制字符')
    }
    if (input.cwd !== undefined && (input.cwd.includes('\0') || hasControlChars(input.cwd))) {
      throw new Error('stdio MCP 工作目录包含非法控制字符')
    }
    return { name, transport: 'stdio' }
  }
  const normalizedUrl = validateRemoteUrl(input.url)
  return { name, transport: input.transport, normalizedUrl }
}

interface UpsertSecretMapOptions {
  readonly serverId: string
  readonly scope: 'ENV' | 'HDR'
  readonly existingRefs: Readonly<Record<string, string>> | undefined
  readonly incomingSecrets: Readonly<Record<string, string>> | undefined
  readonly removeKeys: readonly string[] | undefined
}

function promoteSensitiveEntries(
  plainInput: Record<string, string>,
  secretInput: Readonly<Record<string, string>> | undefined,
): {
  readonly plain: Record<string, string>
  readonly secrets: Record<string, string>
} {
  const plain: Record<string, string> = {}
  const secrets: Record<string, string> = { ...secretInput }
  for (const [key, value] of Object.entries(plainInput)) {
    if (isSensitiveKey(key)) {
      if (!Object.hasOwn(secrets, key)) secrets[key] = value
    } else {
      plain[key] = value
    }
  }
  return { plain, secrets }
}

/** 管理 `~/.mydsh/config/mcp-servers.json` 与 `ctx.credentials` 凭据引用的持久化存储类。 */
export class McpConfigStore {
  private mutationChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly ctx: Context,
    readonly filePath: string,
  ) {}

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.mutationChain.then(task, task)
    this.mutationChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** 读取全部已持久化的非敏感 MCP 服务记录。 */
  async load(): Promise<StoredMcpServerRecord[]> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as unknown
      if (!isPlainRecord(raw) || !Array.isArray(raw.servers)) return []
      return raw.servers
        .map(normalizeStoredRecord)
        .filter((item): item is StoredMcpServerRecord => item !== null)
    } catch {
      return []
    }
  }

  private async writeUnlocked(servers: readonly StoredMcpServerRecord[]): Promise<void> {
    const dir = dirname(this.filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const payload: StoredMcpFile = { version: 1, servers }
    const tmp = `${this.filePath}.${randomUUID().slice(0, 8)}.tmp`
    try {
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      await renameWithRetry(tmp, this.filePath)
      if (process.platform !== 'win32') await chmod(this.filePath, 0o600).catch(() => undefined)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  }

  /** 原子写出 `mcp-servers.json` 并强制设置 POSIX `0600` 权限。 */
  write(servers: readonly StoredMcpServerRecord[]): Promise<void> {
    return this.runSerialized(() => this.writeUnlocked(servers))
  }

  private async unsetCredentialRefs(refs: readonly string[]): Promise<void> {
    const credentials = this.ctx.get('credentials')
    if (!credentials) return
    for (const refName of refs) {
      if (!CREDENTIAL_REF_PATTERN.test(refName)) continue
      // oxlint-disable-next-line no-await-in-loop -- 串行清理凭据避免 credentials.yaml 并发写锁竞争。
      await credentials.unset(credentialRef(refName)).catch(() => undefined)
    }
  }

  private async upsertSecretMap(options: UpsertSecretMapOptions): Promise<Record<string, string>> {
    const { serverId, scope, existingRefs, incomingSecrets, removeKeys } = options
    const nextRefs: Record<string, string> = { ...existingRefs }
    const toRemove: string[] = []
    for (const key of removeKeys ?? []) {
      const refName = nextRefs[key]
      delete nextRefs[key]
      if (refName) toRemove.push(refName)
    }
    if (toRemove.length > 0) await this.unsetCredentialRefs(toRemove)
    const credentials = this.ctx.get('credentials')
    for (const [key, secretValue] of Object.entries(incomingSecrets ?? {})) {
      const cleanKey = key.trim()
      if (!cleanKey || FORBIDDEN_RECORD_KEYS.has(cleanKey) || !secretValue) continue
      const refName = nextRefs[cleanKey] ?? makeCredentialRefName(serverId, scope, cleanKey)
      if (!credentials) {
        throw new Error('凭据服务未就绪，无法安全保存 MCP 敏感密钥')
      }
      // oxlint-disable-next-line no-await-in-loop -- 串行写入受保护 credentials.yaml。
      await credentials.set(credentialRef(refName), secretValue)
      nextRefs[cleanKey] = refName
    }
    return nextRefs
  }

  /** 新增或更新单条 MCP 配置，服务端强制剥离敏感字段写入 `credentials.yaml` 并清理跨传输孤儿凭据。 */
  save(input: SaveMcpServerInput): Promise<StoredMcpServerRecord> {
    return this.runSerialized(async () => {
      const { name, transport, normalizedUrl } = validateSaveInput(input)
      const current = await this.load()
      const existing = input.id ? current.find(item => item.id === input.id) : undefined
      if (!existing && current.length >= MAX_SERVERS) {
        throw new Error(`最多支持配置 ${String(MAX_SERVERS)} 个 MCP 服务`)
      }
      const id = existing?.id ?? `mcp-${randomUUID().slice(0, 12)}`
      const envPromoted = promoteSensitiveEntries(
        sanitizeStringRecord(input.env),
        sanitizeStringRecord(input.secretEnv),
      )
      const headerPromoted = promoteSensitiveEntries(
        sanitizeStringRecord(input.headers, { rejectHeaderControl: true }),
        sanitizeStringRecord(input.secretHeaders, { rejectHeaderControl: true }),
      )

      let envRefs: Record<string, string> = {}
      let headerRefs: Record<string, string> = {}
      if (transport === 'stdio') {
        envRefs = await this.upsertSecretMap({
          serverId: id,
          scope: 'ENV',
          existingRefs: existing?.envRefs,
          incomingSecrets: envPromoted.secrets,
          removeKeys: input.removeSecretEnvKeys,
        })
        if (existing?.headerRefs) {
          await this.unsetCredentialRefs(Object.values(existing.headerRefs))
        }
      } else {
        headerRefs = await this.upsertSecretMap({
          serverId: id,
          scope: 'HDR',
          existingRefs: existing?.headerRefs,
          incomingSecrets: headerPromoted.secrets,
          removeKeys: input.removeSecretHeaderKeys,
        })
        if (existing?.envRefs) {
          await this.unsetCredentialRefs(Object.values(existing.envRefs))
        }
      }

      for (const secretKey of Object.keys(envRefs)) delete envPromoted.plain[secretKey]
      for (const secretKey of Object.keys(headerRefs)) delete headerPromoted.plain[secretKey]

      const record: StoredMcpServerRecord = {
        id,
        name,
        enabled: input.enabled,
        transport,
        ...(transport === 'stdio'
          ? {
              command: input.command!.trim(),
              args: [...(input.args ?? [])],
              ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
              ...(Object.keys(envPromoted.plain).length > 0 ? { env: envPromoted.plain } : {}),
              ...(Object.keys(envRefs).length > 0 ? { envRefs } : {}),
            }
          : {
              url: normalizedUrl!,
              ...(Object.keys(headerPromoted.plain).length > 0
                ? { headers: headerPromoted.plain }
                : {}),
              ...(Object.keys(headerRefs).length > 0 ? { headerRefs } : {}),
            }),
        updatedAt: Date.now(),
      }
      const nextList = existing
        ? current.map(item => (item.id === id ? record : item))
        : [...current, record]
      await this.writeUnlocked(nextList)
      return record
    })
  }

  /** 串行更新单条 MCP 服务的启用状态。 */
  setEnabled(id: string, enabled: boolean): Promise<StoredMcpServerRecord> {
    return this.runSerialized(async () => {
      const records = await this.load()
      const target = records.find(item => item.id === id)
      if (!target) throw new Error('未找到指定的 MCP 服务配置')
      const updated: StoredMcpServerRecord = { ...target, enabled, updatedAt: Date.now() }
      await this.writeUnlocked(records.map(item => (item.id === id ? updated : item)))
      return updated
    })
  }

  /** 删除单条 MCP 服务配置并同步清理其关联的所有 `credentials.yaml` 密钥引用。 */
  remove(id: string): Promise<boolean> {
    return this.runSerialized(async () => {
      const current = await this.load()
      const target = current.find(item => item.id === id)
      if (!target) return false
      await this.unsetCredentialRefs([
        ...Object.values(target.envRefs ?? {}),
        ...Object.values(target.headerRefs ?? {}),
      ])
      await this.writeUnlocked(current.filter(item => item.id !== id))
      return true
    })
  }

  /** 在内存临时解析某条 MCP 服务的完整环境变量或请求头（仅用于启动子进程或发起出站请求）。 */
  async resolveSecretsForServer(record: StoredMcpServerRecord): Promise<{
    readonly env: Record<string, string>
    readonly headers: Record<string, string>
  }> {
    const env: Record<string, string> = { ...record.env }
    const headers: Record<string, string> = { ...record.headers }
    const credentials = this.ctx.get('credentials')
    if (credentials) {
      for (const [key, refName] of Object.entries(record.envRefs ?? {})) {
        if (!CREDENTIAL_REF_PATTERN.test(refName)) continue
        // oxlint-disable-next-line no-await-in-loop -- 按引用解析密钥。
        const hit = await credentials.resolve(credentialRef(refName))
        if (hit?.value) env[key] = hit.value
      }
      for (const [key, refName] of Object.entries(record.headerRefs ?? {})) {
        if (!CREDENTIAL_REF_PATTERN.test(refName)) continue
        // oxlint-disable-next-line no-await-in-loop -- 按引用解析密钥。
        const hit = await credentials.resolve(credentialRef(refName))
        if (hit?.value) headers[key] = hit.value
      }
    }
    return { env, headers }
  }
}
