/**
 * ACP 引擎目录（模型、推理强度、权限模式与斜杠命令）解析与合并纯辅助模块：运行在后台 Runtime。
 * 由 `profiles.ts` 复用与转出，保持 `AcpStorage` 文件聚焦存储编排且不超出单文件行数规范。
 */
import type {
  AcpAvailableCommand,
  AcpOptionItem,
  AcpProbeResult,
  AcpProfileCatalog,
  AcpSessionSummary,
} from '../types.d.ts'
import { parseAvailableCommands } from './update-normalizer.ts'

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseLeafOptions(raw: unknown): AcpOptionItem[] {
  if (!Array.isArray(raw)) return []
  const items: AcpOptionItem[] = []
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') continue
    if (!entry.id || !entry.name) continue
    items.push({
      id: entry.id,
      name: entry.name,
      description: typeof entry.description === 'string' ? entry.description : null,
    })
  }
  return items
}

function parseStoredQuota(raw: unknown): AcpOptionItem['quota'] {
  if (!isRecord(raw)) return undefined
  const remainingPercent =
    typeof raw.remainingPercent === 'number' && Number.isFinite(raw.remainingPercent)
      ? Math.max(0, Math.min(100, Math.round(raw.remainingPercent)))
      : null
  const resetAt = typeof raw.resetAt === 'string' && raw.resetAt ? raw.resetAt : null
  const label = typeof raw.label === 'string' && raw.label ? raw.label : null
  if (remainingPercent === null && resetAt === null && label === null) return undefined
  return { remainingPercent, resetAt, label }
}

function parseStoredOptions(raw: unknown): AcpOptionItem[] {
  if (!Array.isArray(raw)) return []
  const items: AcpOptionItem[] = []
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') continue
    if (!entry.id || !entry.name) continue
    const base: AcpOptionItem = {
      id: entry.id,
      name: entry.name,
      description: typeof entry.description === 'string' ? entry.description : null,
    }
    if (Array.isArray(entry.efforts)) base.efforts = parseLeafOptions(entry.efforts)
    const quota = parseStoredQuota(entry.quota)
    if (quota !== undefined) base.quota = quota
    items.push(base)
  }
  return items
}

/** 从活动会话摘要提取可持久化的模型、推理强度、权限模式与斜杠命令目录。 */
export function catalogFromSessionSummary(summary: AcpSessionSummary): AcpProfileCatalog | null {
  const hasCommands = summary.availableCommands !== undefined
  if (summary.availableModels.length === 0 && summary.availableModes.length === 0 && !hasCommands) {
    return null
  }
  return {
    profileId: summary.profileId,
    availableModels: summary.availableModels,
    defaultModelId: summary.currentModelId,
    availableThoughtLevels: summary.availableThoughtLevels ?? [],
    defaultThoughtLevelId: summary.currentThoughtLevelId ?? null,
    availableModes: summary.availableModes,
    defaultModeId: summary.currentModeId,
    ...(summary.availableCommands !== undefined
      ? { availableCommands: summary.availableCommands }
      : {}),
    updatedAt: Date.now(),
  }
}

/** 从探测结果提取可持久化的模型、推理强度、权限模式与斜杠命令目录。 */
export function catalogFromProbeResult(result: AcpProbeResult): AcpProfileCatalog | null {
  if (!result.available) return null
  const models = result.availableModels ?? []
  const modes = result.availableModes ?? []
  const hasCommands = result.availableCommands !== undefined
  if (models.length === 0 && modes.length === 0 && !hasCommands) return null
  return {
    profileId: result.profileId,
    availableModels: models,
    defaultModelId: result.defaultModelId ?? null,
    availableThoughtLevels: result.availableThoughtLevels ?? [],
    defaultThoughtLevelId: result.defaultThoughtLevelId ?? null,
    availableModes: modes,
    defaultModeId: result.defaultModeId ?? null,
    ...(result.availableCommands !== undefined
      ? { availableCommands: result.availableCommands }
      : {}),
    updatedAt: result.checkedAt,
  }
}

/** 解析落盘的单个引擎目录缓存记录。 */
export function parseStoredCatalog(raw: unknown): AcpProfileCatalog | null {
  if (
    !isRecord(raw) ||
    typeof raw.profileId !== 'string' ||
    !PROFILE_ID_PATTERN.test(raw.profileId)
  ) {
    return null
  }
  const availableCommands: AcpAvailableCommand[] | undefined = Array.isArray(raw.availableCommands)
    ? parseAvailableCommands(raw.availableCommands)
    : undefined
  return {
    profileId: raw.profileId,
    availableModels: parseStoredOptions(raw.availableModels),
    defaultModelId: typeof raw.defaultModelId === 'string' ? raw.defaultModelId : null,
    availableThoughtLevels: parseLeafOptions(raw.availableThoughtLevels),
    defaultThoughtLevelId:
      typeof raw.defaultThoughtLevelId === 'string' ? raw.defaultThoughtLevelId : null,
    availableModes: parseLeafOptions(raw.availableModes),
    defaultModeId: typeof raw.defaultModeId === 'string' ? raw.defaultModeId : null,
    ...(availableCommands !== undefined ? { availableCommands } : {}),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  }
}

/** 合并新旧引擎目录：保留已有单模型推理强度、额度与尚未重新下发的斜杠命令缓存。 */
export function mergeCatalogWithPrevious(
  previous: AcpProfileCatalog | undefined,
  incoming: AcpProfileCatalog,
): AcpProfileCatalog {
  if (!previous) return incoming
  const prevById = new Map(previous.availableModels.map(item => [item.id, item]))
  const availableModels = incoming.availableModels.map(model => {
    const prevModel = prevById.get(model.id)
    if (!prevModel) return model
    const efforts = model.efforts !== undefined ? model.efforts : prevModel.efforts
    const quota = model.quota !== undefined ? model.quota : prevModel.quota
    return {
      ...model,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(quota !== undefined ? { quota } : {}),
    }
  })
  const incomingLevels = incoming.availableThoughtLevels ?? []
  const prevLevels = previous.availableThoughtLevels ?? []
  const keepPrevLevels = incomingLevels.length === 0 && prevLevels.length > 0
  const availableCommands =
    incoming.availableCommands !== undefined
      ? incoming.availableCommands
      : previous.availableCommands
  return {
    ...incoming,
    availableModels,
    availableThoughtLevels: keepPrevLevels ? prevLevels : incomingLevels,
    defaultThoughtLevelId: keepPrevLevels
      ? (previous.defaultThoughtLevelId ?? null)
      : (incoming.defaultThoughtLevelId ?? null),
    ...(availableCommands !== undefined ? { availableCommands } : {}),
  }
}
