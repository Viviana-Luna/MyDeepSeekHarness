/**
 * 跨平台外部 ACP 可执行文件四级动态探测与子进程树管理：
 * 不写死任何机器绝对路径，适配 macOS（含 Finder GUI 启动）与 Windows 11。
 * 运行在后台 Runtime；拥有启动的子进程句柄，必须通过返回句柄的 `close()` 完整释放进程树。
 */
import { spawn, execFile, type ChildProcessByStdio } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, extname, isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'

/** 已启动的受控外部 ACP 子进程句柄。 */
export interface ManagedAcpProcess {
  readonly executablePath: string
  readonly pid: number | undefined
  readonly stdin: Writable
  readonly stdout: Readable
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>
  stderrTail(): string
  close(graceMs?: number): Promise<void>
}

/** 启动外部 ACP 子进程的受控选项。 */
export interface SpawnAcpProcessOptions {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly builtin: 'antigravity' | null
}

const MAX_STDERR_CHARS = 8_192
const LOGIN_SHELL_TIMEOUT_MS = 2_500
const EXECUTABLE_CACHE_TTL_MS = 30_000
const SIMPLE_COMMAND_PATTERN = /^[A-Za-z0-9._-]+$/u
const WIN_CMD_UNSAFE_PATTERN = /[&|<>^%!"\r\n]/u
const INTERNAL_ENV_PREFIXES = ['MYDSH_', 'DSH_', 'ELECTRON_RUN_AS_NODE']

const loginShellCache = new Map<string, string | null>()
const executableProbeCache = new Map<
  string,
  { readonly path: string | null; readonly at: number }
>()

function isExecutableFile(candidate: string): boolean {
  try {
    const info = statSync(candidate)
    if (!info.isFile()) return false
    if (process.platform === 'win32') return true
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function windowsExtensions(): string[] {
  const raw = process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM'
  const parts = raw
    .split(';')
    .map(item => item.trim().toLowerCase())
    .filter(item => item.startsWith('.'))
  const preferred = ['.exe', '.cmd', '.bat']
  const ordered = preferred.filter(ext => parts.includes(ext))
  for (const ext of parts) {
    if (!ordered.includes(ext)) ordered.push(ext)
  }
  return ordered
}

function searchPathEnv(command: string): string | null {
  const pathKey =
    process.platform === 'win32'
      ? (Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') ?? 'Path')
      : 'PATH'
  const rawPath = process.env[pathKey] ?? ''
  const directories = rawPath.split(delimiter).filter(Boolean)
  const hasExt = process.platform === 'win32' && extname(command) !== ''
  const exts = process.platform === 'win32' && !hasExt ? windowsExtensions() : ['']
  for (const dir of directories) {
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return null
}

function antigravityCommonCandidates(): string[] {
  const home = homedir()
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
    const programFiles = process.env.ProgramFiles ?? ''
    const list = [
      join(localAppData, 'agy', 'bin', 'agy.exe'),
      join(localAppData, 'Antigravity', 'bin', 'agy.exe'),
      join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
      join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.cmd'),
      join(home, '.antigravity', 'bin', 'agy.exe'),
      join(home, '.local', 'bin', 'agy.exe'),
      join(appData, 'npm', 'agy.cmd'),
    ]
    if (programFiles) list.push(join(programFiles, 'Antigravity', 'bin', 'agy.exe'))
    return list
  }
  return [
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
    join(home, '.local', 'bin', 'agy'),
    join(home, '.antigravity', 'bin', 'agy'),
    join(home, '.gemini', 'antigravity', 'bin', 'agy'),
    '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
  ]
}

function probeViaPosixLoginShell(command: string): Promise<string | null> {
  if (process.platform === 'win32' || !SIMPLE_COMMAND_PATTERN.test(command)) {
    return Promise.resolve(null)
  }
  const cached = loginShellCache.get(command)
  if (cached !== undefined) return Promise.resolve(cached)
  const shell = process.env.SHELL || '/bin/zsh'
  return new Promise(resolve => {
    execFile(
      shell,
      ['-lc', 'command -v -- "$1"', '_', command],
      { timeout: LOGIN_SHELL_TIMEOUT_MS, maxBuffer: 64 * 1024, env: buildSanitizedChildEnv() },
      (error, stdout) => {
        if (error) {
          loginShellCache.set(command, null)
          resolve(null)
          return
        }
        const resolved = stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? ''
        const valid =
          resolved && isAbsolute(resolved) && isExecutableFile(resolved) ? resolved : null
        loginShellCache.set(command, valid)
        resolve(valid)
      },
    )
  })
}

/**
 * 清除可执行文件探测与 macOS 登录 Shell 缓存，便于用户安装 CLI 后重新检测。
 */
export function clearExecutableProbeCache(): void {
  loginShellCache.clear()
  executableProbeCache.clear()
}

/**
 * 按四级策略动态解析外部 ACP 可执行文件路径：
 * 显式路径 → 当前进程 `PATH` → 平台常见安装目录 → macOS 登录 Shell 兜底。
 */
export async function resolveAcpExecutable(
  command: string,
  builtin: 'antigravity' | null,
): Promise<string | null> {
  const trimmed = command.trim()
  if (!trimmed) return null
  const cacheKey = `${builtin ?? 'custom'}:${trimmed}`
  const cached = executableProbeCache.get(cacheKey)
  if (cached && Date.now() - cached.at < EXECUTABLE_CACHE_TTL_MS) {
    return cached.path
  }
  let resolved: string | null = null
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    resolved = isExecutableFile(trimmed) ? trimmed : null
  } else {
    resolved = searchPathEnv(trimmed)
    if (!resolved && (builtin === 'antigravity' || trimmed.toLowerCase() === 'agy')) {
      for (const candidate of antigravityCommonCandidates()) {
        if (isExecutableFile(candidate)) {
          resolved = candidate
          break
        }
      }
    }
    if (!resolved) resolved = await probeViaPosixLoginShell(trimmed)
  }
  executableProbeCache.set(cacheKey, { path: resolved, at: Date.now() })
  return resolved
}

/** 构造剥离 MyDSH/DSH 内部环境变量后的子进程环境副本，供探测与会话子进程共用。 */
export function buildSanitizedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (INTERNAL_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) continue
    env[key] = value
  }
  return env
}

function waitForExitOrTimeout(waitExit: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, timeoutMs)
    timer.unref?.()
    void waitExit.then(result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    })
  })
}

