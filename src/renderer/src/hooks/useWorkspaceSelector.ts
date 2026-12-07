/**
 * WorkspaceStore 细粒度切片订阅 Hook：通过 `useSyncExternalStore` 与自定义比较函数，
 * 避免原生会话流式 `liveEvents` 更新导致顶层外壳、面板与非关联组件整树重渲染。
 * 运行在 renderer；兼容仅 mock `useWorkspaceSnapshot` 的既有单测夹具。
 */
import { createContext, useContext, useRef, useSyncExternalStore, type Context } from 'react'
import type { WorkspaceSnapshot } from '../models/workspace/store.ts'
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

function readWorkspaceSnapshot(
  store: ReturnType<typeof workspaceHook.useWorkspaceStore>,
  sessionId: string | null,
  hasSubscribableStore: boolean,
  readFallbackSnapshot: typeof workspaceHook.useWorkspaceSnapshot,
): WorkspaceSnapshot {
  if (!hasSubscribableStore) return readFallbackSnapshot()
  return sessionId === null ? store.getSnapshot() : store.sessionSnapshot(sessionId)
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
  // 单测常通过局部 mock 替换 hooks/useWorkspace.ts 而不实现 store.subscribe；此时回退读取同步快照函数。
  const readFallbackSnapshot = workspaceHook.useWorkspaceSnapshot

  const getSelection = (): T => {
    const rawSnapshot = readWorkspaceSnapshot(
      store,
      sessionId,
      hasSubscribableStore,
      readFallbackSnapshot,
    )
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
