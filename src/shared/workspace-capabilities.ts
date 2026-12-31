/**
 * Durable Workspace 与归档会话集合的跨进程契约及边界校验器。
 *
 * 在主进程、后台工作区服务与 renderer 侧边栏间共享，用于严格解析工作区列表、顺序、创建/变更回执
 * 与归档快照；本模块仅含纯函数与类型定义，不持有文件系统或网络资源。
 */
import { isRecord } from './validation.ts'

/** 归档会话列表允许的最大条目数。 */
export const DESKTOP_ARCHIVED_SESSION_MAX_ITEMS = 20_000

/** 归档会话标识的最大字符长度。 */
export const DESKTOP_ARCHIVED_SESSION_ID_MAX_LENGTH = 512

/** 工作区列表允许的最大工作区条目数。 */
export const DESKTOP_WORKSPACE_MAX_ITEMS = 4_096

/** 工作区标识的最大字符长度。 */
export const DESKTOP_WORKSPACE_ID_MAX_LENGTH = 512

/** 工作区绝对路径的最大字符长度。 */
export const DESKTOP_WORKSPACE_PATH_MAX_LENGTH = 16 * 1_024

/** 工作区显示标题的最大字符长度。 */
export const DESKTOP_WORKSPACE_TITLE_MAX_LENGTH = 1_024

/** 跨工作区或单工作区下允许的会话顺序条目上限。 */
export const DESKTOP_WORKSPACE_SESSION_MAX_ITEMS = 20_000

/** ISO 8601 时间戳字符串的最大字符长度。 */
export const DESKTOP_WORKSPACE_TIMESTAMP_MAX_LENGTH = 128

/** 完整归档会话标识集合快照。 */
export interface DesktopWorkspaceArchiveSnapshot {
  readonly archivedSessionIds: readonly string[]
}

/** 面向前端投影的单个 Durable Workspace 视图数据。 */
export interface DesktopWorkspaceView {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** `workspace/follow` 或列表查询返回的完整工作区集合与归档快照。 */
export interface DesktopWorkspaceListResult extends DesktopWorkspaceArchiveSnapshot {
  readonly items: readonly DesktopWorkspaceView[]
}

/** `workspace/create` 返回的幂等创建结果。 */
export interface DesktopWorkspaceCreateResult {
  readonly workspace: DesktopWorkspaceView
  readonly created: boolean
}

/** 工作区更新操作返回的最新视图结果。 */
export interface DesktopWorkspaceChangeResult {
  readonly workspace: DesktopWorkspaceView
}

/** `workspace/delete` 返回的删除确认结果。 */
export interface DesktopWorkspaceDeleteResult {
  readonly deleted: true
}

/** `workspace/insertBefore` 或排序更新返回的完整持久化顺序。 */
export interface DesktopWorkspaceOrderResult {
  readonly workspaceIds: readonly string[]
}

/** 按工作区创建新会话后返回的最小标识与预设信息。 */
export interface DesktopWorkspaceSessionCreateResult {
  readonly sessionId: string
  readonly agentPreset?: string
}

const ISO_8601_INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u
const WINDOWS_DRIVE_PATH_PATTERN = /^[a-z]:[\\/]/iu
const WINDOWS_UNC_PATH_PATTERN = /^\\\\[^\\]/u

function throwInvalidArchive(): never {
  throw new Error('DSH Host 返回了无效的归档会话集合')
}

function throwInvalidWorkspace(subject: string): never {
  throw new Error(`DSH Host 返回了无效的${subject}`)
}

function readSafeString(
  value: unknown,
  maxLength: number,
  subject: string,
  allowEmpty = false,
): string {
  if (
    typeof value !== 'string' ||
    (!allowEmpty && value.length === 0) ||
    value.length > maxLength ||
    value.includes('\0')
  ) {
    throwInvalidWorkspace(subject)
  }
  return value
}

function readWorkspaceId(value: unknown, subject = ' Workspace ID'): string {
  return readSafeString(value, DESKTOP_WORKSPACE_ID_MAX_LENGTH, subject)
}

function readUniqueIdList(
  value: unknown,
  maxItems: number,
  maxIdLength: number,
  onInvalid: () => never,
): readonly string[] {
  if (!Array.isArray(value) || value.length > maxItems) onInvalid()
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > maxIdLength ||
      item.includes('\0') ||
      seen.has(item)
    ) {
      onInvalid()
    }
    seen.add(item)
    ids.push(item)
  }
  return ids
}

