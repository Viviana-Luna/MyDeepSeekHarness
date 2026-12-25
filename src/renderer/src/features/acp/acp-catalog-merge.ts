/**
 * ACP 引擎模型与模式目录合并工具：合并来自探测与会话摘要的目录信息，
 * 并在目录实质内容未变化时保留原对象引用，避免流式用量更新反复触发 `setCatalogs` 导致全树重渲染。
 * 运行在 renderer；纯函数模块，无副作用。
 */
import type {
  AcpAvailableCommand,
  AcpHistorySessionItem,
  AcpModelQuota,
  AcpOptionItem,
  AcpProbeResult,
  AcpProfileCatalog,
  AcpSessionSummary,
} from './acp-types.ts'

function isSameQuota(
  left: AcpModelQuota | null | undefined,
  right: AcpModelQuota | null | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return (
    left.remainingPercent === right.remainingPercent &&
    left.resetAt === right.resetAt &&
    left.label === right.label
  )
}

function isSameOptionList(
  left: readonly AcpOptionItem[] | undefined,
  right: readonly AcpOptionItem[] | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  return left.every((item, index) => isSameOptionItem(item, right[index]!))
}

function isSameOptionItem(left: AcpOptionItem, right: AcpOptionItem): boolean {
  if (left === right) return true
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.description === right.description &&
    isSameQuota(left.quota, right.quota) &&
    isSameOptionList(left.efforts, right.efforts)
  )
}

function isSameCommandList(
  left: readonly AcpAvailableCommand[] | undefined,
  right: readonly AcpAvailableCommand[] | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined || left.length !== right.length) return false
  return left.every((item, index) => {
    const other = right[index]!
    return (
      item.name === other.name &&
      item.description === other.description &&
      (item.inputHint ?? null) === (other.inputHint ?? null)
    )
  })
}

function isSameCatalogContent(left: AcpProfileCatalog, right: AcpProfileCatalog): boolean {
  return (
    left.profileId === right.profileId &&
    left.defaultModelId === right.defaultModelId &&
    (left.defaultThoughtLevelId ?? null) === (right.defaultThoughtLevelId ?? null) &&
    left.defaultModeId === right.defaultModeId &&
    isSameOptionList(left.availableModels, right.availableModels) &&
    isSameOptionList(left.availableThoughtLevels ?? [], right.availableThoughtLevels ?? []) &&
    isSameOptionList(left.availableModes, right.availableModes) &&
    isSameCommandList(left.availableCommands, right.availableCommands)
  )
}

/** 从会话事件载荷中提取可用于刷新引擎目录的会话摘要。 */
export function extractEventSummary(event: {
  readonly type: string
  readonly snapshot?: { readonly session: AcpSessionSummary }
  readonly session?: AcpSessionSummary
}): AcpSessionSummary | null {
  if (event.type === 'snapshot') return event.snapshot?.session ?? null
  if (event.type === 'session') return event.session ?? null
  return null
}

/** 从活动会话摘要构造对应引擎的模型、模式与斜杠命令目录快照。 */
export function catalogFromSummary(summary: AcpSessionSummary): AcpProfileCatalog | null {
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

/** 从引擎探测结果构造对应引擎的模型、模式与斜杠命令目录快照。 */
export function catalogFromProbe(probe: AcpProbeResult): AcpProfileCatalog | null {
  const models = probe.availableModels ?? []
  const modes = probe.availableModes ?? []
  const hasCommands = probe.availableCommands !== undefined
  if (models.length === 0 && modes.length === 0 && !hasCommands) return null
  return {
    profileId: probe.profileId,
    availableModels: models,
    defaultModelId: probe.defaultModelId ?? null,
    availableThoughtLevels: probe.availableThoughtLevels ?? [],
    defaultThoughtLevelId: probe.defaultThoughtLevelId ?? null,
    availableModes: modes,
    defaultModeId: probe.defaultModeId ?? null,
    ...(probe.availableCommands !== undefined
      ? { availableCommands: probe.availableCommands }
      : {}),
    updatedAt: probe.checkedAt,
  }
}

/** 合并单个引擎的新旧目录，内容无变化时直接返回旧引用。 */
export function mergeSingleCatalog(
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
  const merged: AcpProfileCatalog = {
    ...incoming,
    availableModels,
    availableThoughtLevels: keepPrevLevels ? prevLevels : incomingLevels,
    defaultThoughtLevelId: keepPrevLevels
      ? (previous.defaultThoughtLevelId ?? null)
      : (incoming.defaultThoughtLevelId ?? null),
    ...(availableCommands !== undefined ? { availableCommands } : {}),
  }
  return isSameCatalogContent(previous, merged) ? previous : merged
}

/** 批量合并引擎目录映射，全部引擎目录均未变化时返回原映射引用。 */
export function mergeCatalogMap(
  prev: Record<string, AcpProfileCatalog>,
  items: readonly AcpProfileCatalog[],
): Record<string, AcpProfileCatalog> {
  if (items.length === 0) return prev
  let next: Record<string, AcpProfileCatalog> | null = null
  for (const item of items) {
    const current = (next ?? prev)[item.profileId]
    const merged = mergeSingleCatalog(current, item)
    if (merged !== current) {
      next ??= { ...prev }
      next[item.profileId] = merged
    }
  }
  return next ?? prev
}

/** 合并新旧 ACP 本地历史会话列表并按更新时间倒序排列，可选覆盖指定引擎与项目集合。 */
export function mergeHistoryLists(
  previous: readonly AcpHistorySessionItem[],
  incoming: readonly AcpHistorySessionItem[],
  replaced?: { readonly profileId: string; readonly projectIds: ReadonlySet<string> },
): readonly AcpHistorySessionItem[] {
  const merged = new Map<string, AcpHistorySessionItem>()
  for (const item of previous) {
    if (
      replaced &&
      item.profileId === replaced.profileId &&
      replaced.projectIds.has(item.projectId)
    )
      continue
    merged.set(`${item.profileId}:${item.remoteSessionId}`, item)
  }
  for (const item of incoming) merged.set(`${item.profileId}:${item.remoteSessionId}`, item)
  return [...merged.values()].toSorted((left, right) => right.updatedAt - left.updatedAt)
}

/** 汇总多项目并行历史查询的成功项并按更新时间倒序去重。 */
export function collectMergedHistory(
  settled: readonly PromiseSettledResult<readonly AcpHistorySessionItem[]>[],
): readonly AcpHistorySessionItem[] {
  const incoming = settled.flatMap(result => (result.status === 'fulfilled' ? result.value : []))
  return mergeHistoryLists([], incoming)
}

/** 将 `mydshAcp/status` 返回的本地历史按启停开关与替换模式合并到前端状态。 */
export function applyStatusHistory(
  prev: readonly AcpHistorySessionItem[],
  nextEnabled: boolean,
  incoming: readonly AcpHistorySessionItem[],
  replaceHistory: boolean,
): readonly AcpHistorySessionItem[] {
  if (!nextEnabled) return []
  const sorted = [...incoming].toSorted((left, right) => right.updatedAt - left.updatedAt)
  return replaceHistory ? sorted : mergeHistoryLists(prev, sorted)
}