/** 终止外部 CLI 子进程及其派生进程树（POSIX 进程组 / Windows taskkill /T）。 */
export function killProcessTree(pid: number | undefined, force: boolean): Promise<void> {
  if (pid === undefined || pid <= 0) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])],
        { windowsHide: true, timeout: 5_000 },
        () => resolve(),
      )
    })
  }
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
  } catch {
    try {
      process.kill(pid, force ? 'SIGKILL' : 'SIGTERM')
    } catch {
      // 进程可能已退出，忽略 ESRCH。
    }
  }
  return Promise.resolve()
}

/**
 * 校验并构造 Windows `.cmd` / `.bat` 批处理入口的 `cmd.exe /d /s /c` 参数数组，
 * 拦截 Shell 元字符以避免经批处理包装器执行时触发命令注入或环境变量展开。
 */
export function buildWinBatchLaunchArgs(executablePath: string, args: readonly string[]): string[] {
  for (const part of [executablePath, ...args]) {
    if (part.includes('\0') || WIN_CMD_UNSAFE_PATTERN.test(part)) {
      throw new Error(
        'Windows 批处理 ACP 启动路径或参数包含不安全的命令元字符，请改用原生可执行文件或移除特殊符号',
      )
    }
  }
  const commandLine = [executablePath, ...args].map(part => `"${part}"`).join(' ')
  return ['/d', '/s', '/c', `"${commandLine}"`]
}

function launchChild(
  executablePath: string,
  args: readonly string[],
  cwd: string,
): ChildProcessByStdio<Writable, Readable, Readable> {
  const env = buildSanitizedChildEnv()
  const isWinScript = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executablePath)
  if (isWinScript) {
    const comspec = process.env.ComSpec ?? 'cmd.exe'
    return spawn(comspec, buildWinBatchLaunchArgs(executablePath, args), {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    })
  }
  return spawn(executablePath, [...args], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
}

/**
 * 解析并拉起外部 ACP 子进程，返回具备进程树回收能力的受控句柄。
 * @throws 当找不到可执行文件或进程启动失败时抛出中文错误。
 */
export async function spawnAcpProcess(options: SpawnAcpProcessOptions): Promise<ManagedAcpProcess> {
  const executablePath = await resolveAcpExecutable(options.command, options.builtin)
  if (!executablePath) {
    throw new Error(
      options.builtin === 'antigravity'
        ? '未在本机检测到 Antigravity CLI（agy），请先安装并在引擎设置中刷新检测或手动指定路径'
        : `未找到 ACP 可执行文件「${options.command}」，请检查安装路径或 PATH 配置`,
    )
  }
  const child = launchChild(executablePath, options.args, options.cwd)
  // 捕获 stdin/stderr 异步管道错误（如 EPIPE/EOF），防止外部进程异常退出时把后台 utilityProcess 拖垮。
  child.stdin.on('error', () => undefined)
  child.stderr.on('error', () => undefined)
  let stderrBuffer = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrBuffer = (stderrBuffer + chunk).slice(-MAX_STDERR_CHARS)
  })
  let exitedFlag = false
  const exited = new Promise<{
    readonly code: number | null
    readonly signal: NodeJS.Signals | null
  }>((resolve, reject) => {
    child.once('error', error => {
      exitedFlag = true
      reject(new Error(`启动 ACP 进程失败：${error.message}`))
    })
    child.once('exit', (code, signal) => {
      exitedFlag = true
      resolve({ code, signal })
    })
  })
  // 确保同步/早期错误在后续 close 路径中不会产生未处理拒绝。
  void exited.catch(() => undefined)
  let closing: Promise<void> | undefined
  const close = (graceMs = 1_500): Promise<void> => {
    if (closing) return closing
    closing = (async () => {
      if (exitedFlag) {
        // POSIX 独立进程组下即便主子进程提前退出，仍可能残留孙进程，补做一次强制组回收。
        if (process.platform !== 'win32') await killProcessTree(child.pid, true)
        return
      }
      try {
        child.stdin.end()
      } catch {
        // 输入流可能已关闭。
      }
      const waitExit = exited.then(
        () => true,
        () => true,
      )
      const finishedGracefully = await waitForExitOrTimeout(waitExit, graceMs)
      if (finishedGracefully || exitedFlag) {
        if (process.platform !== 'win32') await killProcessTree(child.pid, true)
        return
      }
      await killProcessTree(child.pid, false)
      const finishedTerm = await waitForExitOrTimeout(waitExit, 1_000)
      if (!finishedTerm && !exitedFlag) {
        await killProcessTree(child.pid, true)
        await waitForExitOrTimeout(waitExit, 500)
      }
    })()
    return closing
  }
  return {
    executablePath,
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    exited,
    stderrTail: () => stderrBuffer.trim(),
    close,
  }
}
