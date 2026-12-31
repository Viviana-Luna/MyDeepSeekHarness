/**
 * SSH 工作区纯动作工厂与状态派生工具：运行在 renderer，封装主机连接/测试握手、
 * 终端关闭邻接切换、主机菜单操作（测试/导入私钥/重置指纹/删除）及连接表单载荷构造。
 * 所有远程调用通过外部传入的 AbortSignal 受控取消，不自行持有连接句柄。
 */
import type { Modal } from 'antd'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import type {
  SaveSshProfile,
  SshAgentAccess,
  SshConnectResult,
  SshProfile,
  SshStatus,
  SshTerminal as TerminalState,
} from '../../../../../packages/connections/ssh/types.d.ts'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'
import { sanitizeSshAgentAccess } from './SshAgentAccessTab.tsx'
import type { SshHostAction } from './SshHostList.tsx'

const DEFAULT_TERMINAL_COLUMNS = 100
const DEFAULT_TERMINAL_ROWS = 30

/** SSH 后台远程方法调用函数签名。 */
export type SshRemoteCall = <T>(
  method: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<T>

/** 待用户核对的首次连接 SSH 主机指纹挑战状态。 */
export type SshHostChallenge = Extract<SshConnectResult, { kind: 'confirm-host' }> & {
  readonly testOnly: boolean
}

/** 按表单与 Agent 权限状态构造 `mydshSsh/save` 保存请求载荷。 */
export function buildSaveSshRequest(options: {
  values: SaveSshProfile
  previous: SshProfile | null
  agentAccess: SshAgentAccess
}): SaveSshProfile {
  const { values, previous, agentAccess } = options
  return {
    id: previous?.id ?? null,
    revision: previous?.revision ?? null,
    name: values.name,
    host: values.host.trim(),
    port: values.port,
    username: values.username.trim(),
    auth: values.auth,
    environment: values.environment ?? '',
    projectId: values.projectId ?? null,
    disabled: values.disabled ?? false,
    agentAccess: sanitizeSshAgentAccess(agentAccess),
    ...(values.password ? { password: values.password } : {}),
    ...(values.passphrase ? { passphrase: values.passphrase } : {}),
  }
}

/** 生成新建或编辑 SSH 连接弹窗的表单初始字段值。 */
export function createInitialSshFormValues(
  target: SshProfile | 'new',
  selectedProjectId: string | null,
): Partial<SaveSshProfile> {
  if (target !== 'new') return { ...target }
  return {
    name: '',
    host: '',
    port: 22,
    username: '',
    auth: 'password',
    environment: '',
    projectId: selectedProjectId,
    disabled: false,
  }
}

/** 创建连接主机或测试认证的处理器，支持主机指纹确认与视图切换防抢焦。 */
export function createConnectHostHandler(input: {
  call: SshRemoteCall
  refresh: () => Promise<void>
  recordRecentHost: (hostId: string) => void
  setState: Dispatch<SetStateAction<SshStatus>>
  setActiveId: Dispatch<SetStateAction<string | null>>
  setSelectedId: Dispatch<SetStateAction<string | null>>
  setNotice: Dispatch<SetStateAction<string | null>>
  setHostChallenge: Dispatch<SetStateAction<SshHostChallenge | null>>
  lifetimeRef: RefObject<AbortController | null>
  pendingRef: RefObject<AbortController | null>
  pendingTargetRef: RefObject<{ id: string; testOnly: boolean } | null>
  selectionRevisionRef: RefObject<number>
}) {
  return async (id: string, testOnly: boolean) => {
    const controller = new AbortController()
    const requestedSelection = input.selectionRevisionRef.current
    input.pendingRef.current = controller
    input.pendingTargetRef.current = { id, testOnly }
    try {
      const signal = AbortSignal.any([controller.signal, input.lifetimeRef.current!.signal])
      const result = await input.call<SshConnectResult>(
        'connect',
        { id, testOnly, columns: DEFAULT_TERMINAL_COLUMNS, rows: DEFAULT_TERMINAL_ROWS },
        signal,
      )
      if (signal.aborted) return
      if (result.kind === 'confirm-host') {
        input.setHostChallenge({ ...result, testOnly })
      } else if (result.kind === 'tested') {
        input.setNotice('连接测试成功，认证已通过。')
      } else {
        input.setState(current => ({
          ...current,
          terminals: [
            ...current.terminals.filter(item => item.id !== result.terminal.id),
            result.terminal,
          ],
        }))
        input.recordRecentHost(id)
        // 连接握手期间用户可能已切换视图，迟到的终端保留在顶部标签，不抢夺焦点。
        if (input.selectionRevisionRef.current === requestedSelection) {
          input.setActiveId(result.terminal.id)
          input.setSelectedId(id)
        }
      }
    } finally {
      if (input.pendingRef.current === controller) {
        input.pendingRef.current = null
        input.pendingTargetRef.current = null
      }
      // 主机指纹若已落盘，即便后续登录失败也必须刷新最新 revision。
      await input.refresh().catch(() => {})
    }
  }
}

/** 创建关闭单个 SSH 终端并按邻接策略回退焦点的处理器。 */
export function createCloseTerminalHandler(input: {
  terminals: readonly TerminalState[]
  activeId: string | null
  call: SshRemoteCall
  refresh: () => Promise<void>
  setState: Dispatch<SetStateAction<SshStatus>>
  setActiveId: Dispatch<SetStateAction<string | null>>
  setSelectedId: Dispatch<SetStateAction<string | null>>
  lifetimeRef: RefObject<AbortController | null>
  selectionRevisionRef: RefObject<number>
}) {
  return async (id: string) => {
    const requestedSelection = input.selectionRevisionRef.current
    const signal = input.lifetimeRef.current?.signal
    await input.call('close', { id }, signal)
    if (signal?.aborted) return
    const closedIndex = input.terminals.findIndex(item => item.id === id)
    const fallback = resolveAdjacentItemAfterClose(input.terminals, closedIndex)
    input.setState(current => ({
      ...current,
      terminals: current.terminals.filter(item => item.id !== id),
    }))
    if (input.activeId === id && input.selectionRevisionRef.current === requestedSelection) {
      input.setActiveId(fallback?.id ?? null)
      if (fallback) input.setSelectedId(fallback.connectionId)
    } else {
      input.setActiveId(current => (current === id ? null : current))
    }
    await input.refresh()
  }
}

/** 创建左侧主机卡片三点菜单（编辑、测试、导入私钥、重置指纹、删除）的分发处理器。 */
export function createHostActionHandler(input: {
  modal: ReturnType<typeof Modal.useModal>[0]
  call: SshRemoteCall
  refresh: () => Promise<void>
  runExclusive: (work: () => Promise<void>) => Promise<void>
  openEditor: (target: SshProfile | 'new') => void
  connectToHost: (id: string, testOnly: boolean) => Promise<void>
  setSelectedId: Dispatch<SetStateAction<string | null>>
}) {
  return (profile: SshProfile, action: SshHostAction) => {
    input.setSelectedId(profile.id)
    if (action === 'edit') {
      input.openEditor(profile)
      return
    }
    if (action === 'test') {
      void input.runExclusive(() => input.connectToHost(profile.id, true))
      return
    }
    if (action === 'import-key') {
      void input.runExclusive(async () => {
        await input.call('importKey', { id: profile.id, revision: profile.revision })
        await input.refresh()
      })
      return
    }
    if (action === 'reset-host') {
      input.modal.confirm({
        title: '清除已保存的主机指纹？',
        content: '将关闭此服务器的终端。下次连接必须重新核对主机身份。',
        okText: '清除并断开',
        cancelText: '取消',
        onOk: () =>
          input.runExclusive(async () => {
            await input.call('resetHost', { id: profile.id, revision: profile.revision })
            await input.refresh()
          }),
      })
      return
    }
    input.modal.confirm({
      title: `删除“${profile.name}”？`,
      content: '将关闭相关终端，并删除本机保存的连接及其凭据。',
      okText: '删除连接',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: () =>
        input.runExclusive(async () => {
          await input.call('remove', { id: profile.id, revision: profile.revision })
          await input.refresh()
        }),
    })
  }
}

/** 创建终端切换、点击主机打开/复用终端与确认信任指纹的视图交互处理器。 */
export function buildWorkspaceViewHandlers(input: {
  state: SshStatus
  busy: boolean
  activeView: string | null | undefined
  hostChallenge: SshHostChallenge | null
  call: SshRemoteCall
  setView: (view: string) => void
  setSelectedId: Dispatch<SetStateAction<string | null>>
  setActiveId: Dispatch<SetStateAction<string | null>>
  setHostChallenge: Dispatch<SetStateAction<SshHostChallenge | null>>
  recordRecentHost: (hostId: string) => void
  runExclusive: (work: () => Promise<void>) => Promise<void>
  connectToHost: (id: string, testOnly: boolean) => Promise<void>
  selectionRevisionRef: RefObject<number>
}) {
  const selectTerminal = (id: string | null) => {
    input.selectionRevisionRef.current += 1
    if (id === null) {
      input.setActiveId(null)
      return
    }
    const terminal = input.state.terminals.find(item => item.id === id)
    if (!terminal) return
    input.setSelectedId(terminal.connectionId)
    input.setActiveId(terminal.id)
  }

  const openHost = (profile: SshProfile) => {
    if (input.busy || profile.disabled) return
    if (input.activeView !== 'connections') input.setView('connections')
    input.selectionRevisionRef.current += 1
    input.setSelectedId(profile.id)
    const existing = input.state.terminals.find(
      item => item.connectionId === profile.id && item.status === 'connected',
    )
    if (existing) {
      input.recordRecentHost(profile.id)
      input.setActiveId(existing.id)
      return
    }
    input.setActiveId(null)
    void input.runExclusive(() => input.connectToHost(profile.id, false))
  }

  const confirmHostFingerprint = () => {
    if (!input.hostChallenge) return
    const challenge = input.hostChallenge
    void input.runExclusive(async () => {
      await input.call('trustHost', {
        id: challenge.connectionId,
        revision: challenge.revision,
        fingerprint: challenge.fingerprint,
      })
      input.setHostChallenge(null)
      await input.connectToHost(challenge.connectionId, challenge.testOnly)
    })
  }

  return { selectTerminal, openHost, confirmHostFingerprint }
}

/** 派生当前活跃终端 ID、最近主机列表与进行中连接目标摘要。 */
export function deriveSshWorkspaceSnapshot(input: {
  state: SshStatus
  selectedId: string | null
  activeId: string | null
  busy: boolean
  hostChallenge: SshHostChallenge | null
  recentIds: readonly string[]
  pendingRef: RefObject<AbortController | null>
  pendingTargetRef: RefObject<{ id: string; testOnly: boolean } | null>
}) {
  const isConnecting = input.busy && input.pendingRef.current !== null
  const connectingTargetId = input.pendingTargetRef.current?.id ?? input.selectedId
  const connectingTarget = isConnecting
    ? (input.state.connections.find(item => item.id === connectingTargetId) ?? null)
    : null
  return {
    activeTerminalId: input.state.terminals.find(item => item.id === input.activeId)?.id ?? null,
    confirmationTarget: input.state.connections.find(
      item => item.id === input.hostChallenge?.connectionId,
    ),
    recentProfiles: input.recentIds.flatMap(id =>
      input.state.connections.filter(item => item.id === id),
    ),
    isConnecting,
    connectingTarget,
    connectingTestOnly: isConnecting && (input.pendingTargetRef.current?.testOnly ?? false),
  }
}
