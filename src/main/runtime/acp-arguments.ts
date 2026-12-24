/**
 * 主进程 `mydshAcp/*` Remote 参数校验器：复核方法白名单、字段集合、值边界与危险启动参数。
 * 运行在 Electron 主进程；仅做纯校验，不持有任何进程或文件状态。
 */
import { parseDesktopImageAttachments } from '../../shared/image-attachments.ts'
import { boundedString, isRecord } from '../../shared/validation.ts'

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
// 与后台存储一致，接受内置标识、UUID 及手改配置的安全短标识，同时阻断路径穿越与分隔符。
const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const ALLOWED_DOMAINS = new Set([
  'database',
  'ssh',
  'browser',
  'computer',
  'sessions',
  'subagents',
  'github',
])
const FORBIDDEN_ARG_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--dangerously_skip_permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously_bypass_approvals_and_sandbox',
  '--yolo',
  '-y',
])

function isForbiddenAcpArg(rawArg: string): boolean {
  const normalized = rawArg.trim().toLowerCase()
  const flag = normalized.split('=', 1)[0] ?? normalized
  if (FORBIDDEN_ARG_FLAGS.has(flag)) return true
  if (normalized === 'bypasspermissions' || normalized === '--permission-mode=bypasspermissions') {
    return true
  }
  return false
}

const ACP_FIELDS: Record<string, readonly string[]> = {
  status: [],
  setEnabled: ['enabled'],
  probeProfile: ['profileId'],
  accountQuota: ['profileId', 'force'],
  installBuiltinCli: ['profileId'],
  authenticate: ['profileId', 'methodId'],
  logout: ['profileId'],
  saveProfile: ['request'],
  removeProfile: ['id', 'revision'],
  listSessions: ['request'],
  createSession: ['request'],
  openSession: ['request'],
  prompt: ['sessionId', 'text'],
  steerPrompt: ['sessionId', 'text'],
  updateQueue: ['request'],
  readQueueItem: ['request'],
  cancel: ['sessionId'],
  respondPermission: ['request'],
  respondInteraction: ['request'],
  setModel: ['sessionId', 'modelId'],
  setThoughtLevel: ['sessionId', 'thoughtLevelId'],
  setMode: ['sessionId', 'modeId'],
  setTurbo: ['sessionId', 'enabled'],
  closeSession: ['sessionId'],
  deleteSession: ['request'],
  closeAll: [],
  events: ['sessionId'],
}

function assertAllowedFields(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  errorMessage: string,
): void {
  const allowed = new Set([...required, ...optional])
  const keys = Object.keys(record)
  if (
    required.some(field => !Object.hasOwn(record, field)) ||
    keys.some(key => !allowed.has(key))
  ) {
    throw new Error(errorMessage)
  }
}

function checkDomains(value: unknown): void {
  if (!Array.isArray(value) || value.length > 4) {
    throw new Error('ACP 外围工具域列表无效')
  }
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !ALLOWED_DOMAINS.has(item) || seen.has(item)) {
      throw new Error('ACP 外围工具域包含无效或重复项')
    }
    seen.add(item)
  }
}

function hasDisallowedControlChars(value: string): boolean {
  return value.includes('\r') || value.includes('\n') || value.includes('\0')
}