function readIsoTimestamp(value: unknown, subject: string): string {
  const timestamp = readSafeString(value, DESKTOP_WORKSPACE_TIMESTAMP_MAX_LENGTH, subject)
  if (!ISO_8601_INSTANT_PATTERN.test(timestamp) || !Number.isFinite(Date.parse(timestamp))) {
    throwInvalidWorkspace(subject)
  }
  return timestamp
}

/**
 * 跨平台绝对路径判断：共享模块禁止导入 `node:path`，需同时识别 POSIX、Windows 盘符与 UNC 路径。
 */
function isAbsoluteWorkspacePath(candidate: string): boolean {
  return (
    candidate.startsWith('/') ||
    WINDOWS_DRIVE_PATH_PATTERN.test(candidate) ||
    WINDOWS_UNC_PATH_PATTERN.test(candidate)
  )
}

/**
 * 严格解析单个 Durable Workspace 记录并剔除未知字段。
 * @throws 路径非绝对路径、时间戳非法、会话列表含重复项或字段超限时抛出中文错误。
 */
export function parseDesktopWorkspaceView(value: unknown): DesktopWorkspaceView {
  if (!isRecord(value)) throwInvalidWorkspace(' Workspace 记录')
  const path = readSafeString(value.path, DESKTOP_WORKSPACE_PATH_MAX_LENGTH, ' Workspace 路径')
  if (!isAbsoluteWorkspacePath(path)) throwInvalidWorkspace(' Workspace 路径')
  return {
    workspaceId: readWorkspaceId(value.workspaceId),
    path,
    title: readSafeString(value.title, DESKTOP_WORKSPACE_TITLE_MAX_LENGTH, ' Workspace 标题', true),
    sessionIds: readUniqueIdList(
      value.sessionIds,
      DESKTOP_WORKSPACE_SESSION_MAX_ITEMS,
      DESKTOP_ARCHIVED_SESSION_ID_MAX_LENGTH,
      () => throwInvalidWorkspace(' Workspace 会话顺序'),
    ),
    createdAt: readIsoTimestamp(value.createdAt, ' Workspace 创建时间'),
    updatedAt: readIsoTimestamp(value.updatedAt, ' Workspace 更新时间'),
  }
}

/**
 * 严格解析完整归档会话集合快照，确保无重复、无空值且不泄漏路径等无关字段。
 * @throws 归档数组结构不合法、条目超限或存在重复会话标识时抛出中文错误。
 */
export function parseDesktopWorkspaceArchiveSnapshot(
  input: unknown,
): DesktopWorkspaceArchiveSnapshot {
  if (!isRecord(input)) throwInvalidArchive()
  return {
    archivedSessionIds: readUniqueIdList(
      input.archivedSessionIds,
      DESKTOP_ARCHIVED_SESSION_MAX_ITEMS,
      DESKTOP_ARCHIVED_SESSION_ID_MAX_LENGTH,
      throwInvalidArchive,
    ),
  }
}

/**
 * 严格解析工作区列表及归档重连基线，强制工作区标识、路径与跨工作区会话归属全局唯一。
 * @throws 列表超限、工作区字段非法或出现重复标识/路径/跨区重复会话时抛出中文错误。
 */
