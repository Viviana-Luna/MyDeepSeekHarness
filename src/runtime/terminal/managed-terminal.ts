/**
 * 托管终端进程适配器：运行在后台 Runtime 进程，把桌面终端服务与 DSH 统一子进程服务桥接起来。
 * 本模块不直接持有进程句柄；每个 PTY 实例与进程树的生命周期由调用方及 DSH 子进程监督器共同回收。
 */

import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { TerminalProcess, TerminalProcessFactory } from './terminal-service.ts'

const DEFAULT_TERMINAL_TYPE = 'xterm-256color'
const TERMINATE_GRACE_MS = 1_000

/**
 * 基于 DSH 子进程运行时构造终端进程工厂，使每个桌面终端的 PTY 与子进程树归属统一监督。
 * 调用方在关闭终端或销毁服务时必须调用返回句柄上的 `kill()` 释放底层进程。
 */
export function managedTerminalFactory(
  subprocess: Pick<SubprocessRuntime, 'spawnTerminal'>,
): TerminalProcessFactory {
  return async options => {
    const handle = await subprocess.spawnTerminal({
      argv: [options.executable, ...options.args],
      cwd: options.cwd,
      env: options.env,
      rows: options.rows,
      cols: options.columns,
      terminalType: DEFAULT_TERMINAL_TYPE,
      graceMs: TERMINATE_GRACE_MS,
    })
    handle.output.setEncoding('utf8')

    const adapter: TerminalProcess = {
      pid: handle.pid,
      onData(listener) {
        handle.output.on('data', listener)
        return {
          dispose() {
            handle.output.off('data', listener)
          },
        }
      },
      onExit(listener) {
        let isSubscribed = true
        void handle.done.then(
          outcome => {
            if (isSubscribed) listener({ exitCode: outcome.exitCode ?? 1 })
          },
          () => {
            if (isSubscribed) listener({ exitCode: 1 })
          },
        )
        return {
          dispose() {
            isSubscribed = false
          },
        }
      },
      write: data => handle.write(data),
      resize: (columns, rows) => handle.resize(columns, rows),
      kill: () => handle.terminate(),
    }
    return adapter
  }
}