function checkProfileSaveRequest(value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 引擎配置必须是对象')
  assertAllowedFields(
    value,
    ['id', 'revision', 'name', 'command', 'args', 'sandbox', 'defaultDomains', 'disabled'],
    [],
    'ACP 引擎配置字段不在允许范围内',
  )
  if (value.id !== null && (typeof value.id !== 'string' || !PROFILE_ID_PATTERN.test(value.id))) {
    throw new Error('ACP 引擎配置标识无效')
  }
  if (
    value.revision !== null &&
    (!Number.isSafeInteger(value.revision) || Number(value.revision) < 1)
  ) {
    throw new Error('ACP 引擎配置版本无效')
  }
  if (
    !boundedString(value.name, 80)?.trim() ||
    !boundedString(value.command, 512)?.trim() ||
    hasDisallowedControlChars(String(value.command))
  ) {
    throw new Error('ACP 引擎名称或可执行命令无效')
  }
  if (!Array.isArray(value.args) || value.args.length > 32) {
    throw new Error('ACP 启动参数数量无效')
  }
  for (const arg of value.args) {
    if (typeof arg !== 'string' || arg.length > 512 || hasDisallowedControlChars(arg)) {
      throw new Error('ACP 启动参数包含非法字符或超过上限')
    }
    if (isForbiddenAcpArg(arg)) {
      throw new Error('ACP 配置禁止携带跳过权限确认参数')
    }
  }
  if (typeof value.sandbox !== 'boolean' || typeof value.disabled !== 'boolean') {
    throw new Error('ACP 引擎开关参数无效')
  }
  checkDomains(value.defaultDomains)
}

const SESSION_REQUEST_FIELDS: Readonly<Record<string, readonly string[]>> = {
  listSessions: ['profileId', 'projectId', 'workspaceId'],
  createSession: ['profileId', 'projectId', 'workspaceId', 'enabledDomains'],
  openSession: [
    'profileId',
    'remoteSessionId',
    'projectId',
    'workspaceId',
    'title',
    'enabledDomains',
  ],
}

function checkSessionRequest(method: string, value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 会话请求参数必须是对象')
  const expected = SESSION_REQUEST_FIELDS[method]
  if (!expected) throw new Error('ACP 会话请求方法不受支持')
  assertAllowedFields(
    value,
    expected,
    method === 'openSession' ? ['updatedAt'] : [],
    'ACP 会话请求字段不在允许范围内',
  )
  if (typeof value.profileId !== 'string' || !PROFILE_ID_PATTERN.test(value.profileId)) {
    throw new Error('ACP 引擎配置标识无效')
  }
  if (!boundedString(value.projectId, 2048) || String(value.projectId).includes('\0')) {
    throw new Error('ACP 项目标识无效')
  }
  if (
    value.workspaceId !== null &&
    (!boundedString(value.workspaceId, 128) || String(value.workspaceId).includes('\0'))
  ) {
    throw new Error('ACP 工作区标识无效')
  }
  if ('enabledDomains' in value) checkDomains(value.enabledDomains)
  if (
    'remoteSessionId' in value &&
    (!boundedString(value.remoteSessionId, 256) || String(value.remoteSessionId).includes('\0'))
  ) {
    throw new Error('ACP 远端会话标识无效')
  }
  if (
    'title' in value &&
    value.title !== null &&
    (typeof value.title !== 'string' || value.title.length > 512 || value.title.includes('\0'))
  ) {
    throw new Error('ACP 会话标题无效')
  }
  if (
    'updatedAt' in value &&
    value.updatedAt !== null &&
    value.updatedAt !== undefined &&
    (typeof value.updatedAt !== 'number' ||
      !Number.isFinite(value.updatedAt) ||
      value.updatedAt < 0)
  ) {
    throw new Error('ACP 会话时间戳无效')
  }
}

function checkPermissionResponse(value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 权限答复必须是对象')
  assertAllowedFields(value, ['sessionId', 'requestId', 'optionId'], [], 'ACP 权限答复字段无效')
  if (typeof value.sessionId !== 'string' || !UUID_PATTERN.test(value.sessionId)) {
    throw new Error('ACP 会话标识无效')
  }
  if (typeof value.requestId !== 'string' || !UUID_PATTERN.test(value.requestId)) {
    throw new Error('ACP 权限请求标识无效')
  }
  if (value.optionId !== null && !boundedString(value.optionId, 256)) {
    throw new Error('ACP 权限选项标识无效')
  }
}

