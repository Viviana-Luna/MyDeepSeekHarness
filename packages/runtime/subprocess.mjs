/**
 * MyDSH 子进程运行核心适配：在后台 Runtime 中统一为派生命令叠加私有目录保护，
 * 并仅对受控内部 Node 入口启用 `ELECTRON_RUN_AS_NODE` 模式（Windows 终端经随包 PowerShell 托管）。
 * 派生的子进程与终端句柄由基类 `LocalSubprocessRuntime` 在 Runtime 停止时统一回收。
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { privateProcessSpec } from './private-files.mjs'

function quotePowerShellLiteral(argument) {
  return `'${argument.replaceAll("'", "''")}'`
}

function buildPowerShellWrapperArgs(shellPath, argv) {
  const script = `$ErrorActionPreference='Stop'; & ${argv.map(quotePowerShellLiteral).join(' ')}; exit $LASTEXITCODE`
  return [
    shellPath,
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ]
}

function collectRuntimeProtectedDirectories() {
  const roots = []
  if (process.env.MYDSH_HOME) {
    roots.push(
      resolve(process.env.MYDSH_HOME, 'config'),
      resolve(process.env.MYDSH_HOME, 'cache', 'updates'),
    )
  }
  if (process.env.MYDSH_CONNECTION_SECRETS_DIR) {
    roots.push(resolve(process.env.MYDSH_CONNECTION_SECRETS_DIR))
  }
  return roots
}

/**
 * 识别允许切换为 `ELECTRON_RUN_AS_NODE` 的内部 Node 脚本启动规格并注入应用 Node 入口。
 * 仅当 `argv[0]` 为当前运行可执行文件且 `argv[1]` 命中白名单脚本时才改写，防止外部命令误得 Node 权限。
 * @param {{ argv: string[]; env?: Record<string, string | undefined>; [key: string]: unknown }} spec 原始启动规格。
 * @param {string | undefined} executable 应用内置 Node 兼容可执行文件路径。
 * @param {readonly string[]} entries 允许启用 Node 模式的内部脚本绝对路径列表。
 * @returns {{ argv: string[]; env?: Record<string, string | undefined>; [key: string]: unknown }} 改写后或原样返回的启动规格。
 */
export function internalNodeSpec(spec, executable, entries) {
  if (!executable || !spec.argv[0] || !spec.argv[1]) return spec
  const scriptPath = resolve(spec.argv[1])
  const isAllowedEntry = entries.some(entry => resolve(entry) === scriptPath)
  if (!isAllowedEntry) return spec

  const binaryPath = resolve(spec.argv[0])
  const isHostBinary = [process.execPath, executable].some(entry => resolve(entry) === binaryPath)
  if (!isHostBinary) return spec

  return {
    ...spec,
    argv: [executable, ...spec.argv.slice(1)],
    env: { ...spec.env, ELECTRON_RUN_AS_NODE: '1' },
  }
}

/**
 * MyDSH 定制的本地子进程运行服务：叠加私有目录保护并托管 Windows ACL runner 的终端拉起。
 */
export class MydshSubprocessRuntime extends LocalSubprocessRuntime {
  protectedDirectories = collectRuntimeProtectedDirectories()

  prepareLaunch(spec) {
    if (this.protectedDirectories.length === 0) return spec
    return privateProcessSpec(spec, this.protectedDirectories)
  }

  nodeSpec(spec) {
    const aclRunnerEntry = fileURLToPath(
      import.meta.resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner'),
    )
    return internalNodeSpec(spec, process.env.MYDSH_NODE_EXECUTABLE, [aclRunnerEntry])
  }

  spawn(spec) {
    return super.spawn(this.nodeSpec(spec))
  }

  spawnTerminal(spec) {
    const prepared = this.nodeSpec(spec)
    if (process.platform !== 'win32' || prepared === spec) {
      return super.spawnTerminal(prepared)
    }
    const pwsh = process.env.MYDSH_PWSH_EXECUTABLE
    if (!pwsh) throw new Error('内部终端缺少随包 PowerShell 控制台宿主')

    // Electron 为 GUI 子系统程序；在 Windows 上需经控制台宿主接入 ConPTY，避免内部 runner 启动前管道关闭。
    return super.spawnTerminal({
      ...prepared,
      argv: buildPowerShellWrapperArgs(pwsh, prepared.argv),
    })
  }
}
