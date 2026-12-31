/**
 * 主进程扩展 Remote 端点白名单与 SSH/数据库桌面参数边界校验器。
 * 运行在 Electron 主进程；在请求离开主进程进入后台 Runtime 之前复核方法白名单、
 * 字段结构与数值范围，拦截未授权核心命名空间与非法 SQLite/SSH 载荷，无内部持久状态。
 */

import { isAbsolute } from 'node:path'
import { isRecord, type UnknownRecord } from '../../shared/validation.ts'
import { checkAcpArguments } from './acp-arguments.ts'
import { checkDatabaseAgentAccess, checkSshAgentAccess } from './connection-access-arguments.ts'

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const SSH_FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/u
const REMOTE_ENDPOINT_PATTERN = /^[A-Za-z][\w.-]*\/[A-Za-z][\w.-]*$/u
const MAX_ENDPOINT_LENGTH = 256
const MAX_CONFIG_JSON_BYTES = 256 * 1024
const MAX_SECRET_LENGTH = 65_536
const MAX_SSH_INPUT_BYTES = 65_536
const MAX_SQL_BYTES = 64 * 1024
const MAX_IDENTIFIER_LENGTH = 64
const MAX_SQLITE_PATH_LENGTH = 4_096

const SSH_METHOD_FIELDS: Readonly<Record<string, readonly string[]>> = {
  status: [],
  save: ['request'],
  importKey: ['id', 'revision'],
  remove: ['id', 'revision'],
  trustHost: ['id', 'revision', 'fingerprint'],
  resetHost: ['id', 'revision'],
  connect: ['id', 'testOnly', 'columns', 'rows'],
  input: ['id', 'data'],
  resize: ['id', 'columns', 'rows'],
  close: ['id'],
  closeAll: [],
  events: ['id'],
}

const SSH_SAVE_ALLOWED_FIELDS = new Set([
  'id',
  'revision',
  'name',
  'host',
  'port',
  'username',
  'auth',
  'environment',
  'projectId',
  'disabled',
  'password',
  'passphrase',
  'agentAccess',
])

const DATABASE_METHOD_FIELDS: Readonly<Record<string, readonly string[]>> = {
  status: [],
  pickSqliteFile: [],
  save: ['request'],
  remove: ['id', 'revision'],
  test: ['id'],
  databases: ['id'],
  schemas: ['id', 'catalog'],
  tables: ['id', 'catalog', 'schema'],
  columns: ['id', 'catalog', 'schema', 'table'],
  preview: ['id', 'catalog', 'schema', 'table', 'page', 'pageSize'],
  query: ['id', 'catalog', 'schema', 'sql'],
  close: ['id'],
  closeAll: [],
}

const DATABASE_SAVE_ALLOWED_FIELDS = new Set([
  'id',
  'revision',
  'engine',
  'name',
  'host',
  'port',
  'username',
  'database',
  'filePath',
  'tlsEnabled',
  'tlsServerName',
  'tlsCa',
  'sshConnectionId',
  'environment',
  'projectId',
  'disabled',
  'password',
  'agentAccess',
])

const DATABASE_ENGINES = new Set(['mysql', 'mariadb', 'postgresql', 'sqlite'])
const ALLOWED_MYDSH_REMOTE_NAMESPACES = new Set(['mydshSsh', 'mydshDatabase', 'mydshAcp'])

// 渲染层主工作台与内置 ChatGPT 订阅页经 `mydsh:remote` 访问的最小精确端点白名单；
// 其余核心命名空间端点继续拦截，避免绕过主进程 `host-ipc-controller` 载荷校验。
const ALLOWED_EXACT_CORE_REMOTE_ENDPOINTS = new Set([
  'session/list',
  'session/follow',
  'fileUploads/upload',
  'chatgpt/status',
  'chatgpt/connect',
  'chatgpt/refresh',
  'chatgpt/disconnect',
  'chatgpt/forget',
  'chatgpt/acknowledgePlanUse',
  'chatgpt/cancel',
])