function checkInteractionResponse(value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 确认卡答复必须是对象')
  assertAllowedFields(
    value,
    ['sessionId', 'interactionId', 'cancelled', 'answers'],
    [],
    'ACP 确认卡答复字段无效',
  )
  if (typeof value.sessionId !== 'string' || !UUID_PATTERN.test(value.sessionId)) {
    throw new Error('ACP 会话标识无效')
  }
  if (typeof value.interactionId !== 'string' || !UUID_PATTERN.test(value.interactionId)) {
    throw new Error('ACP 确认卡标识无效')
  }
  if (
    typeof value.cancelled !== 'boolean' ||
    !Array.isArray(value.answers) ||
    value.answers.length > 32
  ) {
    throw new Error('ACP 确认卡回答列表无效')
  }
  for (const answer of value.answers) {
    if (!isRecord(answer)) throw new Error('ACP 确认卡回答条目无效')
    assertAllowedFields(answer, ['id', 'selected', 'customText'], [], 'ACP 确认卡回答字段无效')
    if (
      !boundedString(answer.id, 256) ||
      !Array.isArray(answer.selected) ||
      answer.selected.length > 32
    ) {
      throw new Error('ACP 确认卡选项回答无效')
    }
    if (answer.selected.some(item => typeof item !== 'string' || item.length > 1024)) {
      throw new Error('ACP 确认卡选项文案无效')
    }
    if (
      answer.customText !== null &&
      (typeof answer.customText !== 'string' || answer.customText.length > 4096)
    ) {
      throw new Error('ACP 确认卡补充文本无效')
    }
  }
}

function checkDeleteSessionRequest(value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 删除会话请求必须是对象')
  assertAllowedFields(
    value,
    ['profileId', 'sessionId', 'remoteSessionId'],
    [],
    'ACP 删除会话字段无效',
  )
  if (typeof value.profileId !== 'string' || !PROFILE_ID_PATTERN.test(value.profileId)) {
    throw new Error('ACP 引擎配置标识无效')
  }
  if (
    value.sessionId !== null &&
    (typeof value.sessionId !== 'string' || !UUID_PATTERN.test(value.sessionId))
  ) {
    throw new Error('ACP 会话标识无效')
  }
  if (
    value.remoteSessionId !== null &&
    (!boundedString(value.remoteSessionId, 256) || String(value.remoteSessionId).includes('\0'))
  ) {
    throw new Error('ACP 远端会话标识无效')
  }
  if (value.sessionId === null && value.remoteSessionId === null) {
    throw new Error('ACP 删除会话至少需要提供活动或远端会话标识')
  }
}

function checkQueueUpdateRequest(value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 队列修改请求必须是对象')
  assertAllowedFields(
    value,
    ['sessionId', 'itemId', 'action'],
    ['text'],
    'ACP 队列修改字段不在允许范围内',
  )
  if (typeof value.sessionId !== 'string' || !UUID_PATTERN.test(value.sessionId)) {
    throw new Error('ACP 会话标识无效')
  }
  if (typeof value.itemId !== 'string' || !UUID_PATTERN.test(value.itemId)) {
    throw new Error('ACP 排队消息标识无效')
  }
  if (value.action !== 'remove' && value.action !== 'steer' && value.action !== 'edit') {
    throw new Error('ACP 队列动作不受支持')
  }
  if (value.action === 'edit') {
    if (
      typeof value.text !== 'string' ||
      !value.text.trim() ||
      Buffer.byteLength(value.text, 'utf8') > 16 * 1024
    ) {
      throw new Error('ACP 编辑后的排队消息无效或超过 16 KiB 上限')
    }
  } else if (value.text !== undefined && value.text !== null) {
    throw new Error('非编辑动作不能携带排队消息文本')
  }
}

function checkQueueItemLookupRequest(value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 队列读取请求必须是对象')
  assertAllowedFields(value, ['sessionId', 'itemId'], [], 'ACP 队列读取字段不在允许范围内')
  if (typeof value.sessionId !== 'string' || !UUID_PATTERN.test(value.sessionId)) {
    throw new Error('ACP 会话标识无效')
  }
  if (typeof value.itemId !== 'string' || !UUID_PATTERN.test(value.itemId)) {
    throw new Error('ACP 排队消息标识无效')
  }
}

