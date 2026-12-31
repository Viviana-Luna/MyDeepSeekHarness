/**
 * 主进程受管多路径项目的 IPC 请求载荷与返回值校验器：运行在 Electron 主进程。
 * 在边界层把来自 renderer 与运行核心的数据收口为可信结构，不持有外部资源。
 */
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS } from '../../shared/chat-assets.ts'
import {
  assertValidManagedProjectName,
  assertValidManagedProjectPathList,
  isDesktopProjectDeleteSessionAction,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_PATHS,
  type DesktopManagedProject,
  type DesktopProjectDeleteResult,
} from '../../shared/projects.ts'
import { isRecord } from '../../shared/validation.ts'
import {
  assertSafeAttachedFolderPath,
  isUncOrDevicePath,
} from '../attachments/chat-asset-security.ts'
import { boundedString, rejectUnexpectedFields } from './host-payload-validators.ts'

function parseStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`MyDSH 运行核心 ${label} 必须是路径数组`)
  const items: string[] = []
  for (const candidate of value) {
    if (typeof candidate !== 'string') throw new Error(`MyDSH 运行核心 ${label} 项必须是字符串`)
    items.push(candidate)
  }
  const normalized = assertValidManagedProjectPathList(items)
  for (const item of normalized) {
    if (!isAbsolute(item)) throw new Error(`MyDSH 运行核心 ${label} 必须是绝对路径`)
  }
  return normalized
}

/** 校验创建受管项目的参数：挂载了路径时允许名称留空自动命名，未挂载路径时必须提供名称。 */
export function parseCreateManagedProjectArgument(
  value: Record<string, unknown>,
): Record<string, unknown> {
  rejectUnexpectedFields(value, ['name', 'paths'], '创建项目请求')
  const rawName = value.name === undefined ? '' : value.name
  if (typeof rawName !== 'string' || rawName.length > MAX_PROJECT_NAME_LENGTH) {
    throw new Error('MyDSH 运行核心 项目名称参数无效')
  }
  const paths = parseStringArray(value.paths, '项目路径')
  const trimmedName = rawName.trim()
  if (paths.length === 0) {
    assertValidManagedProjectName(trimmedName)
  }
  return { name: trimmedName, paths }
}

/** 校验更新受管项目名称或路径列表的参数，至少提供其中一项。 */
export function parseUpdateManagedProjectArgument(
  value: Record<string, unknown>,
): Record<string, unknown> {
  rejectUnexpectedFields(value, ['projectId', 'name', 'paths'], '更新项目请求')
  const projectId = boundedString(value.projectId, 'projectId')
  const hasName = value.name !== undefined
  const hasPaths = value.paths !== undefined
  if (!hasName && !hasPaths) throw new Error('更新项目必须提供新名称或路径列表')
  const name = hasName
    ? assertValidManagedProjectName(boundedString(value.name, 'name', MAX_PROJECT_NAME_LENGTH))
    : null
  const paths = hasPaths ? parseStringArray(value.paths, '项目路径') : null
  return { projectId, name, paths }
}

/** 校验调整受管项目排序位置的参数。 */
export function parseReorderManagedProjectArgument(
  value: Record<string, unknown>,
): Record<string, unknown> {
  rejectUnexpectedFields(value, ['projectId', 'beforeProjectId'], '排序项目请求')
  const projectId = boundedString(value.projectId, 'projectId')
  const beforeProjectId =
    value.beforeProjectId === null || value.beforeProjectId === undefined
      ? null
      : boundedString(value.beforeProjectId, 'beforeProjectId')
  return { projectId, beforeProjectId }
}

const MAX_REORDER_PROJECT_IDS = 500

/** 校验按完整 ID 序列原子保存受管项目排序的参数。 */
export function parseSetManagedProjectOrderArgument(
  value: Record<string, unknown>,
): Record<string, unknown> {
  rejectUnexpectedFields(value, ['projectIds'], '保存项目顺序请求')
  if (!Array.isArray(value.projectIds) || value.projectIds.length > MAX_REORDER_PROJECT_IDS) {
    throw new Error('MyDSH 运行核心 projectIds 参数必须是受限长度的字符串数组')
  }
  const projectIds = value.projectIds.map(item => boundedString(item, 'projectId'))
  return { projectIds }
}

/** 校验调整受管项目内部会话排序位置的参数。 */
export function parseReorderManagedProjectSessionArgument(
  value: Record<string, unknown>,
): Record<string, unknown> {
  rejectUnexpectedFields(value, ['projectId', 'sessionId', 'beforeSessionId'], '排序项目会话请求')
  const projectId = boundedString(value.projectId, 'projectId')
  const sessionId = boundedString(value.sessionId, 'sessionId')
  const beforeSessionId =
    value.beforeSessionId === null || value.beforeSessionId === undefined
      ? null
      : boundedString(value.beforeSessionId, 'beforeSessionId')
  return { projectId, sessionId, beforeSessionId }
}

