/**
 * 内置 Antigravity CLI（`agy`）自动安装器：运行在后台 Runtime。
 * 参考主流 ACP 宿主产品的开箱引导策略，仅从 Google 官方 HTTPS 地址下载平台安装脚本到隔离临时目录执行，
 * 完成后立即清理临时目录、刷新本机可执行探测缓存并验证 `agy` 真实落盘；支持随时中止并完整终止进程树。
 */
import { spawn } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AcpEngineProfile, AcpInstallBuiltinResult, AcpProbeResult } from '../types.d.ts'
import {
  buildSanitizedChildEnv,
  clearExecutableProbeCache,
  killProcessTree,
  resolveAcpExecutable,
} from './process-runner.ts'

/** 官方 macOS / Linux Antigravity CLI 安装脚本地址。 */
export const ANTIGRAVITY_POSIX_INSTALL_URL = 'https://antigravity.google/cli/install.sh'
/** 官方 Windows PowerShell Antigravity CLI 安装脚本地址。 */
export const ANTIGRAVITY_WINDOWS_INSTALL_URL = 'https://antigravity.google/cli/install.ps1'

const MAX_INSTALLER_SCRIPT_BYTES = 512 * 1024
const INSTALL_DOWNLOAD_TIMEOUT_MS = 30_000
const INSTALL_EXEC_TIMEOUT_MS = 180_000
const MAX_LOG_TAIL_CHARS = 1_500

/** 自动安装脚本执行依赖（支持单元测试注入以隔离网络与真实系统安装）。 */
export interface InstallAntigravityCliDeps {
  readonly platform?: NodeJS.Platform
  readonly fetchImpl?: typeof fetch
  readonly runScript?: (input: {
    readonly platform: 'darwin' | 'linux' | 'win32'
    readonly scriptContent: string
    readonly signal: AbortSignal
  }) => Promise<string>
  readonly resolveExecutable?: (
    command: string,
    builtin?: 'antigravity' | null,
  ) => Promise<string | null>
  readonly clearProbeCache?: () => void
}

/** 单次 Antigravity CLI 自动安装执行结果（不含探测结果）。 */
export interface InstallAntigravityCliOutcome {
  readonly installed: boolean
  readonly executablePath: string
}

/** 判断一条 ACP 引擎配置是否支持内置 Antigravity CLI 自动安装（用户手动改了自定义路径时不越权覆盖）。 */
export function canAutoInstallBuiltinProfile(
  profile: Pick<AcpEngineProfile, 'builtin' | 'command'>,
): boolean {
  if (profile.builtin !== 'antigravity') return false
  const cmd = profile.command.trim().toLowerCase()
  return cmd === 'agy' || cmd === 'agy.exe'
}

/** 按操作系统返回官方 Antigravity CLI 安装脚本 URL；不支持的平台返回 `null`。 */
export function resolveAntigravityInstallUrl(platform: NodeJS.Platform): string | null {
  if (platform === 'darwin' || platform === 'linux') return ANTIGRAVITY_POSIX_INSTALL_URL
  if (platform === 'win32') return ANTIGRAVITY_WINDOWS_INSTALL_URL
  return null
}

function appendBoundedTail(current: string, chunk: string): string {
  const combined = current + chunk
  return combined.length > MAX_LOG_TAIL_CHARS ? combined.slice(-MAX_LOG_TAIL_CHARS) : combined
}

function formatAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Antigravity CLI 自动安装已取消')
}

async function downloadOfficialScript(input: {
  readonly url: string
  readonly fetchImpl: typeof fetch
  readonly signal?: AbortSignal
}): Promise<string> {
  const timeout = AbortSignal.timeout(INSTALL_DOWNLOAD_TIMEOUT_MS)
  const combined = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  let response: Response
  try {
    response = await input.fetchImpl(input.url, { signal: combined, redirect: 'follow' })
  } catch (error) {
    if (input.signal?.aborted) throw formatAbortError(input.signal)
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`下载 Antigravity CLI 官方安装脚本失败：${detail}`, { cause: error })
  }
  if (!response.ok) {
    throw new Error(`下载 Antigravity CLI 官方安装脚本失败（HTTP ${String(response.status)}）`)
  }
  if (response.url && !response.url.startsWith('https://')) {
    throw new Error('拒绝非 HTTPS 的 Antigravity CLI 安装脚本重定向')
  }
  const text = await response.text()
  const bytes = Buffer.byteLength(text, 'utf8')
  if (!text.trim() || bytes > MAX_INSTALLER_SCRIPT_BYTES) {
    throw new Error('下载到的 Antigravity CLI 安装脚本内容异常或超出体积上限')
  }
  return text
}