function checkPromptArguments(args: Record<string, unknown>): void {
  if (typeof args.text !== 'string' || Buffer.byteLength(args.text, 'utf8') > 256 * 1024) {
    throw new Error('ACP 消息内容无效或超过 256 KiB 上限')
  }
  let imageCount = 0
  if ('images' in args && args.images !== undefined) {
    if (!Array.isArray(args.images)) throw new Error('ACP 图片附件列表无效')
    for (const item of args.images) {
      if (!isRecord(item)) throw new Error('ACP 图片附件记录无效')
      assertAllowedFields(
        item,
        ['name', 'mediaType', 'base64', 'bytes'],
        [],
        'ACP 图片附件字段不在允许范围内',
      )
    }
    imageCount = parseDesktopImageAttachments(args.images).length
  }
  if (!args.text.trim() && imageCount === 0) {
    throw new Error('ACP 消息内容为空或超过 256 KiB 上限')
  }
}

/**
 * 校验来自 renderer 的 `mydshAcp/*` Remote 方法与参数边界；不合规时直接抛出中文错误。
 */
export function checkAcpArguments(method: string, args: Record<string, unknown>): void {
  const fields = Object.hasOwn(ACP_FIELDS, method) ? ACP_FIELDS[method] : undefined
  if (!fields) throw new Error('ACP 桌面方法不在允许范围内')
  assertAllowedFields(
    args,
    fields,
    method === 'prompt' || method === 'steerPrompt' ? ['images'] : [],
    'ACP 桌面方法或参数不在允许范围内',
  )
  if ('force' in args && typeof args.force !== 'boolean') {
    throw new Error('ACP 额度刷新参数无效')
  }
  if ('enabled' in args && typeof args.enabled !== 'boolean') {
    throw new Error('ACP 启用开关参数无效')
  }
  if (
    'profileId' in args &&
    (typeof args.profileId !== 'string' || !PROFILE_ID_PATTERN.test(args.profileId))
  ) {
    throw new Error('ACP 引擎配置标识无效')
  }
  if ('id' in args && (typeof args.id !== 'string' || !PROFILE_ID_PATTERN.test(args.id))) {
    throw new Error('ACP 引擎配置标识无效')
  }
  if ('revision' in args && (!Number.isSafeInteger(args.revision) || Number(args.revision) < 1)) {
    throw new Error('ACP 引擎配置版本无效')
  }
  if (
    'sessionId' in args &&
    (typeof args.sessionId !== 'string' || !UUID_PATTERN.test(args.sessionId))
  ) {
    throw new Error('ACP 会话标识无效')
  }
  if (method === 'prompt' || method === 'steerPrompt') checkPromptArguments(args)
  if ('modelId' in args && !boundedString(args.modelId, 256)) {
    throw new Error('ACP 模型标识无效')
  }
  if ('thoughtLevelId' in args && !boundedString(args.thoughtLevelId, 128)) {
    throw new Error('ACP 推理强度标识无效')
  }
  if ('modeId' in args && !boundedString(args.modeId, 256)) {
    throw new Error('ACP 模式标识无效')
  }
  if (
    'methodId' in args &&
    args.methodId !== null &&
    (!boundedString(args.methodId, 128) || hasDisallowedControlChars(String(args.methodId)))
  ) {
    throw new Error('ACP 认证方式标识无效')
  }
  if (method === 'saveProfile') checkProfileSaveRequest(args.request)
  if (method === 'listSessions' || method === 'createSession' || method === 'openSession') {
    checkSessionRequest(method, args.request)
  }
  if (method === 'respondPermission') checkPermissionResponse(args.request)
  if (method === 'respondInteraction') checkInteractionResponse(args.request)
  if (method === 'deleteSession') checkDeleteSessionRequest(args.request)
  if (method === 'updateQueue') checkQueueUpdateRequest(args.request)
  if (method === 'readQueueItem') checkQueueItemLookupRequest(args.request)
}
