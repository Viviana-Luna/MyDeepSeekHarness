/**
 * SSH 工作区状态与远端调用控制器：运行在 renderer，协调主机列表刷新、连接/测试/取消、
 * 主机指纹确认、终端标签切换/关闭及新建编辑保存流程。
 * 拥有生命周期与进行中请求的 AbortController；组件卸载时中止请求并关闭窗口拥有的全部 SSH 终端。
 */
import { Form, type Modal } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import type {
  SaveSshProfile,
  SshAgentAccess,
  SshProfile,
  SshStatus,
  SshTerminal as TerminalState,
} from '../../../../../packages/connections/ssh/types.d.ts'
import { callRemote, useWorkspaceSnapshot, useWorkspaceStore } from '../../plugins/sdk.ts'
import {
  cloneSshAgentAccess,
  createDefaultSshAgentAccess,
  validateSshAgentAccessDraft,
} from './SshAgentAccessTab.tsx'
import {
  buildSaveSshRequest,
  buildWorkspaceViewHandlers,
  createCloseTerminalHandler,
  createConnectHostHandler,
  createHostActionHandler,
  createInitialSshFormValues,
  deriveSshWorkspaceSnapshot,
  type SshHostChallenge,
  type SshRemoteCall,
} from './ssh-workspace-actions.ts'

export type { SshHostChallenge } from './ssh-workspace-actions.ts'

const EMPTY_STATUS: SshStatus = { supported: true, connections: [], terminals: [] }
const RECENT_STORAGE_KEY = 'mydsh.ssh.recent.v1'
const MAX_RECENT_HOSTS = 6

function formatRemoteError(value: unknown): string {
  return (value instanceof Error ? value.message : String(value))
    .replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
    .replace(/^Error:\s*/u, '')
}

function readStoredRecentHostIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_STORAGE_KEY) ?? '[]')
    if (!Array.isArray(parsed)) return []
    const unique = new Set<string>()
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0 && item.length <= 128) {
        unique.add(item)
      }
      if (unique.size >= MAX_RECENT_HOSTS) break
    }
    return [...unique]
  } catch {
    return []
  }
}

function useRecentHostIds() {
  const [recentIds, setRecentIds] = useState<string[]>(readStoredRecentHostIds)

  useEffect(() => {
    try {
      // 最近使用列表只存连接标识，不复制地址、用户名或认证凭据。
      window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(recentIds))
    } catch {
      // 本地存储不可用时退化为当前窗口内存保存，不阻塞正常连接。
    }
  }, [recentIds])

  const recordRecentHost = useCallback((hostId: string) => {
    setRecentIds(current =>
      [hostId, ...current.filter(item => item !== hostId)].slice(0, MAX_RECENT_HOSTS),
    )
  }, [])

  return { recentIds, recordRecentHost }
}

function useSshHostForm(input: {
  selectedProjectId: string | null
  busy: boolean
  call: SshRemoteCall
  refresh: () => Promise<void>
  runExclusive: (work: () => Promise<void>) => Promise<void>
  setSelectedId: Dispatch<SetStateAction<string | null>>
  setError: Dispatch<SetStateAction<string | null>>
  reportError: (caught: unknown) => void
}) {
  const [editing, setEditing] = useState<SshProfile | 'new' | null>(null)
  const [formTab, setFormTab] = useState('connection')
  const [agentAccess, setAgentAccess] = useState<SshAgentAccess>(createDefaultSshAgentAccess)
  const [form] = Form.useForm<SaveSshProfile>()

  const openEditor = (target: SshProfile | 'new') => {
    input.setError(null)
    setFormTab('connection')
    setAgentAccess(
      target === 'new' ? createDefaultSshAgentAccess() : cloneSshAgentAccess(target.agentAccess),
    )
    form.resetFields()
    form.setFieldsValue(createInitialSshFormValues(target, input.selectedProjectId))
    setEditing(target)
  }

  const closeEditor = () => {
    if (input.busy) return
    form.resetFields()
    setFormTab('connection')
    setAgentAccess(createDefaultSshAgentAccess())
    setEditing(null)
  }

  const saveProfile = async () => {
    const values = await form.validateFields()
    const accessError = validateSshAgentAccessDraft(agentAccess)
    if (accessError) {
      setFormTab('agentAccess')
      input.setError(accessError)
      return
    }
    const previous = editing === 'new' ? null : editing
    await input.runExclusive(async () => {
      const request = buildSaveSshRequest({ values, previous, agentAccess })
      const saved = await input.call<SshProfile>('save', { request })
      form.resetFields()
      setFormTab('connection')
      setAgentAccess(createDefaultSshAgentAccess())
      setEditing(null)
      input.setSelectedId(saved.id)
      try {
        if (!previous && saved.auth === 'key') {
          await input.call('importKey', { id: saved.id, revision: saved.revision })
        }
      } finally {
        await input.refresh()
      }
    })
  }

  const submitDialog = () => {
    void saveProfile().catch(caught => {
      if (caught && typeof caught === 'object' && 'errorFields' in caught) {
        setFormTab('connection')
        return
      }
      input.reportError(caught)
    })
  }

  return {
    editing,
    formTab,
    setFormTab,
    agentAccess,
    setAgentAccess,
    form,
    openEditor,
    closeEditor,
    submitDialog,
  }
}

