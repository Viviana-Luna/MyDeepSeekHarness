/**
 * SSH 连接公开契约类型声明：描述连接摘要、模型访问策略、交互终端状态与流式事件，不包含任何密码或私钥明文。
 */

/** SSH 连接向 Agent 开放的权限档位（只读 / 常规运维 / 完整访问）。 */
export type SshAgentAccessMode = 'readonly' | 'standard' | 'full'

/** SSH 连接持久化的模型访问策略；历史记录缺失时默认回退为关闭只读状态。 */
export interface SshAgentAccess {
  enabled: boolean
  mode: SshAgentAccessMode
  allowSudo: boolean
  allowedPaths: string[]
}

/** 已保存 SSH 连接的脱敏公开摘要，供桌面工作区和工具目录展示。 */
export interface SshProfile {
  id: string
  revision: number
  name: string
  host: string
  port: number
  username: string
  auth: 'password' | 'key'
  environment: string
  projectId: string | null
  disabled: boolean
  fingerprint: string | null
  credentialConfigured: boolean
  agentAccess: SshAgentAccess
}

/** 新建或更新 SSH 连接配置的保存载荷。 */
export interface SaveSshProfile {
  id: string | null
  revision: number | null
  name: string
  host: string
  port: number
  username: string
  auth: 'password' | 'key'
  environment: string
  projectId: string | null
  disabled: boolean
  password?: string
  passphrase?: string
  agentAccess?: SshAgentAccess
}

/** 活动交互式 SSH 终端的公开描述符。 */
export interface SshTerminal {
  id: string
  connectionId: string
  name: string
  status: 'connected' | 'disconnected'
  message: string | null
}

/** SSH 桌面工作区整体状态快照。 */
export interface SshStatus {
  supported: boolean
  connections: SshProfile[]
  terminals: SshTerminal[]
}

/** 发起 SSH 主机测试或交互终端连接后的结果联合体。 */
export type SshConnectResult =
  | { kind: 'confirm-host'; connectionId: string; revision: number; fingerprint: string }
  | { kind: 'tested' }
  | { kind: 'terminal'; terminal: SshTerminal }

/** 交互式 SSH 终端推送给订阅方的实时事件。 */
export type SshTerminalEvent =
  | { type: 'snapshot'; data: string; terminal: SshTerminal }
  | { type: 'data'; data: string }
  | { type: 'status'; terminal: SshTerminal }
