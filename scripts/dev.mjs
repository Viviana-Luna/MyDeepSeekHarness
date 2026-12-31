/**
 * 桌面端本地源码开发启动器（`pnpm run dev`）：
 * 清理可能从已安装 MyDSH 终端或宿主环境继承的运行期注入变量，
 * 以未打包开发态拉起本地 Electron 进程并透传退出信号。
 * 运行在开发态 Node 进程；拥有被拉起的 Electron 子进程句柄，退出时跟随清理。
 */
import electronExecutable from 'electron'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const PACKAGED_USER_DATA_NAME = 'mydsh'

function normalizeForCompare(targetPath, platform) {
  const normalized = resolve(targetPath)
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized
}

function isInheritedPackagedHome(env, homeDirectory, platform) {
  const rawHome = env.MYDSH_HOME?.trim()
  const rawUserData = env.MYDSH_USER_DATA_DIR?.trim()
  if (!rawHome || !rawUserData) return false
  if (basename(resolve(rawUserData)).toLowerCase() !== PACKAGED_USER_DATA_NAME) return false
  return (
    normalizeForCompare(rawHome, platform) ===
    normalizeForCompare(join(homeDirectory, '.mydsh'), platform)
  )
}

/**
 * 构造本地开发态启动 Electron 所需的干净环境变量表。
 * 自动剔除 `ELECTRON_RUN_AS_NODE`、`ESBUILD_BINARY_PATH` 与宿主运行时内部变量；
 * 若检测到 `MYDSH_HOME` 仅从运行中的正式版 MyDSH 终端继承而来，则一并清除以改走独立开发目录。
 */
export function buildDevElectronEnv(baseEnv = process.env, options = {}) {
  const homeDirectory = options.homeDirectory ?? homedir()
  const platform = options.platform ?? process.platform
  const env = { ...baseEnv }
  const shouldDropInheritedHome = isInheritedPackagedHome(env, homeDirectory, platform)
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ESBUILD_BINARY_PATH
  delete env.DSH_HOME
  delete env.MYDSH_NODE_EXECUTABLE
  delete env.MYDSH_USER_DATA_DIR
  delete env.MYDSH_CONNECTION_SECRETS_DIR
  if (shouldDropInheritedHome) {
    delete env.MYDSH_HOME
  }
  return env
}

/** 启动未打包开发态 Electron 桌面窗口，并转发中断信号直至子进程退出。 */
export function startDevElectron(extraArgs = process.argv.slice(2)) {
  const env = buildDevElectronEnv()
  const child = spawn(electronExecutable, ['.', ...extraArgs], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  })
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (child.exitCode === null) child.kill(sig)
    })
  }
  child.once('exit', code => {
    process.exit(code ?? 0)
  })
}

if (import.meta.main) {
  startDevElectron()
}
