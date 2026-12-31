/**
 * 主进程数据库连接与 SSH 模型访问权限参数边界校验器。
 * 运行在 Electron 主进程；仅校验桌面设置提交的公开访问策略结构，不接触凭据或连接执行，
 * 无状态且不持有需要释放的资源。
 */

import { isRecord, type UnknownRecord } from '../../shared/validation.ts'

const DATABASE_PERMISSION_FLAGS = ['select', 'insert', 'update', 'delete', 'ddl'] as const
const DATABASE_RULE_KEYS = ['schema', 'table', ...DATABASE_PERMISSION_FLAGS] as const
const DATABASE_ACCESS_KEYS = ['enabled', 'mode', 'tableRules'] as const
const DATABASE_ACCESS_MODES = new Set(['readonly', 'readwrite', 'full'])
const DATABASE_ACCESS_MAX_BYTES = 128 * 1024
const DATABASE_MAX_TABLE_RULES = 200
const IDENTIFIER_MAX_LENGTH = 64

const SSH_ACCESS_KEYS = ['enabled', 'mode', 'allowSudo', 'allowedPaths'] as const
const SSH_ACCESS_MODES = new Set(['readonly', 'standard', 'full'])
const SSH_ACCESS_MAX_BYTES = 64 * 1024
const SSH_MAX_ALLOWED_PATHS = 50
const SSH_PATH_MAX_LENGTH = 512

function hasExactProperties(record: UnknownRecord, expectedKeys: readonly string[]): boolean {
  if (Object.keys(record).length !== expectedKeys.length) return false
  return expectedKeys.every(key => Object.hasOwn(record, key))
}

function containsControlCharacter(text: string, rejectDelete: boolean): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 32) return true
    if (rejectDelete && code === 127) return true
  }
  return false
}

function isValidSqlIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= IDENTIFIER_MAX_LENGTH &&
    !containsControlCharacter(value, false)
  )
}

function validateDatabaseTableRule(rule: unknown, seenTargets: Set<string>): void {
  if (!isRecord(rule) || !hasExactProperties(rule, DATABASE_RULE_KEYS)) {
    throw new Error('数据库模型权限开关字段不在允许范围内')
  }
  for (const flag of DATABASE_PERMISSION_FLAGS) {
    if (typeof rule[flag] !== 'boolean') {
      throw new Error(`数据库权限开关 ${flag} 必须是布尔值`)
    }
  }
  const hasValidTable = rule.table === '*' || isValidSqlIdentifier(rule.table)
  if (!isValidSqlIdentifier(rule.schema) || !hasValidTable) {
    throw new Error('表级权限规则中的数据库或表名无效')
  }
  const dedupeKey = `${rule.schema.toLowerCase()}\0${String(rule.table).toLowerCase()}`
  if (seenTargets.has(dedupeKey)) {
    throw new Error('数据库表级权限规则存在重复目标')
  }
  seenTargets.add(dedupeKey)
}

function validateAllowedPosixPath(candidate: unknown, seenPaths: Set<string>): void {
  if (
    typeof candidate !== 'string' ||
    candidate.length === 0 ||
    candidate !== candidate.trim() ||
    candidate.length > SSH_PATH_MAX_LENGTH ||
    !candidate.startsWith('/') ||
    containsControlCharacter(candidate, true)
  ) {
    throw new Error('SSH 允许访问路径必须是不含控制字符的绝对 POSIX 路径')
  }
  const canonical =
    candidate.length > 1 && candidate.endsWith('/') ? candidate.slice(0, -1) : candidate
  if (seenPaths.has(canonical)) {
    throw new Error('SSH 允许访问路径存在重复项')
  }
  seenPaths.add(canonical)
}

/**
 * 校验桌面「数据库」模式保存的模型访问策略与表级权限规则。
 * @throws 策略结构非法、超过大小/条数上限或存在重复目标时抛出中文错误。
 */
export function checkDatabaseAgentAccess(value: unknown): void {
  if (
    !isRecord(value) ||
    !hasExactProperties(value, DATABASE_ACCESS_KEYS) ||
    typeof value.enabled !== 'boolean' ||
    typeof value.mode !== 'string' ||
    !DATABASE_ACCESS_MODES.has(value.mode) ||
    Buffer.byteLength(JSON.stringify(value)) > DATABASE_ACCESS_MAX_BYTES
  ) {
    throw new Error('数据库模型访问策略格式无效或超过大小上限')
  }
  if (!Array.isArray(value.tableRules) || value.tableRules.length > DATABASE_MAX_TABLE_RULES) {
    throw new Error('数据库表级权限规则必须是列表且最多 200 条')
  }
  const seenTargets = new Set<string>()
  for (const rule of value.tableRules) {
    validateDatabaseTableRule(rule, seenTargets)
  }
}

/**
 * 校验桌面「SSH」模式保存的模型访问策略、sudo 开关与目录白名单。
 * @throws 策略结构非法、路径不是合法绝对 POSIX 路径或存在重复项时抛出中文错误。
 */
export function checkSshAgentAccess(value: unknown): void {
  if (
    !isRecord(value) ||
    !hasExactProperties(value, SSH_ACCESS_KEYS) ||
    typeof value.enabled !== 'boolean' ||
    typeof value.mode !== 'string' ||
    !SSH_ACCESS_MODES.has(value.mode) ||
    typeof value.allowSudo !== 'boolean' ||
    Buffer.byteLength(JSON.stringify(value)) > SSH_ACCESS_MAX_BYTES
  ) {
    throw new Error('SSH 模型访问策略格式无效或超过大小上限')
  }
  if (!Array.isArray(value.allowedPaths) || value.allowedPaths.length > SSH_MAX_ALLOWED_PATHS) {
    throw new Error('SSH 允许访问路径必须是列表且最多 50 条')
  }
  const seenPaths = new Set<string>()
  for (const entry of value.allowedPaths) {
    validateAllowedPosixPath(entry, seenPaths)
  }
}