// 核心 Gateway 内置命名空间必须经主进程窄接口（host-client / host-ipc-controller）校验进入，
// 防止通过通用扩展 Remote 桥绕过载荷白名单与项目权限同步；用户扩展可调用自有命名空间与受控公开端点。
const BLOCKED_CORE_REMOTE_NAMESPACES = new Set([
  'settings',
  'credentials',
  'authorization',
  'workspace',
  'directoryPicker',
  'chatgpt',
  'connection',
  'connection.authentication',
  'commands',
  'approval',
  'userQuestions',
  'permissionPresets',
  'fileUpload',
  'fileUploads',
  'llm',
  'goals',
  'subagents',
  'subagentModelSelection',
  'agents',
  'agentLoop',
  'tools',
  'systemPrompt',
  'sessionData',
  'sessionPersistence',
  'sessionProjections',
  'sessionProjectionCache',
  'sessionTitle',
  'sessionLogDeepSeek',
  'workingDirectory',
  'fileReferences',
  'sessionReferenceResolver',
  'deepseekLlmApiExtensions',
  'tokenMeter',
  'invariants',
])

/** 经过主进程白名单与载荷边界校验的 Remote 请求结构。 */
export interface ValidatedRemoteRequest {
  readonly endpoint: string
  readonly payload: { readonly args: UnknownRecord }
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

function isPositiveRevision(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 1
}

function isValidPort(value: unknown): boolean {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65_535
}

function isValidShortIdentifier(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_IDENTIFIER_LENGTH &&
    !value.includes('\0')
  )
}

function hasExactMethodFields(
  fieldsMap: Readonly<Record<string, readonly string[]>>,
  method: string,
  args: UnknownRecord,
): boolean {
  if (!Object.hasOwn(fieldsMap, method)) return false
  const expected = fieldsMap[method]
  if (expected === undefined || Object.keys(args).length !== expected.length) return false
  return expected.every(field => Object.hasOwn(args, field))
}

function assertValidSshSaveRequest(rawRequest: unknown): void {
  if (!isRecord(rawRequest)) throw new Error('SSH 配置必须是对象')
  if (Object.hasOwn(rawRequest, 'agentAccess')) {
    checkSshAgentAccess(rawRequest.agentAccess)
  }
  const hasUnknownKey = Object.keys(rawRequest).some(field => !SSH_SAVE_ALLOWED_FIELDS.has(field))
  const hasRequiredStrings = ['name', 'host', 'username', 'auth', 'environment'].every(
    field => typeof rawRequest[field] === 'string',
  )
  const hasInvalidSecret = ['password', 'passphrase'].some(
    field =>
      Object.hasOwn(rawRequest, field) &&
      (typeof rawRequest[field] !== 'string' ||
        (rawRequest[field] as string).length > MAX_SECRET_LENGTH),
  )
  const hasValidIdentity =
    (rawRequest.id === null || isUuid(rawRequest.id)) &&
    (rawRequest.revision === null || isPositiveRevision(rawRequest.revision)) &&
    (rawRequest.projectId === null || typeof rawRequest.projectId === 'string')

  if (
    hasUnknownKey ||
    !hasRequiredStrings ||
    hasInvalidSecret ||
    !hasValidIdentity ||
    !isValidPort(rawRequest.port) ||
    typeof rawRequest.disabled !== 'boolean' ||
    Buffer.byteLength(JSON.stringify(rawRequest)) > MAX_CONFIG_JSON_BYTES
  ) {
    throw new Error('SSH 配置字段或数值无效')
  }
}

