/**
 * 数据库连接档案存储模型与输入边界校验器：管理凭据记录键、UUID 校验、TLS 证书核验、
 * 旧版记录归一化以及 SQLite/元数据行映射。
 * 运行在后台 Runtime，纯转换与校验逻辑，无状态或持久资源。
 */
import { X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import { credentialKey, type CredentialKey } from '@deepseek-ai/dsh-credentials'
import type {
  DatabaseAgentAccess,
  DatabaseColumn,
  DatabaseEngine,
  DatabaseProfile,
  DatabaseTable,
  SaveDatabaseProfile,
} from '../types.d.ts'
import { normalizeAgentAccess } from './agent-policy.ts'
import {
  hasAsciiControlChar,
  isNetworkEngine,
  normalizeEngine,
  quoteIdentifier,
} from './dialect.ts'

/** 凭据库中保存数据库连接记录的统一键前缀。 */
export const DATABASE_RECORD_PREFIX = 'mydsh-database/connection-'

/** 单个工作区允许保存的数据库连接条数上限。 */
export const DATABASE_MAX_CONNECTIONS = 200

/** 持久化在 `CredentialProvider` 中的数据库连接记录格式。 */
export interface StoredDatabaseRecord {
  version: 1
  profile: Omit<
    DatabaseProfile,
    'credentialConfigured' | 'tlsEnabled' | 'agentAccess' | 'engine' | 'filePath'
  > & {
    engine?: DatabaseEngine
    filePath?: string | null
    tlsEnabled?: boolean
    agentAccess?: DatabaseAgentAccess
  }
  secret?: unknown
}

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const HOST_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u
const PEM_CERT_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu
const MAX_TLS_CA_BYTES = 128 * 1024

/** 校验连接标识是否为合法 UUID 并返回对应的凭据记录键。 */
export function databaseCredentialKey(id: string): CredentialKey {
  if (!UUID_PATTERN.test(id)) throw new Error('数据库连接标识无效')
  return credentialKey('mydsh-database', `connection-${id}`)
}

/** 将持久化记录投影为不含密码与密文的公开连接档案，兼容旧版缺省引擎与 TLS 开关。 */
export function toPublicDatabaseProfile(stored: StoredDatabaseRecord): DatabaseProfile {
  const { profile, secret } = stored
  const engine = normalizeEngine(profile.engine)
  const network = isNetworkEngine(engine)
  return {
    id: profile.id,
    revision: profile.revision,
    engine,
    name: profile.name,
    host: network ? profile.host : '',
    port: network ? profile.port : 0,
    username: network ? profile.username : '',
    database: network ? profile.database : null,
    filePath: engine === 'sqlite' ? (profile.filePath ?? null) : null,
    tlsEnabled: network ? (profile.tlsEnabled ?? true) : false,
    tlsServerName: network ? profile.tlsServerName : '',
    tlsCa: network ? profile.tlsCa : '',
    sshConnectionId: network ? profile.sshConnectionId : null,
    environment: profile.environment,
    projectId: profile.projectId,
    disabled: profile.disabled,
    credentialConfigured: engine === 'sqlite' ? true : secret !== undefined,
    agentAccess: normalizeAgentAccess(profile.agentAccess, engine),
  }
}

function validateTlsSettings(
  value: Omit<SaveDatabaseProfile, 'id' | 'revision' | 'password'>,
): void {
  if (!value.tlsEnabled) return
  const identity = value.tlsServerName || value.host
  const validHostname =
    isIP(identity) !== 0 || identity.split('.').every(label => HOST_LABEL_PATTERN.test(label))
  if (!validHostname) {
    throw new Error('TLS 校验名称必须是有效的主机名或 IP 地址')
  }
  if (!value.tlsCa.trim()) return
  const blocks = value.tlsCa.match(PEM_CERT_BLOCK)
  const leftover = value.tlsCa.replace(PEM_CERT_BLOCK, '').trim()
  if (!blocks || blocks.length === 0 || leftover.length > 0) {
    throw new Error('TLS CA 必须是 PEM 证书，不能包含私钥或其他内容')
  }
  try {
    for (const pem of blocks) {
      const cert = new X509Certificate(pem)
      if (!cert.raw.length) throw new Error('证书内容为空')
    }
  } catch {
    throw new Error('TLS CA 证书无法解析')
  }
}

function validateSqliteProfileFields(
  value: Omit<SaveDatabaseProfile, 'id' | 'revision' | 'password'>,
): void {
  const valid =
    typeof value.filePath === 'string' &&
    value.filePath.trim().length > 0 &&
    value.filePath.length <= 4096 &&
    typeof value.tlsEnabled === 'boolean' &&
    !value.tlsEnabled &&
    value.sshConnectionId === null
  if (!valid) {
    throw new Error('SQLite 连接必须指定有效本地文件路径，且不能启用 TLS 或 SSH 隧道')
  }
}

function validateNetworkProfileFields(
  value: Omit<SaveDatabaseProfile, 'id' | 'revision' | 'password'>,
  engine: DatabaseEngine,
): void {
  const validHost =
    typeof value.host === 'string' &&
    value.host.length > 0 &&
    value.host.length <= 253 &&
    !/[\s/@?#]/u.test(value.host) &&
    !hasAsciiControlChar(value.host)
  const validPort = Number.isInteger(value.port) && value.port >= 1 && value.port <= 65_535
  const validUser =
    typeof value.username === 'string' &&
    value.username.length > 0 &&
    value.username.length <= 128 &&
    !hasAsciiControlChar(value.username)
  const validTlsFields =
    typeof value.tlsEnabled === 'boolean' &&
    typeof value.tlsServerName === 'string' &&
    value.tlsServerName.length <= 253 &&
    typeof value.tlsCa === 'string' &&
    Buffer.byteLength(value.tlsCa) <= MAX_TLS_CA_BYTES
  const validSsh = value.sshConnectionId === null || UUID_PATTERN.test(value.sshConnectionId)
  if (!validHost || !validPort || !validUser || !validTlsFields || !validSsh) {
    throw new Error('请检查数据库名称、目标地址、端口、账号和 TLS 设置')
  }
  if (value.database !== null) quoteIdentifier(value.database, engine)
  validateTlsSettings(value)
}

/**
 * 校验新建或保存数据库连接时的全部公开配置字段，并返回规范化后的引擎类型。
 * @throws 字段类型、长度、端口、TLS PEM 或模型访问策略不合法时抛出中文错误。
 */
export function validateDatabaseProfileInput(
  value: Omit<SaveDatabaseProfile, 'id' | 'revision' | 'password'>,
): DatabaseEngine {
  const validCommon =
    Boolean(value) &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    value.name.length <= 100 &&
    typeof value.environment === 'string' &&
    value.environment.length <= 40 &&
    typeof value.disabled === 'boolean' &&
    (value.projectId === null ||
      (typeof value.projectId === 'string' && value.projectId.length <= 512))
  if (!validCommon) throw new Error('请检查连接名称、环境及启用状态')
  const engine = normalizeEngine(value.engine)
  if (engine === 'sqlite') validateSqliteProfileFields(value)
  else validateNetworkProfileFields(value, engine)
  if ('agentAccess' in value && value.agentAccess !== undefined) {
    normalizeAgentAccess(value.agentAccess, engine)
  }
  return engine
}

/** 校验从凭据存储读回的原始记录结构，兼容旧版缺失 `tlsEnabled` 的连接档案。 */
export function parseStoredDatabaseRecord(id: string, record: unknown): StoredDatabaseRecord {
  const entry = record as { kind?: unknown; payload?: unknown } | undefined
  const value = entry?.kind === 'grant' ? (entry.payload as StoredDatabaseRecord) : undefined
  const valid =
    Boolean(value) &&
    value?.version === 1 &&
    Boolean(value.profile) &&
    value.profile.id === id &&
    Number.isSafeInteger(value.profile.revision) &&
    value.profile.revision >= 1
  if (!valid || !value) throw new Error('数据库连接记录不存在或格式无效')
  validateDatabaseProfileInput({ ...value.profile, tlsEnabled: value.profile.tlsEnabled ?? true })
  return value
}

/** 组装待写入凭据库的标准化连接记录载荷。 */
export function buildStoredDatabaseRecord(input: {
  id: string
  revision: number
  engine: DatabaseEngine
  request: SaveDatabaseProfile
  sqlitePath: string | null
  secret: unknown
  agentAccess: DatabaseAgentAccess
}): StoredDatabaseRecord {
  const { id, revision, engine, request, sqlitePath, secret, agentAccess } = input
  const isSqlite = engine === 'sqlite'
  return {
    version: 1,
    ...(secret === undefined ? {} : { secret }),
    profile: {
      id,
      revision,
      engine,
      name: request.name.trim(),
      host: isSqlite ? '' : request.host,
      port: isSqlite ? 0 : request.port,
      username: isSqlite ? '' : request.username,
      database: isSqlite ? null : request.database,
      filePath: sqlitePath,
      tlsEnabled: isSqlite ? false : request.tlsEnabled,
      tlsServerName: isSqlite ? '' : request.tlsServerName,
      tlsCa: isSqlite ? '' : request.tlsCa,
      sshConnectionId: isSqlite ? null : request.sshConnectionId,
      environment: request.environment.trim(),
      projectId: request.projectId,
      disabled: request.disabled,
      agentAccess,
    },
  }
}

/** 将 SQLite `PRAGMA table_info` 返回行转换为统一列元数据对象。 */
export function parseSqliteColumnRow(row: (string | null)[]): DatabaseColumn {
  const type = row[2] ?? ''
  const isPrimaryKey = row[5] !== '0'
  // SQLite 的 INTEGER PRIMARY KEY 隐式映射到 rowid，即使 notnull 为 0 也不允许写入 NULL。
  const isRowIdPrimaryKey = isPrimaryKey && type.trim().toUpperCase() === 'INTEGER'
  return {
    name: row[1]!,
    type,
    nullable: row[3] === '0' && !isRowIdPrimaryKey,
    key: isPrimaryKey ? 'PRI' : '',
  }
}

/** 将底层元数据表的 `TABLE_TYPE` 文本归一为桌面对象树节点类别。 */
export function tableKindFromType(tableType: string | null | undefined): DatabaseTable['kind'] {
  if (tableType === 'VIEW') return 'view'
  if (tableType === 'MATERIALIZED VIEW') return 'materialized_view'
  return 'table'
}