function useSshLifecycle(input: {
  lifetimeRef: RefObject<AbortController | null>
  pendingRef: RefObject<AbortController | null>
  setState: Dispatch<SetStateAction<SshStatus>>
  setLoaded: Dispatch<SetStateAction<boolean>>
  setSelectedId: Dispatch<SetStateAction<string | null>>
  setError: Dispatch<SetStateAction<string | null>>
}) {
  const { lifetimeRef, pendingRef, setState, setLoaded, setSelectedId, setError } = input

  const call = useCallback<SshRemoteCall>(
    (method, args = {}, signal) =>
      callRemote(
        `mydshSsh/${method}`,
        args,
        signal ?? lifetimeRef.current?.signal,
      ) as Promise<never>,
    [lifetimeRef],
  )

  const reportError = useCallback(
    (caught: unknown) => {
      if (!lifetimeRef.current?.signal.aborted) setError(formatRemoteError(caught))
    },
    [lifetimeRef, setError],
  )

  const refresh = useCallback(async () => {
    const nextStatus = await call<SshStatus>('status')
    if (lifetimeRef.current?.signal.aborted) return
    setState(nextStatus)
    setLoaded(true)
    setSelectedId(current => {
      if (nextStatus.connections.some(item => item.id === current)) return current
      return nextStatus.connections[0]?.id ?? null
    })
  }, [call, lifetimeRef, setLoaded, setSelectedId, setState])

  useEffect(() => {
    const controller = new AbortController()
    lifetimeRef.current = controller
    void refresh().catch(reportError)
    return () => {
      controller.abort()
      pendingRef.current?.abort()
      void callRemote('mydshSsh/closeAll', {}).catch(() => {})
    }
  }, [lifetimeRef, pendingRef, refresh, reportError])

  return { call, refresh, reportError }
}

function useSshStateAtoms() {
  const [state, setState] = useState<SshStatus>(EMPTY_STATUS)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [hostChallenge, setHostChallenge] = useState<SshHostChallenge | null>(null)
  const { recentIds, recordRecentHost } = useRecentHostIds()
  const refs = {
    lifetimeRef: useRef<AbortController | null>(null),
    pendingRef: useRef<AbortController | null>(null),
    pendingTargetRef: useRef<{ id: string; testOnly: boolean } | null>(null),
    selectionRevisionRef: useRef(0),
  }
  const handleTerminalStatus = useCallback((updated: TerminalState) => {
    setState(current => ({
      ...current,
      terminals: current.terminals.map(item => (item.id === updated.id ? updated : item)),
    }))
  }, [])
  return {
    state,
    setState,
    selectedId,
    setSelectedId,
    activeId,
    setActiveId,
    error,
    setError,
    notice,
    setNotice,
    busy,
    setBusy,
    loaded,
    setLoaded,
    hostChallenge,
    setHostChallenge,
    recentIds,
    recordRecentHost,
    refs,
    handleTerminalStatus,
  }
}

