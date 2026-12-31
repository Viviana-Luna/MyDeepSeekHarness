/**
 * 数据库导航分组持久化 Hook：运行在 renderer，在 localStorage 中仅保存分组名称与连接归属 ID，
 * 不复制连接参数或凭据。监听跨窗口 `storage` 事件并在组件卸载时移除监听。
 */
import { useEffect, useRef, useState } from 'react'

/** 侧栏数据库导航的单层分组定义。 */
export interface DatabaseGroup {
  readonly id: string
  readonly name: string
}

interface StoredGroupState {
  readonly groups: DatabaseGroup[]
  readonly assignments: Record<string, string>
}

const GROUPS_STORAGE_KEY = 'mydsh.database.groups.v1'
const MAX_GROUP_COUNT = 100
const MAX_GROUP_NAME_LENGTH = 60
const MAX_ID_LENGTH = 128

function createEmptyGroupState(): StoredGroupState {
  return { groups: [], assignments: {} }
}

function isValidGroupRecord(entry: unknown): entry is DatabaseGroup {
  if (!entry || typeof entry !== 'object') return false
  const record = entry as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    record.id.length <= MAX_ID_LENGTH &&
    typeof record.name === 'string' &&
    record.name.trim().length > 0 &&
    record.name.length <= MAX_GROUP_NAME_LENGTH
  )
}

function loadStoredGroups(): StoredGroupState {
  try {
    const raw = window.localStorage.getItem(GROUPS_STORAGE_KEY)
    const parsed: unknown = JSON.parse(raw ?? 'null')
    if (!parsed || typeof parsed !== 'object') return createEmptyGroupState()
    const record = parsed as Record<string, unknown>
    if (!Array.isArray(record.groups)) return createEmptyGroupState()

    const groups = record.groups.filter(isValidGroupRecord).slice(0, MAX_GROUP_COUNT)
    const validGroupIds = new Set(groups.map(group => group.id))
    const rawAssignments =
      record.assignments && typeof record.assignments === 'object'
        ? (record.assignments as Record<string, unknown>)
        : {}

    const assignments: Record<string, string> = {}
    for (const [connectionId, groupId] of Object.entries(rawAssignments)) {
      if (
        connectionId.length <= MAX_ID_LENGTH &&
        typeof groupId === 'string' &&
        validGroupIds.has(groupId)
      ) {
        assignments[connectionId] = groupId
      }
    }
    return { groups, assignments }
  } catch {
    return createEmptyGroupState()
  }
}

function writeStoredGroups(next: StoredGroupState): void {
  try {
    window.localStorage.setItem(GROUPS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    throw new Error('无法保存数据库分组，请检查本地存储后重试。')
  }
}

/**
 * 管理数据库导航分组的增删改与连接归属映射；仅在本地存储写入成功后更新界面状态。
 * @throws 名称不合法、重名、超限或本地存储写入失败时抛出中文错误。
 */
export function useDatabaseGroups() {
  const [state, setState] = useState<StoredGroupState>(loadStoredGroups)
  const latestRef = useRef<StoredGroupState>(state)

  const commitState = (next: StoredGroupState) => {
    writeStoredGroups(next)
    latestRef.current = next
    setState(next)
  }

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== GROUPS_STORAGE_KEY && event.key !== null) return
      const reloaded = loadStoredGroups()
      latestRef.current = reloaded
      setState(reloaded)
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [])

  const saveGroup = (rawName: string, id: string | null = null): string => {
    const current = latestRef.current
    const trimmed = rawName.trim()
    if (id && !current.groups.some(group => group.id === id)) {
      throw new Error('分组已不存在，请重新选择。')
    }
    if (!trimmed || trimmed.length > MAX_GROUP_NAME_LENGTH) {
      throw new Error('分组名称需为 1～60 个字符。')
    }
    if (current.groups.some(group => group.id !== id && group.name === trimmed)) {
      throw new Error('已有同名分组，请换一个名称。')
    }
    if (!id && current.groups.length >= MAX_GROUP_COUNT) {
      throw new Error(`分组最多可创建 ${MAX_GROUP_COUNT} 个。`)
    }
    const nextGroup: DatabaseGroup = { id: id ?? crypto.randomUUID(), name: trimmed }
    const nextGroups = id
      ? current.groups.map(item => (item.id === id ? nextGroup : item))
      : [...current.groups, nextGroup]
    commitState({ ...current, groups: nextGroups })
    return nextGroup.id
  }

  const moveConnection = (connectionId: string, groupId: string | null): void => {
    const current = latestRef.current
    if (groupId && !current.groups.some(group => group.id === groupId)) {
      throw new Error('分组已不存在，请重新选择。')
    }
    const nextAssignments = { ...current.assignments }
    if (groupId) nextAssignments[connectionId] = groupId
    else delete nextAssignments[connectionId]
    commitState({ ...current, assignments: nextAssignments })
  }

  const removeGroup = (groupId: string): void => {
    const current = latestRef.current
    const nextGroups = current.groups.filter(group => group.id !== groupId)
    const nextAssignments: Record<string, string> = {}
    for (const [connectionId, assignedId] of Object.entries(current.assignments)) {
      if (assignedId !== groupId) nextAssignments[connectionId] = assignedId
    }
    commitState({ groups: nextGroups, assignments: nextAssignments })
  }

  return {
    groups: state.groups,
    assignments: state.assignments,
    saveGroup,
    moveConnection,
    removeGroup,
  }
}