function checkSshArguments(method: string, args: UnknownRecord): void {
  if (!hasExactMethodFields(SSH_METHOD_FIELDS, method, args)) {
    throw new Error('SSH 桌面方法或参数不在允许范围内')
  }
  if (Object.hasOwn(args, 'id') && !isUuid(args.id)) {
    throw new Error('SSH 连接或终端标识无效')
  }
  if (Object.hasOwn(args, 'revision') && !isPositiveRevision(args.revision)) {
    throw new Error('SSH 配置版本无效')
  }
  if (
    Object.hasOwn(args, 'fingerprint') &&
    (typeof args.fingerprint !== 'string' || !SSH_FINGERPRINT_PATTERN.test(args.fingerprint))
  ) {
    throw new Error('SSH 主机指纹无效')
  }
  if (Object.hasOwn(args, 'testOnly') && typeof args.testOnly !== 'boolean') {
    throw new Error('SSH 连接操作无效')
  }
  if (Object.hasOwn(args, 'columns')) {
    const validCols =
      Number.isInteger(args.columns) && Number(args.columns) >= 2 && Number(args.columns) <= 500
    const validRows =
      Number.isInteger(args.rows) && Number(args.rows) >= 1 && Number(args.rows) <= 200
    if (!validCols || !validRows) throw new Error('SSH 终端尺寸无效')
  }
  if (
    Object.hasOwn(args, 'data') &&
    (typeof args.data !== 'string' || Buffer.byteLength(args.data) > MAX_SSH_INPUT_BYTES)
  ) {
    throw new Error('SSH 终端输入无效或超过上限')
  }
  if (Object.hasOwn(args, 'request')) {
    assertValidSshSaveRequest(args.request)
  }
}

function assertValidSqliteSaveFields(request: UnknownRecord): void {
  const path = request.filePath
  const validPath =
    typeof path === 'string' &&
    path.trim().length > 0 &&
    path.length <= MAX_SQLITE_PATH_LENGTH &&
    !path.includes('\0') &&
    isAbsolute(path)
  if (
    Object.hasOwn(request, 'password') ||
    !validPath ||
    request.host !== '' ||
    request.username !== '' ||
    request.port !== 0 ||
    request.tlsEnabled !== false ||
    request.tlsServerName !== '' ||
    request.tlsCa !== '' ||
    request.sshConnectionId !== null ||
    request.database !== null
  ) {
    throw new Error('SQLite 本地数据库路径或附属参数无效')
  }
}

function assertValidNetworkDatabaseSaveFields(request: UnknownRecord): void {
  const hasInvalidFilePath = Object.hasOwn(request, 'filePath') && request.filePath !== null
  const hasStrings = ['host', 'username', 'tlsServerName', 'tlsCa'].every(
    field => typeof request[field] === 'string',
  )
  const hasValidSsh = request.sshConnectionId === null || isUuid(request.sshConnectionId)
  const hasValidDatabase = request.database === null || typeof request.database === 'string'
  if (
    hasInvalidFilePath ||
    !hasStrings ||
    !isValidPort(request.port) ||
    !hasValidSsh ||
    !hasValidDatabase ||
    typeof request.tlsEnabled !== 'boolean'
  ) {
    throw new Error('数据库配置字段或数值无效')
  }
}

function assertValidDatabaseSaveRequest(rawRequest: unknown): void {
  if (!isRecord(rawRequest)) throw new Error('数据库配置必须是对象')
  if (Object.hasOwn(rawRequest, 'agentAccess')) {
    checkDatabaseAgentAccess(rawRequest.agentAccess)
  }
  const engine = rawRequest.engine === undefined ? 'mysql' : rawRequest.engine
  if (typeof engine !== 'string' || !DATABASE_ENGINES.has(engine)) {
    throw new Error('不支持的数据库类型')
  }
  const hasUnknownKey = Object.keys(rawRequest).some(
    field => !DATABASE_SAVE_ALLOWED_FIELDS.has(field),
  )
  const hasInvalidPassword =
    Object.hasOwn(rawRequest, 'password') &&
    (typeof rawRequest.password !== 'string' || rawRequest.password.length > MAX_SECRET_LENGTH)
  const hasValidCommonFields =
    (rawRequest.id === null || isUuid(rawRequest.id)) &&
    (rawRequest.revision === null || isPositiveRevision(rawRequest.revision)) &&
    typeof rawRequest.name === 'string' &&
    typeof rawRequest.environment === 'string' &&
    typeof rawRequest.disabled === 'boolean' &&
    (rawRequest.projectId === null || typeof rawRequest.projectId === 'string')

  if (
    hasUnknownKey ||
    hasInvalidPassword ||
    !hasValidCommonFields ||
    Buffer.byteLength(JSON.stringify(rawRequest)) > MAX_CONFIG_JSON_BYTES
  ) {
    throw new Error('数据库配置字段或数值无效')
  }
  if (engine === 'sqlite') {
    assertValidSqliteSaveFields(rawRequest)
  } else {
    assertValidNetworkDatabaseSaveFields(rawRequest)
  }
}

