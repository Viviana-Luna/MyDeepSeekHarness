/**
 * 运行核心子进程环境构建、日志缓冲与分级终止协调器。
 * 运行在 Electron 主进程；封装 `utilityProcess` 的安全消息投递、标准输出环形日志，
 * 以及 `stop -> kill -> SIGKILL` 分级退出保证，确保每个子进程只执行一次终止流程。
 */

import { app, type UtilityProcess } from 'electron'
import { join } from 'node:path'

const MAX_LOG_ENTRIES = 50
const MAX_LOG_LINE_LENGTH = 1_500
const STOP_GRACE_TIMEOUT_MS = 20_000
const KILL_ESCALATION_DELAY_MS = 1_000
const SIGKILL_CONFIRM_TIMEOUT_MS = 2_000

/** 运行核心进程标准输出或标准错误的单条诊断日志。 */
export interface RuntimeLogEntry {
  readonly stream: 'stdout' | 'stderr'
  readonly message: string
}

/** 固定容量的运行核心诊断日志环形缓冲区。 */
export class RuntimeLogRingBuffer {
  readonly entries: RuntimeLogEntry[] = []

  append(stream: 'stdout' | 'stderr', message: string): void {
    this.entries.push({ stream, message: message.slice(0, MAX_LOG_LINE_LENGTH) })
    if (this.entries.length > MAX_LOG_ENTRIES) {
      this.entries.shift()
    }
  }
}

/** 构造启动 MyDSH 运行核心子进程所需的隔离环境变量。 */
export function buildRuntimeForkEnv(mydshHome: string): NodeJS.ProcessEnv {
  let userDataDir: string | undefined
  try {
    userDataDir = app?.getPath?.('userData')
  } catch {
    // 单元测试环境可能未初始化 Electron app 对象。
  }
  return {
    ...process.env,
    MYDSH_NODE_EXECUTABLE: process.execPath,
    MYDSH_HOME: mydshHome,
    DSH_HOME: join(mydshHome, 'data'),
    DSH_TELEMETRY_DISABLED: '1',
    ...(userDataDir
      ? {
          MYDSH_USER_DATA_DIR: userDataDir,
          MYDSH_CONNECTION_SECRETS_DIR: join(userDataDir, 'connection-secrets'),
        }
      : {}),
  }
}

/** 向活跃运行核心子进程投递结构化消息，捕获已关闭通道异常并返回是否投递成功。 */
export function postToRuntimeChild(child: UtilityProcess, message: unknown): boolean {
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess.postMessage 不是浏览器 Window.postMessage。
    child.postMessage(message)
    return true
  } catch {
    return false
  }
}

/**
 * 管理运行核心子进程的退出标记与分级终止承诺，保证同一子进程仅触发一次停止升级链。
 */
export class ChildTerminationCoordinator {
  private readonly exitedChildren = new WeakSet<UtilityProcess>()
  private readonly activeTerminations = new WeakMap<UtilityProcess, Promise<void>>()

  markExited(child: UtilityProcess): void {
    this.exitedChildren.add(child)
  }

  hasExited(child: UtilityProcess): boolean {
    return this.exitedChildren.has(child)
  }

  safePost(
    activeChild: UtilityProcess | undefined,
    targetChild: UtilityProcess,
    message: unknown,
  ): boolean {
    if (targetChild !== activeChild || this.exitedChildren.has(targetChild)) return false
    return postToRuntimeChild(targetChild, message)
  }

  /**
   * 依次通过优雅 `stop` 消息、`child.kill()` 与 `SIGKILL` 终止子进程；
   * 仅当子进程确认触发 `exit` 事件时才兑现，超时仍存活则拒绝并向上报告清理未完成。
   */
  terminate(
    child: UtilityProcess,
    getActiveChild: () => UtilityProcess | undefined,
  ): Promise<void> {
    const existing = this.activeTerminations.get(child)
    if (existing !== undefined) return existing
    if (this.exitedChildren.has(child)) return Promise.resolve()

    const termination = new Promise<void>((resolve, reject) => {
      let escalationTimer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        clearTimeout(graceTimer)
        if (escalationTimer !== undefined) clearTimeout(escalationTimer)
        child.removeListener('exit', handleExit)
      }
      const handleExit = (): void => {
        cleanup()
        resolve()
      }
      const escalateToSigkill = (): void => {
        if (this.exitedChildren.has(child)) {
          cleanup()
          resolve()
          return
        }
        const pid = child.pid
        if (pid !== undefined && child === getActiveChild()) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
              cleanup()
              reject(new Error('无法终止 MyDSH 运行进程'))
              return
            }
          }
        }
        escalationTimer = setTimeout(() => {
          cleanup()
          reject(new Error('MyDSH 运行进程未在停止期限内退出'))
        }, SIGKILL_CONFIRM_TIMEOUT_MS)
      }

      const graceTimer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // 退出事件可能正在异步派发，交由后续二次检查确认。
        }
        if (this.exitedChildren.has(child)) return
        escalationTimer = setTimeout(escalateToSigkill, KILL_ESCALATION_DELAY_MS)
      }, STOP_GRACE_TIMEOUT_MS)

      child.once('exit', handleExit)
      this.safePost(getActiveChild(), child, { type: 'stop' })
    })

    this.activeTerminations.set(child, termination)
    return termination
  }
}