function wireSshRuntimeHandlers(input: {
  atoms: ReturnType<typeof useSshStateAtoms>
  lifecycle: ReturnType<typeof useSshLifecycle>
  hostForm: ReturnType<typeof useSshHostForm>
  runExclusive: (work: () => Promise<void>) => Promise<void>
  modal: ReturnType<typeof Modal.useModal>[0]
  activeView: string | null | undefined
  setView: (view: string) => void
}) {
  const { atoms, lifecycle, hostForm, runExclusive, modal } = input
  const connectToHost = createConnectHostHandler({
    call: lifecycle.call,
    refresh: lifecycle.refresh,
    recordRecentHost: atoms.recordRecentHost,
    setState: atoms.setState,
    setActiveId: atoms.setActiveId,
    setSelectedId: atoms.setSelectedId,
    setNotice: atoms.setNotice,
    setHostChallenge: atoms.setHostChallenge,
    ...atoms.refs,
  })
  const closeTerminal = createCloseTerminalHandler({
    terminals: atoms.state.terminals,
    activeId: atoms.activeId,
    call: lifecycle.call,
    refresh: lifecycle.refresh,
    setState: atoms.setState,
    setActiveId: atoms.setActiveId,
    setSelectedId: atoms.setSelectedId,
    lifetimeRef: atoms.refs.lifetimeRef,
    selectionRevisionRef: atoms.refs.selectionRevisionRef,
  })
  const handleHostAction = createHostActionHandler({
    modal,
    call: lifecycle.call,
    refresh: lifecycle.refresh,
    runExclusive,
    openEditor: hostForm.openEditor,
    connectToHost,
    setSelectedId: atoms.setSelectedId,
  })
  const viewHandlers = buildWorkspaceViewHandlers({
    state: atoms.state,
    busy: atoms.busy,
    activeView: input.activeView,
    hostChallenge: atoms.hostChallenge,
    call: lifecycle.call,
    setView: input.setView,
    setSelectedId: atoms.setSelectedId,
    setActiveId: atoms.setActiveId,
    setHostChallenge: atoms.setHostChallenge,
    recordRecentHost: atoms.recordRecentHost,
    runExclusive,
    connectToHost,
    selectionRevisionRef: atoms.refs.selectionRevisionRef,
  })
  return {
    ...viewHandlers,
    handleHostAction,
    clearError: () => atoms.setError(null),
    clearNotice: () => atoms.setNotice(null),
    cancelPending: () => atoms.refs.pendingRef.current?.abort(),
    cancelChallenge: () => {
      if (!atoms.busy) atoms.setHostChallenge(null)
    },
    refreshList: () => void runExclusive(lifecycle.refresh),
    closeTerminalAction: (id: string) => void runExclusive(() => closeTerminal(id)),
    openNewTerminalForHost: (connectionId: string) =>
      void runExclusive(() => connectToHost(connectionId, false)),
  }
}

/** 驱动 SSH 工作区的数据加载、终端会话生命周期、主机操作与连接表单状态。 */
export function useSshWorkspaceController(modal: ReturnType<typeof Modal.useModal>[0]) {
  const workspace = useWorkspaceSnapshot()
  const workspaceStore = useWorkspaceStore()
  const atoms = useSshStateAtoms()
  const lifecycle = useSshLifecycle({
    lifetimeRef: atoms.refs.lifetimeRef,
    pendingRef: atoms.refs.pendingRef,
    setState: atoms.setState,
    setLoaded: atoms.setLoaded,
    setSelectedId: atoms.setSelectedId,
    setError: atoms.setError,
  })
  const runExclusive = async (work: () => Promise<void>) => {
    if (atoms.busy) return
    atoms.setBusy(true)
    atoms.setError(null)
    atoms.setNotice(null)
    try {
      await work()
    } catch (caught) {
      lifecycle.reportError(caught)
    } finally {
      if (!atoms.refs.lifetimeRef.current?.signal.aborted) atoms.setBusy(false)
    }
  }
  const hostForm = useSshHostForm({
    selectedProjectId: workspace.selectedProjectId,
    busy: atoms.busy,
    call: lifecycle.call,
    refresh: lifecycle.refresh,
    runExclusive,
    setSelectedId: atoms.setSelectedId,
    setError: atoms.setError,
    reportError: lifecycle.reportError,
  })
  const handlers = wireSshRuntimeHandlers({
    atoms,
    lifecycle,
    hostForm,
    runExclusive,
    modal,
    activeView: workspace.activeView,
    setView: workspaceStore.setView,
  })
  const derived = deriveSshWorkspaceSnapshot({
    state: atoms.state,
    selectedId: atoms.selectedId,
    activeId: atoms.activeId,
    busy: atoms.busy,
    hostChallenge: atoms.hostChallenge,
    recentIds: atoms.recentIds,
    pendingRef: atoms.refs.pendingRef,
    pendingTargetRef: atoms.refs.pendingTargetRef,
  })

  return {
    workspace,
    workspaceStore,
    state: atoms.state,
    selectedId: atoms.selectedId,
    error: atoms.error,
    notice: atoms.notice,
    busy: atoms.busy,
    loaded: atoms.loaded,
    hostChallenge: atoms.hostChallenge,
    handleTerminalStatus: atoms.handleTerminalStatus,
    reportError: lifecycle.reportError,
    ...derived,
    ...hostForm,
    ...handlers,
  }
}
