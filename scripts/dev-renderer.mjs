/**
 * 跨平台 Umi 前端开发服务启动器：在 `src/renderer` 目录启动 `@umijs/max dev` 并固定监听
 * `127.0.0.1:4175`，避免 Windows Shell 无法解析 POSIX 环境变量前缀语法。
 * 运行在开发机 Node 进程；拥有开发服务器子进程，收到终止信号时透传关闭并同步退出状态。
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const RENDERER_DIR = resolve(REPO_ROOT, 'src', 'renderer')
const DEV_HOST = '127.0.0.1'
const DEV_PORT = '4175'
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM']

function startRendererDevServer() {
  const requireFromHere = createRequire(import.meta.url)
  const umiEntry = requireFromHere.resolve('@umijs/max/bin/max.js')
  const child = spawn(process.execPath, [umiEntry, 'dev'], {
    cwd: RENDERER_DIR,
    env: {
      ...process.env,
      PORT: DEV_PORT,
      HOST: DEV_HOST,
    },
    stdio: 'inherit',
  })

  const handlers = FORWARDED_SIGNALS.map(signal => {
    const onSignal = () => {
      if (child.exitCode === null) {
        child.kill(signal)
      }
    }
    process.on(signal, onSignal)
    return { signal, onSignal }
  })

  child.once('exit', (code, signal) => {
    for (const { signal: name, onSignal } of handlers) {
      process.off(name, onSignal)
    }
    process.exit(signal !== null ? 1 : (code ?? 0))
  })
}

startRendererDevServer()
