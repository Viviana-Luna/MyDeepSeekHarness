/**
 * Windows 原生窗口圆角与缩放验收启动器：在隔离临时目录中拉起 Electron 运行
 * `scripts/verify-native-window-shape.mjs`，并在 Electron 进程退出后由父进程删除本次浏览器数据目录。
 * 运行在 Windows 验收 Node 进程；拥有隔离临时目录与 Electron 子进程。
 */
import electronExecutable from 'electron'
import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const WINDOW_VERIFY_TIMEOUT_MS = 180_000
const MAX_OUTPUT_BYTES = 1024 * 1024

function runWindowShapeElectron({ verifyHome, extraArgs }) {
  const childEnv = {
    ...process.env,
    MYDSH_VERIFY_WINDOW_HOME: verifyHome,
  }
  delete childEnv.ELECTRON_RUN_AS_NODE

  const child = execFile(
    electronExecutable,
    ['scripts/verify-native-window-shape.mjs', ...extraArgs],
    {
      cwd: REPO_ROOT,
      env: childEnv,
      windowsHide: true,
      timeout: WINDOW_VERIFY_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
    },
  )
  child.stdout?.pipe(process.stdout)
  child.stderr?.pipe(process.stderr)

  return new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit)
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolveExit()
      } else {
        rejectExit(new Error(`原生圆角验收失败：${String(code ?? signal)}`))
      }
    })
  })
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('原生圆角验收需要 Windows')
  }
  const verifyHome = await realpath(await mkdtemp(join(tmpdir(), 'mydsh-window-shape-')))
  const extraArgs = process.argv.slice(2).filter(arg => arg !== '--')
  try {
    await runWindowShapeElectron({ verifyHome, extraArgs })
  } finally {
    await rm(verifyHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}

await main()
