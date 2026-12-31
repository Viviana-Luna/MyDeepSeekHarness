/**
 * SSH 渲染测试共用夹具（供 Vitest jsdom 用例复用）：
 * 提供 SSH 主机档案构造、内存态远程协议桩、视口媒体查询/ResizeObserver 替身以及新建连接表单填写辅助。
 * 仅在单元测试内存中维护状态，不触碰真实网络或文件系统。
 */
import { fireEvent, type within } from '@testing-library/react'
import { vi } from 'vitest'
import type { SshProfile, SshStatus, SshTerminal } from '../packages/connections/ssh/types.d.ts'

/** 构造具备完整默认字段的 SSH 主机档案，用于测试列表、编辑与连接流程。 */
export function buildSshProfile(id: string, overrides: Partial<SshProfile> = {}): SshProfile {
  return {
    id,
    revision: 1,
    name: `服务器 ${id}`,
    host: `${id}.example.test`,
    port: 22,
    username: 'tester',
    auth: 'password',
    environment: '测试',
    projectId: null,
    disabled: false,
    fingerprint: 'SHA256:已确认',
    credentialConfigured: true,
    agentAccess: {
      enabled: false,
      mode: 'readonly',
      allowSudo: false,
      allowedPaths: [],
    },
    ...overrides,
  }
}

/** 创建可变的内存 SSH 后端状态与默认远程方法处理器。 */
export function createSshBackendHarness(initialConnections: SshProfile[]) {
  const state: SshStatus = {
    supported: true,
    connections: initialConnections,
    terminals: [],
  }
  let terminalCounter = 0

  async function handleRemoteCall(method: string, args: Record<string, unknown>) {
    if (method === 'mydshSsh/status') {
      return structuredClone(state)
    }
    if (method === 'mydshSsh/connect') {
      const target = state.connections.find(item => item.id === args.id)
      if (!target) throw new Error(`未找到主机：${String(args.id)}`)
      if (!target.fingerprint) {
        return {
          kind: 'confirm-host',
          connectionId: target.id,
          revision: target.revision,
          fingerprint: 'SHA256:待确认',
        }
      }
      if (args.testOnly) return { kind: 'tested' }
      terminalCounter += 1
      const terminal: SshTerminal = {
        id: `terminal-${String(terminalCounter)}`,
        connectionId: target.id,
        name: target.name,
        status: 'connected',
        message: null,
      }
      state.terminals.push(terminal)
      return { kind: 'terminal', terminal }
    }
    if (method === 'mydshSsh/trustHost') {
      state.connections = state.connections.map(item =>
        item.id === args.id
          ? { ...item, fingerprint: String(args.fingerprint), revision: item.revision + 1 }
          : item,
      )
      return state.connections.find(item => item.id === args.id)
    }
    if (method === 'mydshSsh/close') {
      state.terminals = state.terminals.filter(item => item.id !== args.id)
      return true
    }
    if (method === 'mydshSsh/remove') {
      state.connections = state.connections.filter(item => item.id !== args.id)
      state.terminals = state.terminals.filter(item => item.connectionId !== args.id)
      return true
    }
    return true
  }

  return { state, handleRemoteCall }
}

/** 在 jsdom 全局安装 `matchMedia` 与 `ResizeObserver` 替身；调用方应在 `afterEach` 中调用 `vi.unstubAllGlobals`。 */
export function installSshViewportStubs() {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
}

/** 填写新增 SSH 连接弹窗的基础必填字段（名称、地址、用户名、密码）。 */
export function fillBasicSshConnectionForm(
  dialog: ReturnType<typeof within>,
  values: {
    readonly name: string
    readonly host: string
    readonly username: string
    readonly password: string
  },
) {
  fireEvent.change(dialog.getByLabelText('连接名称'), { target: { value: values.name } })
  fireEvent.change(dialog.getByLabelText('服务器地址'), { target: { value: values.host } })
  fireEvent.change(dialog.getByLabelText('用户名'), { target: { value: values.username } })
  fireEvent.change(dialog.getByLabelText('密码'), { target: { value: values.password } })
}
