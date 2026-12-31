/**
 * 数据库浏览与查询状态 Hook：运行在 renderer，管理连接列表、多级树缓存、SQL 草稿与请求取消。
 * 拥有生命周期与当前请求的 AbortController；组件卸载时中止请求并关闭窗口拥有的全部数据库连接。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import type {
  DatabaseProfile,
  DatabaseResult,
  DatabaseStatus,
} from '../../../../../packages/connections/database/types.d.ts'
import { callRemote } from '../../plugins/sdk.ts'
import {
  createBrowseHandler,
  createObjectAndDraftHandlers,
  createQueryAndTestHandlers,
  createSelectCatalogHandler,
  createSelectSchemaHandler,
  createSelectTableHandler,
  createSessionControlHandlers,
  type BrowserActionContext,
  type DatabaseRemoteCall,
  type RunDatabaseTask,
} from './database-browser-actions.ts'
import {
  createInitialDatabaseView,
  stripDatabaseRemoteError,
  type DatabaseOperationState,
  type DatabaseViewState,
} from './database-view-state.ts'
import { databaseNodeKey } from './DatabaseNavigator.tsx'
import { databaseGroupKey } from './DatabaseTreeGroups.tsx'

export type { DatabaseRemoteCall } from './database-browser-actions.ts'

interface BrowserHookInput {
  ensureDatabaseView(): void
  groupAssignments: Readonly<Record<string, string>>
  savingRef: RefObject<boolean>
  recordHistory(entry: {
    profile: DatabaseProfile
    catalog?: string | null
    schema: string | null
    sql: string
    result: DatabaseResult
  }): void
}

function createTaskRunner(input: {
  lifetimeRef: RefObject<AbortController | null>
  pendingRef: RefObject<AbortController | null>
  selectedRef: RefObject<string | null>
  savingRef: RefObject<boolean>
  cancellingRef: RefObject<boolean>
  connectionsRef: RefObject<DatabaseProfile[]>
  setOperation: Dispatch<SetStateAction<DatabaseOperationState | null>>
  setViews: Dispatch<SetStateAction<Record<string, DatabaseViewState>>>
  updateView: (id: string, patch: Partial<DatabaseViewState>) => void
}): RunDatabaseTask {
  return async ({ id, label, work, commit }) => {
    if (input.pendingRef.current || input.savingRef.current || input.cancellingRef.current) return
    const controller = new AbortController()
    input.pendingRef.current = controller
    const signal = AbortSignal.any([controller.signal, input.lifetimeRef.current!.signal])
    input.setOperation({ id, label })
    input.updateView(id, { error: null, notice: null })
    try {
      const value = await work(signal)
      const isCurrent =
        !signal.aborted &&
        input.pendingRef.current === controller &&
        input.selectedRef.current === id
      if (isCurrent) commit(value)
    } catch (cause) {
      const isCurrent =
        !signal.aborted &&
        input.pendingRef.current === controller &&
        input.selectedRef.current === id
      if (isCurrent) {
        const message = stripDatabaseRemoteError(cause)
        input.setViews(current => {
          const profile = input.connectionsRef.current.find(item => item.id === id)
          const base = current[id] ?? createInitialDatabaseView(profile)
          const isConnected =
            profile?.engine === 'postgresql' ? Boolean(base.catalogs) : Boolean(base.schemas)
          return {
            ...current,
            [id]: {
              ...base,
              error: message,
              connectionError: isConnected ? base.connectionError : message,
            },
          }
        })
      }
    } finally {
      if (input.pendingRef.current === controller) {
        input.pendingRef.current = null
        if (!input.lifetimeRef.current?.signal.aborted) input.setOperation(null)
      }
    }
  }
}

function useDatabaseStatusLifecycle(input: {
  lifetimeRef: RefObject<AbortController | null>
  pendingRef: RefObject<AbortController | null>
  statusRevisionRef: RefObject<number>
  setState: Dispatch<SetStateAction<DatabaseStatus>>
  setLoaded: Dispatch<SetStateAction<boolean>>
  setSelected: Dispatch<SetStateAction<string | null>>
  setViews: Dispatch<SetStateAction<Record<string, DatabaseViewState>>>
  setError: Dispatch<SetStateAction<string | null>>
}) {
  const {
    lifetimeRef,
    pendingRef,
    statusRevisionRef,
    setState,
    setLoaded,
    setSelected,
    setViews,
    setError,
  } = input

  const call = useCallback<DatabaseRemoteCall>(
    (method, args = {}, signal) =>
      callRemote(
        `mydshDatabase/${method}`,
        args,
        signal ?? lifetimeRef.current?.signal,
      ) as Promise<never>,
    [lifetimeRef],
  )

  const reportError = useCallback(
    (cause: unknown) => {
      if (!lifetimeRef.current?.signal.aborted) setError(stripDatabaseRemoteError(cause))
    },
    [lifetimeRef, setError],
  )

  const refresh = useCallback(async () => {
    statusRevisionRef.current += 1
    const revision = statusRevisionRef.current
    const nextStatus = await call<DatabaseStatus>('status')
    if (lifetimeRef.current?.signal.aborted || revision !== statusRevisionRef.current) return
    setState(nextStatus)
    setLoaded(true)
    setSelected(current =>
      nextStatus.connections.some(item => item.id === current) ? current : null,
    )
    setViews(current =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) =>
          nextStatus.connections.some(item => item.id === id),
        ),
      ),
    )
  }, [call, lifetimeRef, setLoaded, setSelected, setState, setViews, statusRevisionRef])

  useEffect(() => {
    const controller = new AbortController()
    lifetimeRef.current = controller
    void refresh().catch(reportError)
    return () => {
      controller.abort()
      pendingRef.current?.abort()
      void callRemote('mydshDatabase/closeAll', {}).catch(() => {})
    }
  }, [lifetimeRef, pendingRef, refresh, reportError])

  return { call, refresh, reportError }
}

function useBrowserAtoms() {
  const [state, setState] = useState<DatabaseStatus>({
    supported: true,
    connections: [],
    busyIds: [],
  })
  const [selected, setSelected] = useState<string | null>(null)
  const [views, setViews] = useState<Record<string, DatabaseViewState>>({})
  const [expanded, setExpanded] = useState<string[]>([])
  const [search, setSearch] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [operation, setOperation] = useState<DatabaseOperationState | null>(null)
  const [cancelling, setCancelling] = useState(false)

  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const viewsRef = useRef(views)
  viewsRef.current = views
  const connectionsRef = useRef(state.connections)
  connectionsRef.current = state.connections
  const cancellingRef = useRef(cancelling)
  cancellingRef.current = cancelling
  const lifetimeRef = useRef<AbortController | null>(null)
  const pendingRef = useRef<AbortController | null>(null)
  const statusRevisionRef = useRef(0)

  const updateView = useCallback((id: string, patch: Partial<DatabaseViewState>) => {
    setViews(current => ({
      ...current,
      [id]: {
        ...createInitialDatabaseView(connectionsRef.current.find(item => item.id === id)),
        ...current[id],
        ...patch,
      },
    }))
  }, [])

  return {
    state,
    setState,
    selected,
    setSelected,
    views,
    setViews,
    expanded,
    setExpanded,
    search,
    setSearch,
    loaded,
    setLoaded,
    error,
    setError,
    operation,
    setOperation,
    cancelling,
    setCancelling,
    refs: {
      selectedRef,
      viewsRef,
      connectionsRef,
      cancellingRef,
      lifetimeRef,
      pendingRef,
      statusRevisionRef,
    },
    updateView,
  }
}

function createSelectionPrimitives(
  atoms: ReturnType<typeof useBrowserAtoms>,
  input: BrowserHookInput,
) {
  const { refs } = atoms
  const chooseConnection = (id: string | null) => {
    if (id !== null) input.ensureDatabaseView()
    refs.pendingRef.current?.abort()
    refs.pendingRef.current = null
    refs.selectedRef.current = id
    atoms.setSelected(id)
    atoms.setOperation(null)
    atoms.setError(null)
  }
  const expandPath = (id: string, schema?: string | null, catalog?: string | null) => {
    const groupId = input.groupAssignments[id]
    atoms.setExpanded(current => [
      ...new Set([
        ...current,
        ...(groupId ? [databaseGroupKey(groupId)] : []),
        databaseNodeKey(id),
        ...(catalog ? [databaseNodeKey(id, undefined, undefined, catalog)] : []),
        ...(schema ? [databaseNodeKey(id, schema, undefined, catalog)] : []),
      ]),
    ])
  }
  const applySavedConnection = (saved: DatabaseProfile) => {
    refs.selectedRef.current = saved.id
    atoms.setSelected(saved.id)
    atoms.setViews(current => ({
      ...current,
      [saved.id]: { ...createInitialDatabaseView(saved), sql: current[saved.id]?.sql ?? '' },
    }))
  }
  return { chooseConnection, expandPath, applySavedConnection }
}

function wireBrowserHandlers(
  atoms: ReturnType<typeof useBrowserAtoms>,
  call: DatabaseRemoteCall,
  input: BrowserHookInput,
) {
  const { refs, updateView } = atoms
  const { chooseConnection, expandPath, applySavedConnection } = createSelectionPrimitives(
    atoms,
    input,
  )
  const runTask = createTaskRunner({
    ...refs,
    savingRef: input.savingRef,
    setOperation: atoms.setOperation,
    setViews: atoms.setViews,
    updateView,
  })
  const ctx: BrowserActionContext = {
    call,
    runTask,
    viewsRef: refs.viewsRef,
    setViews: atoms.setViews,
    updateView,
    chooseConnection,
    expandPath,
  }
  const browse = createBrowseHandler(ctx)
  const selectCatalog = createSelectCatalogHandler(ctx)
  const selectSchema = createSelectSchemaHandler(ctx)
  const selectTable = createSelectTableHandler(ctx)
  const sessionControl = createSessionControlHandlers({
    call,
    operation: atoms.operation,
    savingRef: input.savingRef,
    ...refs,
    setOperation: atoms.setOperation,
    setCancelling: atoms.setCancelling,
    setViews: atoms.setViews,
    setExpanded: atoms.setExpanded,
    updateView,
  })
  const objectHandlers = createObjectAndDraftHandlers({
    viewsRef: refs.viewsRef,
    savingRef: input.savingRef,
    cancellingRef: refs.cancellingRef,
    chooseConnection,
    expandPath,
    updateView,
    browse,
    selectCatalog,
    selectSchema,
    selectTable,
  })
  const queryHandlers = createQueryAndTestHandlers({
    call,
    runTask,
    selectedRef: refs.selectedRef,
    savingRef: input.savingRef,
    cancellingRef: refs.cancellingRef,
    operation: atoms.operation,
    chooseConnection,
    updateView,
    recordHistory: input.recordHistory,
  })

  return {
    chooseConnection,
    browse,
    selectCatalog,
    selectSchema,
    selectTable,
    applySavedConnection,
    ...sessionControl,
    ...objectHandlers,
    ...queryHandlers,
  }
}

/** 驱动数据库工作区的多级对象浏览、查询执行、取消与断开生命周期。 */
export function useDatabaseBrowserState(input: BrowserHookInput) {
  const atoms = useBrowserAtoms()
  const lifecycle = useDatabaseStatusLifecycle({
    lifetimeRef: atoms.refs.lifetimeRef,
    pendingRef: atoms.refs.pendingRef,
    statusRevisionRef: atoms.refs.statusRevisionRef,
    setState: atoms.setState,
    setLoaded: atoms.setLoaded,
    setSelected: atoms.setSelected,
    setViews: atoms.setViews,
    setError: atoms.setError,
  })
  const handlers = wireBrowserHandlers(atoms, lifecycle.call, input)

  return {
    state: atoms.state,
    selected: atoms.selected,
    views: atoms.views,
    expanded: atoms.expanded,
    setExpanded: atoms.setExpanded,
    search: atoms.search,
    setSearch: atoms.setSearch,
    loaded: atoms.loaded,
    error: atoms.error,
    setError: atoms.setError,
    operation: atoms.operation,
    cancelling: atoms.cancelling,
    lifetimeRef: atoms.refs.lifetimeRef,
    updateView: atoms.updateView,
    ...lifecycle,
    ...handlers,
  }
}
