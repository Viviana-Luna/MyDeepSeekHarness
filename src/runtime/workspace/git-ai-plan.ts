/**
 * AI 提交分组方案校验器：运行在后台与主进程边界，负责将模型返回的不可信 JSON 文本
 * 严格解析为可信的 `GitAiPlan`。不访问文件系统或 Git，也不持有持久状态或资源。
 */
import type { GitAiPlan, GitAiPlanBatch } from '../../shared/git-ai.ts'
import { isRecord, type UnknownRecord } from '../../shared/validation.ts'

export type { GitAiPlan, GitAiPlanBatch } from '../../shared/git-ai.ts'

/** 模型提交方案文本的 UTF-8 字节预算上限，流式接收和最终解析共用同一阈值。 */
export const MAX_GIT_AI_PLAN_BYTES = 64 * 1024

const MAX_COMMIT_MESSAGE_BYTES = 16 * 1024
const MAX_ITEM_COUNT = 200
const MAX_BATCH_COUNT = 50
const ROOT_KEYS = ['batches', 'deferred'] as const
const BATCH_KEYS = ['message', 'itemIds'] as const

function hasExactKeys(record: UnknownRecord, allowedKeys: readonly string[]): boolean {
  const keys = Object.keys(record)
  return keys.length === allowedKeys.length && allowedKeys.every(key => Object.hasOwn(record, key))
}

function buildExpectedIdSet(expectedItemIds: readonly string[]): ReadonlySet<string> {
  const uniqueIds = new Set(expectedItemIds)
  const hasInvalidId = expectedItemIds.some(id => typeof id !== 'string' || id.length === 0)
  if (
    uniqueIds.size === 0 ||
    uniqueIds.size > MAX_ITEM_COUNT ||
    uniqueIds.size !== expectedItemIds.length ||
    hasInvalidId
  ) {
    throw new Error('待分析变更标识无效')
  }
  return uniqueIds
}

function parseJsonRecord(rawText: string): UnknownRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error('AI 提交方案不是有效的 JSON')
  }
  if (!isRecord(parsed) || !hasExactKeys(parsed, ROOT_KEYS) || !Array.isArray(parsed.batches)) {
    throw new Error('AI 提交方案格式无效')
  }
  return parsed
}

function parseStringIdArray(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_ITEM_COUNT ||
    value.some(entry => typeof entry !== 'string')
  ) {
    throw new Error('AI 提交方案的变更标识无效')
  }
  return [...value]
}

function validateBatchMessage(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.includes('\0') ||
    Buffer.byteLength(value, 'utf8') > MAX_COMMIT_MESSAGE_BYTES
  ) {
    throw new Error('AI 提交消息无效')
  }
  return value
}

function parseSingleBatch(rawBatch: unknown): GitAiPlanBatch {
  if (!isRecord(rawBatch) || !hasExactKeys(rawBatch, BATCH_KEYS)) {
    throw new Error('AI 提交批次格式无效')
  }
  const message = validateBatchMessage(rawBatch.message)
  const itemIds = parseStringIdArray(rawBatch.itemIds)
  if (itemIds.length === 0) throw new Error('AI 提交批次不能没有变更')
  return { message, itemIds }
}

function assertExactItemCoverage(
  batches: readonly GitAiPlanBatch[],
  deferred: readonly string[],
  expectedIds: ReadonlySet<string>,
): void {
  const seen = new Set<string>()
  for (const batch of batches) {
    for (const id of batch.itemIds) {
      if (!expectedIds.has(id) || seen.has(id)) {
        throw new Error('AI 提交方案引用未知或重复的变更')
      }
      seen.add(id)
    }
  }
  for (const id of deferred) {
    if (!expectedIds.has(id) || seen.has(id)) {
      throw new Error('AI 提交方案引用未知或重复的变更')
    }
    seen.add(id)
  }
  if (seen.size !== expectedIds.size) throw new Error('AI 提交方案遗漏了待分析变更')
}

/**
 * 校验模型返回的 JSON 提交分组方案，确保每个待分析变更标识恰好归属到一个批次或 `deferred`。
 * @param text 模型输出的 JSON 文本，仅允许包含 `batches` 与 `deferred` 字段。
 * @param expectedItemIds 后台从可信快照生成的唯一变更标识列表。
 * @throws 文本超限、格式非法、消息不合规或标识集合不匹配时抛出错误。
 */
export function parseGitAiPlan(text: string, expectedItemIds: readonly string[]): GitAiPlan {
  if (Buffer.byteLength(text, 'utf8') > MAX_GIT_AI_PLAN_BYTES) {
    throw new Error('AI 提交方案超过大小上限')
  }
  const expectedIds = buildExpectedIdSet(expectedItemIds)
  const root = parseJsonRecord(text)
  const rawBatches = root.batches as unknown[]
  if (rawBatches.length > MAX_BATCH_COUNT) throw new Error('AI 提交批次数量超过上限')

  const batches = rawBatches.map(parseSingleBatch)
  const deferred = parseStringIdArray(root.deferred)
  assertExactItemCoverage(batches, deferred, expectedIds)
  return { batches, deferred }
}
