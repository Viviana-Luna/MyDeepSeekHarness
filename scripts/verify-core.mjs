/**
 * 原生核心安装与运行验收入口：在系统临时目录中隔离安装 `lib/mydsh-runtime`，
 * 拉起 Electron 执行 `scripts/verify-core-runtime.mjs`，并在子进程退出后由父进程统一删除临时数据，
 * 避免 Windows 下 Electron `userData` 句柄未释放导致目录清理失败。
 * 运行在验收 Node 进程；拥有临时验收目录与 Electron 子进程。
 */
import electronExecutable from 'electron'
import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ensureRuntimeInstalled } from '../lib/main/runtime/runtime-install.js'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const CORE_VERIFY_TIMEOUT_MS = 120_000
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

function runElectronCoreVerification({ verifyHome, runtimeDirectory }) {
  const childEnv = {
    ...process.env,
    MYDSH_VERIFY_HOME: verifyHome,
    MYDSH_VERIFY_CORE_DIRECTORY: runtimeDirectory,
  }
  delete childEnv.ELECTRON_RUN_AS_NODE

  const child = execFile(electronExecutable, ['scripts/verify-core-runtime.mjs'], {
    cwd: REPO_ROOT,
    env: childEnv,
    windowsHide: true,
    timeout: CORE_VERIFY_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES,
  })
  child.stdout?.pipe(process.stdout)
  child.stderr?.pipe(process.stderr)

  return new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('exit', code => {
      if (code === 0) {
        resolveExit()
      } else {
        rejectExit(new Error(`原生核心验收失败：${String(code)}`))
      }
    })
  })
}

async function main() {
  const verifyHome = await realpath(await mkdtemp(join(tmpdir(), 'mydsh-core-check-')))
  try {
    const installed = await ensureRuntimeInstalled({
      bundleDirectory: resolve('lib/mydsh-runtime'),
      mydshHome: verifyHome,
    })
    console.log('原生验收核心已安装')
    await runElectronCoreVerification({
      verifyHome,
      runtimeDirectory: installed.runtimeDirectory,
    })
  } finally {
    await rm(verifyHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}

await main()