function spawnInstallerChild(
  platform: 'darwin' | 'linux' | 'win32',
  scriptPath: string,
): ReturnType<typeof spawn> {
  const env = buildSanitizedChildEnv()
  if (platform === 'win32') {
    return spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
  }
  return spawn('/bin/bash', [scriptPath], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
}

async function runDownloadedInstallerScript(input: {
  readonly platform: 'darwin' | 'linux' | 'win32'
  readonly scriptContent: string
  readonly signal: AbortSignal
}): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-agy-install-'))
  const fileName = input.platform === 'win32' ? 'install.ps1' : 'install.sh'
  const scriptPath = join(tempDir, fileName)
  try {
    await writeFile(scriptPath, input.scriptContent, { encoding: 'utf8', mode: 0o600 })
    if (input.platform !== 'win32') await chmod(scriptPath, 0o700)
    return await executeInstallerProcess(input.platform, scriptPath, input.signal)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function executeInstallerProcess(
  platform: 'darwin' | 'linux' | 'win32',
  scriptPath: string,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) return Promise.reject(formatAbortError(signal))
  const child = spawnInstallerChild(platform, scriptPath)
  let outputTail = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', chunk => {
    outputTail = appendBoundedTail(outputTail, String(chunk))
  })
  child.stderr?.on('data', chunk => {
    outputTail = appendBoundedTail(outputTail, String(chunk))
  })
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = (): void => {
      void killProcessTree(child.pid, true)
      finish(() => reject(formatAbortError(signal)))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.once('error', error => {
      finish(() => reject(new Error(`启动 Antigravity CLI 安装进程失败：${error.message}`)))
    })
    child.once('close', (code, termSignal) => {
      if (code === 0) {
        finish(() => resolve(outputTail.trim()))
        return
      }
      const tail = outputTail.trim().slice(-300)
      const reason = String(code ?? termSignal ?? '未知')
      const message = tail
        ? `自动安装 Antigravity CLI 失败（退出码 ${reason}）：${tail}`
        : `自动安装 Antigravity CLI 失败（退出码 ${reason}）`
      finish(() => reject(new Error(message)))
    })
  })
}

/**
 * 自动下载并安装官方 Antigravity CLI（`agy`）；若本机已存在则直接返回既有路径（幂等）。
 */
export async function installAntigravityCli(
  signal?: AbortSignal,
  deps?: InstallAntigravityCliDeps,
): Promise<InstallAntigravityCliOutcome> {
  const platform = deps?.platform ?? process.platform
  const resolveExec = deps?.resolveExecutable ?? resolveAcpExecutable
  const clearCache = deps?.clearProbeCache ?? clearExecutableProbeCache
  const existing = await resolveExec('agy', 'antigravity')
  if (existing) return { installed: false, executablePath: existing }
  const url = resolveAntigravityInstallUrl(platform)
  if (!url || (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32')) {
    throw new Error(`当前操作系统（${platform}）暂不支持自动安装 Antigravity CLI，请手动安装`)
  }
  const scriptContent = await downloadOfficialScript({
    url,
    fetchImpl: deps?.fetchImpl ?? fetch,
    ...(signal ? { signal } : {}),
  })
  const execTimeout = AbortSignal.timeout(INSTALL_EXEC_TIMEOUT_MS)
  const execSignal = signal ? AbortSignal.any([signal, execTimeout]) : execTimeout
  const runScript = deps?.runScript ?? runDownloadedInstallerScript
  await runScript({ platform, scriptContent, signal: execSignal })
  clearCache()
  const resolved = await resolveExec('agy', 'antigravity')
  if (!resolved) {
    throw new Error(
      'Antigravity CLI 官方安装脚本已执行完成，但未在常见路径定位到 agy，请重开应用或在引擎配置中手动指定路径',
    )
  }
  return { installed: true, executablePath: resolved }
}

/** 编排内置 CLI 单飞安装与安装后立即探测，供 `AcpService.installBuiltinCli` 调用。 */
export async function runBuiltinProfileInstall(input: {
  readonly profile: AcpEngineProfile
  readonly signal: AbortSignal
  readonly probeAfterInstall: () => Promise<AcpProbeResult>
  readonly deps?: InstallAntigravityCliDeps
}): Promise<AcpInstallBuiltinResult> {
  if (!canAutoInstallBuiltinProfile(input.profile)) {
    throw new Error('仅内置 Antigravity 默认预设支持自动安装 CLI')
  }
  input.signal.throwIfAborted()
  const outcome = await installAntigravityCli(input.signal, input.deps)
  input.signal.throwIfAborted()
  const probe = await input.probeAfterInstall()
  return {
    profileId: input.profile.id,
    installed: outcome.installed,
    executablePath: outcome.executablePath,
    probe,
  }
}

/** 管理内置 CLI 安装任务的单飞去重与停用/退出时的全量取消清理。 */
export class AcpBuiltinInstallCoordinator {
  private readonly tasks = new Map<
    string,
    { readonly controller: AbortController; readonly promise: Promise<AcpInstallBuiltinResult> }
  >()

  /** 启动或复用指定引擎的内置 CLI 安装任务；若调用方信号提前取消仅退出本次等待。 */
  run(input: {
    readonly profile: AcpEngineProfile
    readonly lifetimeSignal: AbortSignal
    readonly callerSignal: AbortSignal
    readonly probeAfterInstall: (signal: AbortSignal) => Promise<AcpProbeResult>
    readonly deps?: InstallAntigravityCliDeps
  }): Promise<AcpInstallBuiltinResult> {
    const existing = this.tasks.get(input.profile.id)
    if (existing) return existing.promise
    const controller = new AbortController()
    const combined = AbortSignal.any([controller.signal, input.lifetimeSignal, input.callerSignal])
    const promise = runBuiltinProfileInstall({
      profile: input.profile,
      signal: combined,
      probeAfterInstall: () => input.probeAfterInstall(combined),
      ...(input.deps ? { deps: input.deps } : {}),
    }).finally(() => {
      if (this.tasks.get(input.profile.id)?.promise === promise) {
        this.tasks.delete(input.profile.id)
      }
    })
    this.tasks.set(input.profile.id, { controller, promise })
    return promise
  }

  /** 在停用 ACP 或退出应用时中止全部在途自动安装进程。 */
  cancelAll(): void {
    for (const entry of this.tasks.values()) {
      entry.controller.abort(new Error('ACP 外部代理已停用，自动安装已取消'))
    }
    this.tasks.clear()
  }
}