function checkDatabaseArguments(method: string, args: UnknownRecord): void {
  if (!hasExactMethodFields(DATABASE_METHOD_FIELDS, method, args)) {
    throw new Error('数据库桌面方法或参数不在允许范围内')
  }
  if (Object.hasOwn(args, 'id') && !isUuid(args.id)) {
    throw new Error('数据库连接标识无效')
  }
  if (Object.hasOwn(args, 'revision') && !isPositiveRevision(args.revision)) {
    throw new Error('数据库配置版本无效')
  }
  if (
    Object.hasOwn(args, 'catalog') &&
    args.catalog !== null &&
    !isValidShortIdentifier(args.catalog)
  ) {
    throw new Error('数据库实例名称无效')
  }
  if (
    Object.hasOwn(args, 'schema') &&
    !(method === 'query' && args.schema === null) &&
    !isValidShortIdentifier(args.schema)
  ) {
    throw new Error('数据库名称无效')
  }
  if (Object.hasOwn(args, 'table') && !isValidShortIdentifier(args.table)) {
    throw new Error('数据表名称无效')
  }
  if (Object.hasOwn(args, 'page')) {
    const validPage =
      Number.isSafeInteger(args.page) && Number(args.page) >= 0 && Number(args.page) <= 1_000_000
    const validPageSize =
      Number.isSafeInteger(args.pageSize) &&
      Number(args.pageSize) >= 1 &&
      Number(args.pageSize) <= 1_000
    if (!validPage || !validPageSize) throw new Error('数据库分页参数无效')
  }
  if (
    Object.hasOwn(args, 'sql') &&
    (typeof args.sql !== 'string' || Buffer.byteLength(args.sql) > MAX_SQL_BYTES)
  ) {
    throw new Error('SQL 超过大小限制')
  }
  if (Object.hasOwn(args, 'request')) {
    assertValidDatabaseSaveRequest(args.request)
  }
}

/**
 * 校验扩展 Remote 端点是否位于允许的公开业务或精确白名单内，拦截核心内部与未放行命名空间。
 */
export function isPermittedRemoteEndpoint(endpoint: string): boolean {
  const slashIndex = endpoint.indexOf('/')
  if (slashIndex <= 0) return false
  if (ALLOWED_EXACT_CORE_REMOTE_ENDPOINTS.has(endpoint)) return true
  const namespace = endpoint.slice(0, slashIndex)
  if (/^mydsh/iu.test(namespace)) {
    return ALLOWED_MYDSH_REMOTE_NAMESPACES.has(namespace)
  }
  if (namespace === 'session') return false
  return !BLOCKED_CORE_REMOTE_NAMESPACES.has(namespace)
}

/**
 * 校验扩展 Remote 调用的端点与参数对象，并对 `mydshSsh`、`mydshDatabase`、`mydshAcp` 施加细粒度边界检查。
 * @throws 端点不在白名单、参数不是普通对象或业务字段不合法时抛出中文错误。
 */
export function parseRemoteRequest(endpoint: unknown, args: unknown): ValidatedRemoteRequest {
  if (
    typeof endpoint !== 'string' ||
    endpoint.length > MAX_ENDPOINT_LENGTH ||
    !REMOTE_ENDPOINT_PATTERN.test(endpoint) ||
    !isPermittedRemoteEndpoint(endpoint)
  ) {
    throw new Error('插件 Remote 方法不在公开业务范围内')
  }
  if (!isRecord(args)) {
    throw new Error('插件 Remote 参数必须是对象')
  }
  if (endpoint.startsWith('mydshSsh/')) {
    checkSshArguments(endpoint.slice('mydshSsh/'.length), args)
  } else if (endpoint.startsWith('mydshDatabase/')) {
    checkDatabaseArguments(endpoint.slice('mydshDatabase/'.length), args)
  } else if (endpoint.startsWith('mydshAcp/')) {
    checkAcpArguments(endpoint.slice('mydshAcp/'.length), args)
  }
  return { endpoint, payload: { args } }
}
