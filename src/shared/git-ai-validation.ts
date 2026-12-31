/**
 * 主进程与后台运行时共用的 AI 提交参数边界校验器。
 *
 * 在命令进入后台 Git AI 服务前校验操作名、字段白名单、载荷体积与标识格式，
 * 拒绝未知字段、未确认请求及伪造路径或补丁注入；本模块无状态且不持有资源。
 */
import { GIT_AI_OPERATIONS, type GitAiPayload } from './git-ai.ts'
import { boundedString, isRecord, type UnknownRecord } from './validation.ts'

type GitAiOperation = (typeof GIT_AI_OPERATIONS)[number]

const MAX_PAYLOAD_JSON_LENGTH = 64 * 1024
const MAX_WHOLE_FILE_IDS = 200
const MAX_MODEL_FIELD_LENGTH = 256
const REQUEST_ID_PATTERN = /^[a-z0-9-]{1,128}$/u
const ITEM_HASH_PATTERN = /^[a-f0-9]{64}$/u

const OPERATION_ALLOWED_KEYS: Readonly<Record<GitAiOperation, readonly string[]>> = Object.freeze({
  gitAiAnalyze: ['id', 'scope', 'provider', 'model', 'confirmed'],
  gitAiCancel: ['id'],
  gitAiRelease: ['id'],
  gitAiValidate: ['id'],
  gitAiDiff: ['id', 'itemId'],
  gitAiExecute: ['id', 'plan', 'wholeFileIds', 'confirmed'],
})

const OPERATION_SET: ReadonlySet<string> = new Set(GIT_AI_OPERATIONS)
const SCOPE_KEYS = ['staged', 'working', 'untracked'] as const

function hasExactKeys(record: UnknownRecord, expectedKeys: readonly string[]): boolean {
  const keys = Object.keys(record)
  if (keys.length !== expectedKeys.length) return false
  return expectedKeys.every(key => Object.hasOwn(record, key))
}

function isWithinJsonLimit(record: UnknownRecord): boolean {
  try {
    return JSON.stringify(record).length <= MAX_PAYLOAD_JSON_LENGTH
  } catch {
    return false
  }
}

function validateAnalyzeFields(record: UnknownRecord): void {
  if (!isRecord(record.scope) || !hasExactKeys(record.scope, SCOPE_KEYS)) {
    throw new Error('AI 提交范围无效')
  }
  for (const key of SCOPE_KEYS) {
    if (typeof record.scope[key] !== 'boolean') {
      throw new Error('AI 提交范围无效')
    }
  }
  for (const field of ['provider', 'model'] as const) {
    const text = boundedString(record[field], MAX_MODEL_FIELD_LENGTH)
    if (text === null || text.includes('\0')) {
      throw new Error('AI 提交模型无效')
    }
  }
}

function validateExecuteFields(record: UnknownRecord): void {
  if (!isRecord(record.plan) || !Array.isArray(record.wholeFileIds)) {
    throw new Error('AI 提交确认方案无效')
  }
  if (record.wholeFileIds.length > MAX_WHOLE_FILE_IDS) {
    throw new Error('AI 提交确认方案无效')
  }
  const hasInvalidId = record.wholeFileIds.some(
    entry => typeof entry !== 'string' || !ITEM_HASH_PATTERN.test(entry),
  )
  if (hasInvalidId) {
    throw new Error('AI 提交确认方案无效')
  }
}

/**
 * 判断给定操作名是否属于受控 AI 提交操作白名单。
 */
export function isGitAiOperation(operation: unknown): operation is GitAiOperation {
  return typeof operation === 'string' && OPERATION_SET.has(operation)
}

/**
 * 严格校验 AI 提交操作载荷的字段集合、大小、标识与显式确认标记；快照归属权仍由后台复核。
 * @throws 操作名未知、字段集合不匹配、载荷超限或任意字段格式非法时抛出中文错误。
 */
export function validateGitAiPayload(operation: string, value: unknown): GitAiPayload {
  if (!isGitAiOperation(operation)) {
    throw new Error('AI 提交方法或字段无效')
  }
  const allowedKeys = OPERATION_ALLOWED_KEYS[operation]
  if (!isRecord(value) || !hasExactKeys(value, allowedKeys) || !isWithinJsonLimit(value)) {
    throw new Error('AI 提交方法或字段无效')
  }
  if (typeof value.id !== 'string' || !REQUEST_ID_PATTERN.test(value.id)) {
    throw new Error('AI 提交标识无效')
  }
  if (Object.hasOwn(value, 'confirmed') && value.confirmed !== true) {
    throw new Error('请明确确认 AI 提交操作')
  }
  if (operation === 'gitAiAnalyze') {
    validateAnalyzeFields(value)
  } else if (operation === 'gitAiDiff') {
    if (typeof value.itemId !== 'string' || !ITEM_HASH_PATTERN.test(value.itemId)) {
      throw new Error('AI 提交文件标识无效')
    }
  } else if (operation === 'gitAiExecute') {
    validateExecuteFields(value)
  }
  return value as GitAiPayload
}
