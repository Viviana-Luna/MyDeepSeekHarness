/**
 * WorkspaceStore 细粒度切片订阅 Hook：通过 `useSyncExternalStore` 与自定义比较函数，
 * 避免原生会话流式 `liveEvents` 更新导致顶层外壳、面板与非关联组件整树重渲染。
 * 运行在 renderer；兼容仅 mock `useWorkspaceSnapshot` 的既有单测夹具。
 */
import { createContext, useContext, useRef, useSyncExternalStore, type Context } from 'react'
import type { DesktopShortcutOverrides } from '../../../shared/shortcuts.ts'
import type { ProjectSummary } from '../domain/project.ts'
import type { WorkspaceSnapshot, WorkspaceStore } from '../models/workspace/store.ts'
import * as workspaceHook from './useWorkspace.ts'

const FALLBACK_SESSION_SCOPE = createContext<string | null>(null)
const NOOP_SUBSCRIBE = () => () => undefined
const REACT_CONTEXT_TYPE = Symbol.for('react.context')

function resolveSessionScopeContext(): Context<string | null> {
  let candidate: unknown
  try {
    candidate = workspaceHook.SessionScope
  } catch {
    candidate = undefined
  }
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    '$$typeof' in candidate &&
    (candidate as { $$typeof?: unknown }).$$typeof === REACT_CONTEXT_TYPE
  ) {
    return candidate as Context<string | null>
  }
  return FALLBACK_SESSION_SCOPE
}

/** 浅比较两个对象或原始值；用于 `useWorkspaceSelector` 的多字段对象切片比较。 */
export function shallowEqual<T>(left: T, right: T): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) {
    return false
  }
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false
    if (!Object.is(leftRecord[key], rightRecord[key])) return false
  }
  return true
}

function safeReadWorkspaceSnapshot(): WorkspaceSnapshot {
  return workspaceHook.useWorkspaceSnapshot()
}

function readWorkspaceSnapshot(
  store: ReturnType<typeof workspaceHook.useWorkspaceStore>,
  sessionId: string | null,
  hasSubscribableStore: boolean,
): WorkspaceSnapshot {
  if (!hasSubscribableStore) return safeReadWorkspaceSnapshot()
  return sessionId === null ? store.getSnapshot() : store.sessionSnapshot(sessionId)
}

/**
 * 可选读取桌面快捷键覆写映射；若测试仅局部 mock 了 `useWorkspaceStore` 或未挂载 Umi Model 上下文，则安全降级为 `undefined`。
 */
export function useOptionalDesktopShortcuts(): DesktopShortcutOverrides | undefined {
  let store: Partial<WorkspaceStore> | null | undefined = null
  try {
    store = workspaceHook.useWorkspaceStore()
  } catch {
    store = null
  }
  const hasSubscribableStore =
    store !== null &&
    store !== undefined &&
    typeof store.subscribe === 'function' &&
    typeof store.getSnapshot === 'function'
  const subscribe =
    store !== null && store !== undefined && typeof store.subscribe === 'function'
      ? store.subscribe
      : NOOP_SUBSCRIBE
  const getSelection = () => {
    if (hasSubscribableStore && store !== null && store !== undefined && store.getSnapshot) {
      return store.getSnapshot().settings?.shortcuts
    }
    try {
      const read = workspaceHook.useWorkspaceSnapshot
      return typeof read === 'function' ? read().settings?.shortcuts : undefined
    } catch {
      return undefined
    }
  }
  return useSyncExternalStore(subscribe, getSelection, getSelection)
}

/**
 * 可选读取当前选中的代码项目及 Store 句柄；在未挂载 Umi Model 的孤立单测中安全降级返回 `undefined`。
 */
export function useOptionalSelectedCodeProject(): {
  readonly project: ProjectSummary | undefined
  readonly store: WorkspaceStore | null
} {
  let store: Partial<WorkspaceStore> | null | undefined = null
  try {
    store = workspaceHook.useWorkspaceStore()
  } catch {
    store = null
  }
  const hasSubscribableStore =
    store !== null &&
    store !== undefined &&
    typeof store.subscribe === 'function' &&
    typeof store.getSnapshot === 'function'
  const subscribe = hasSubscribableStore && store?.subscribe ? store.subscribe : NOOP_SUBSCRIBE
  const getSelection = (): ProjectSummary | undefined => {
    if (!hasSubscribableStore || !store?.getSnapshot) return undefined
    const snapshot = store.getSnapshot()
    return snapshot.projects.find(item => item.id === snapshot.selectedProjectId)
  }
  const project = useSyncExternalStore(subscribe, getSelection, getSelection)
  return {
    project,
    store:
      store !== null && store !== undefined && typeof store.selectProjectPath === 'function'
        ? (store as WorkspaceStore)
        : null,
  }
}

/**
 * 订阅 `WorkspaceSnapshot` 的指定切片；仅当选中值在 `isEqual` 下发生变化时触发组件重渲染。
 */
export function useWorkspaceSelector<T>(
  selector: (snapshot: WorkspaceSnapshot) => T,
  isEqual: (left: T, right: T) => boolean = Object.is,
): T {
  const store = workspaceHook.useWorkspaceStore()
  const sessionId = useContext(resolveSessionScopeContext())
  const cacheRef = useRef<{
    snapshot: WorkspaceSnapshot
    selector: (snapshot: WorkspaceSnapshot) => T
    selected: T
  } | null>(null)

  const hasSubscribableStore =
    store !== null &&
    store !== undefined &&
    typeof store.subscribe === 'function' &&
    typeof store.getSnapshot === 'function'

  const subscribe = hasSubscribableStore ? store.subscribe : NOOP_SUBSCRIBE

  const getSelection = (): T => {
    const rawSnapshot = readWorkspaceSnapshot(store, sessionId, hasSubscribableStore)
    const cached = cacheRef.current
    if (
      cached !== null &&
      Object.is(cached.snapshot, rawSnapshot) &&
      cached.selector === selector
    ) {
      return cached.selected
    }
    const nextSelected = selector(rawSnapshot)
    if (cached !== null && isEqual(cached.selected, nextSelected)) {
      cacheRef.current = { snapshot: rawSnapshot, selector, selected: cached.selected }
      return cached.selected
    }
    cacheRef.current = { snapshot: rawSnapshot, selector, selected: nextSelected }
    return nextSelected
  }

  return useSyncExternalStore(subscribe, getSelection, getSelection)
}