export function parseDesktopWorkspaceListResult(input: unknown): DesktopWorkspaceListResult {
  if (
    !isRecord(input) ||
    !Array.isArray(input.items) ||
    input.items.length > DESKTOP_WORKSPACE_MAX_ITEMS
  ) {
    throwInvalidWorkspace(' Workspace 列表')
  }
  const items: DesktopWorkspaceView[] = []
  const seenWorkspaceIds = new Set<string>()
  const seenPaths = new Set<string>()
  const seenSessionIds = new Set<string>()

  for (const rawItem of input.items) {
    const view = parseDesktopWorkspaceView(rawItem)
    if (seenWorkspaceIds.has(view.workspaceId) || seenPaths.has(view.path)) {
      throwInvalidWorkspace(' Workspace 列表')
    }
    seenWorkspaceIds.add(view.workspaceId)
    seenPaths.add(view.path)
    for (const sessionId of view.sessionIds) {
      if (
        seenSessionIds.has(sessionId) ||
        seenSessionIds.size >= DESKTOP_WORKSPACE_SESSION_MAX_ITEMS
      ) {
        throwInvalidWorkspace(' Workspace 列表')
      }
      seenSessionIds.add(sessionId)
    }
    items.push(view)
  }

  return {
    items,
    archivedSessionIds: parseDesktopWorkspaceArchiveSnapshot(input).archivedSessionIds,
  }
}

/**
 * 严格解析 `workspace/create` 的幂等创建响应。
 * @throws `created` 非布尔值或工作区视图字段非法时抛出中文错误。
 */
export function parseDesktopWorkspaceCreateResult(input: unknown): DesktopWorkspaceCreateResult {
  if (!isRecord(input) || typeof input.created !== 'boolean') {
    throwInvalidWorkspace(' Workspace 创建结果')
  }
  return {
    workspace: parseDesktopWorkspaceView(input.workspace),
    created: input.created,
  }
}

/**
 * 严格解析工作区属性更新后返回的最新视图。
 * @throws 响应结构或工作区记录不合法时抛出中文错误。
 */
export function parseDesktopWorkspaceChangeResult(input: unknown): DesktopWorkspaceChangeResult {
  if (!isRecord(input)) throwInvalidWorkspace(' Workspace 更新结果')
  return { workspace: parseDesktopWorkspaceView(input.workspace) }
}

/**
 * 严格解析 `workspace/delete` 的删除确认响应。
 * @throws 响应未明确返回 `deleted: true` 时抛出中文错误。
 */
export function parseDesktopWorkspaceDeleteResult(input: unknown): DesktopWorkspaceDeleteResult {
  if (!isRecord(input) || input.deleted !== true) {
    throwInvalidWorkspace(' Workspace 移除结果')
  }
  return { deleted: true }
}

/**
 * 严格解析工作区完整持久化顺序，拒绝重复或超限标识。
 * @throws 数组超限、标识非法或存在重复项时抛出中文错误。
 */
export function parseDesktopWorkspaceOrderResult(input: unknown): DesktopWorkspaceOrderResult {
  if (
    !isRecord(input) ||
    !Array.isArray(input.workspaceIds) ||
    input.workspaceIds.length > DESKTOP_WORKSPACE_MAX_ITEMS
  ) {
    throwInvalidWorkspace(' Workspace 顺序')
  }
  const workspaceIds = input.workspaceIds.map(entry => readWorkspaceId(entry))
  if (new Set(workspaceIds).size !== workspaceIds.length) {
    throwInvalidWorkspace(' Workspace 顺序')
  }
  return { workspaceIds }
}

/**
 * 严格解析按工作区新建会话的最小返回结果，仅保留会话标识与可选预设名。
 * @throws 会话标识或可选预设字段不合法时抛出中文错误。
 */
export function parseDesktopWorkspaceSessionCreateResult(
  input: unknown,
): DesktopWorkspaceSessionCreateResult {
  if (!isRecord(input)) throwInvalidWorkspace(' Session 创建结果')
  const agentPreset =
    input.agentPreset === undefined
      ? undefined
      : readSafeString(
          input.agentPreset,
          DESKTOP_WORKSPACE_TITLE_MAX_LENGTH,
          ' Session Agent 预设',
          true,
        )
  return {
    sessionId: readSafeString(
      input.sessionId,
      DESKTOP_ARCHIVED_SESSION_ID_MAX_LENGTH,
      ' Session 创建结果',
    ),
    ...(agentPreset === undefined ? {} : { agentPreset }),
  }
}
