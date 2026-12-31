/**
 * 运行核心监督器公开类型定义：运行在 Electron 主进程。
 * 供 `runtime-supervisor.ts` 及主进程其他控制器共享运行态与选项契约。
 */

/** 状态只描述应用自己拥有的运行进程；没有端口发现或外部 CLI 回退。 */
export interface RuntimeDiagnostics {
  phase: string
  attempt: number
  maxAttempts: number
  pid?: number
  lastError?: string
  logs: readonly { stream: 'stdout' | 'stderr'; message: string }[]
}

/** 运行核心进程生命周期状态联合类型。 */
export type RuntimeState =
  | { kind: 'connecting'; phase: string; message: string; diagnostics: RuntimeDiagnostics }
  | {
      kind: 'ready'
      ownership: 'spawned-by-desktop'
      url: string
      identity: { reportedVersion: string }
      diagnostics: RuntimeDiagnostics
      sessionCookie?: never
    }
  | {
      kind: 'unavailable'
      reason: 'start-failed' | 'stopped'
      message: string
      retryable: boolean
      diagnostics: RuntimeDiagnostics
    }

/** 创建运行核心监督器所需的主进程系统能力与目录选项。 */
export interface RuntimeSupervisorOptions {
  bundleDirectory: string
  mydshHome?: string
  onSpawned?: (child: { pid?: number }) => void
  /** 目录选择属于桌面系统能力；取消或 Runtime 退出时必须关闭其原生对话框。 */
  pickDirectory?: (signal: AbortSignal) => Promise<string | null>
  connectionSystem?: (
    method: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>
  automationSystem?: (
    method: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>
}
