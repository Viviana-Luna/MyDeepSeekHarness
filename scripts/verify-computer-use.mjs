/**
 * Computer Use 真实 Electron 验收入口：校验支持平台后在隔离临时目录内启动主进程验收脚本，
 * 并在退出或超时时自动终止子进程与回收临时目录。
 */
import electron from 'electron'
import { spawn } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const VERIFY_TIMEOUT_MS = 45_000

function runElectronComputerUseVerifier(home) {
  const env = { ...process.env, MYDSH_VERIFY_CU_HOME: home }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electron, ['scripts/verify-computer-use-electron.mjs'], {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  })
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // 子进程可能已完成退出。
      }
      rejectExit(new Error('Computer Use 真实 Electron 验收超时（45s）'))
    }, VERIFY_TIMEOUT_MS)

    child.once('error', error => {
      clearTimeout(timer)
      rejectExit(error)
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) {
        resolveExit()
        return
      }
      rejectExit(
        new Error(
          `Computer Use 真实 Electron 验收失败：退出码 ${code ?? 'null'}，信号 ${signal ?? 'none'}`,
        ),
      )
    })
  })
}

async function main() {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    throw new Error('Computer Use 真实验收仅支持 macOS 与 Windows')
  }
  const home = await realpath(await mkdtemp(join(tmpdir(), 'mydsh-computer-use-verify-')))
  try {
    await runElectronComputerUseVerifier(home)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}

await main()