/** 校验将新建会话显式绑定到目标受管项目的参数。 */
export function parseAttachManagedProjectSessionArgument(
  value: Record<string, unknown>,
): Record<string, unknown> {
  rejectUnexpectedFields(value, ['projectId', 'sessionId'], '绑定项目会话请求')
  const projectId = boundedString(value.projectId, 'projectId').trim()
  const sessionId = boundedString(value.sessionId, 'sessionId').trim()
  if (!projectId || projectId.includes('\0')) throw new Error('MyDSH 运行核心 projectId 参数无效')
  if (!sessionId || sessionId.includes('\0')) throw new Error('MyDSH 运行核心 sessionId 参数无效')
  return { projectId, sessionId }
}

/** 校验删除受管项目及会话处理策略（永久删除或迁入 Work）的参数。 */
export function parseDeleteManagedProjectArgument(
  value: Record<string, unknown>,
): Record<string, unknown> {
  rejectUnexpectedFields(value, ['projectId', 'sessionAction'], '删除项目请求')
  const projectId = boundedString(value.projectId, 'projectId')
  if (!isDesktopProjectDeleteSessionAction(value.sessionAction)) {
    throw new Error('MyDSH 运行核心 项目删除会话策略无效')
  }
  return { projectId, sessionAction: value.sessionAction }
}

/** 校验登记原生会话只读参考目录的参数。 */
export function parseRegisterAttachedFoldersArgument(
  value: Record<string, unknown>,
): Record<string, unknown> {
  rejectUnexpectedFields(value, ['sessionId', 'directories'], '登记会话附加目录请求')
  const sessionId = boundedString(value.sessionId, 'sessionId').trim()
  if (!sessionId || sessionId.includes('\0')) throw new Error('MyDSH 运行核心 sessionId 参数无效')
  if (
    !Array.isArray(value.directories) ||
    value.directories.length > DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS
  ) {
    throw new Error(
      `MyDSH 运行核心 附加目录最多允许 ${String(DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS)} 个`,
    )
  }
  const mydshHome = process.env.MYDSH_HOME || join(homedir(), '.mydsh')
  const directories: string[] = []
  for (const item of value.directories) {
    if (typeof item !== 'string') {
      throw new Error('MyDSH 运行核心 附加目录路径无效')
    }
    const trimmed = item.trim()
    if (
      !trimmed ||
      trimmed.length > 4_096 ||
      trimmed.includes('\0') ||
      isUncOrDevicePath(trimmed) ||
      !isAbsolute(trimmed)
    ) {
      throw new Error('MyDSH 运行核心 附加目录路径无效')
    }
    assertSafeAttachedFolderPath(resolve(trimmed), mydshHome)
    directories.push(trimmed)
  }
  return { sessionId, directories }
}

/** 校验单条受管项目返回值。 */
export function parseDesktopManagedProject(value: unknown): DesktopManagedProject {
  if (!isRecord(value)) throw new Error('MyDSH 运行核心 返回了无效的项目记录')
  const id = boundedString(value.id, 'id')
  const name = boundedString(value.name, 'name', MAX_PROJECT_NAME_LENGTH)
  const createdAt = boundedString(value.createdAt, 'createdAt', 120)
  const updatedAt = boundedString(value.updatedAt, 'updatedAt', 120)
  if (!Array.isArray(value.paths) || value.paths.length > MAX_PROJECT_PATHS) {
    throw new Error('MyDSH 运行核心 返回了无效的项目路径列表')
  }
  const paths: string[] = []
  for (const item of value.paths) {
    if (typeof item !== 'string' || !item || item.includes('\0') || !isAbsolute(item)) {
      throw new Error('MyDSH 运行核心 返回了无效的项目路径')
    }
    paths.push(item)
  }
  const sessionIds = Array.isArray(value.sessionIds)
    ? value.sessionIds.map(item => boundedString(item, 'sessionId'))
    : []
  return { id, name, paths, sessionIds, createdAt, updatedAt }
}

/** 校验受管项目列表返回值。 */
export function parseDesktopManagedProjectList(value: unknown): DesktopManagedProject[] {
  if (!Array.isArray(value)) throw new Error('MyDSH 运行核心 返回了无效的项目列表')
  return value.map(parseDesktopManagedProject)
}

/** 校验删除受管项目的结构化结果。 */
export function parseDesktopProjectDeleteResult(value: unknown): DesktopProjectDeleteResult {
  if (
    !isRecord(value) ||
    !isDesktopProjectDeleteSessionAction(value.sessionAction) ||
    !Array.isArray(value.affectedSessionIds) ||
    !Array.isArray(value.archivedSessionIds)
  ) {
    throw new Error('MyDSH 运行核心 返回了无效的项目删除结果')
  }
  const projectId = boundedString(value.projectId, 'projectId')
  const affectedSessionIds = value.affectedSessionIds.map(item => boundedString(item, 'sessionId'))
  const archivedSessionIds = value.archivedSessionIds.map(item => boundedString(item, 'sessionId'))
  return { projectId, sessionAction: value.sessionAction, affectedSessionIds, archivedSessionIds }
}
