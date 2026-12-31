/**
 * 外置 Chromium 系浏览器探测、进程拉起与 loopback CDP 安全守卫：
 * 运行在 Electron 主进程，提供 macOS/Windows 双端浏览器发现、防 SSRF 调试地址校验、
 * 受管隔离 Profile 进程启动以及外置浏览器网址黑名单校验。不持久持有进程句柄，由调用方负责回收。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { AutomationDetectedBrowser, AutomationSettings } from '../../shared/automation.ts'

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const LOOPBACK_HTTP_TIMEOUT_MS = 4000
const MANAGED_LAUNCH_TIMEOUT_MS = 15_000
const STDERR_RING_LIMIT = 16_384

interface BrowserCatalogEntry {
  readonly id: AutomationDetectedBrowser['id']
  readonly name: string
  readonly macAppBundle: string
  readonly macBinary: string
  readonly windowsSegments: readonly string[]
}

const BROWSER_CATALOG: readonly BrowserCatalogEntry[] = [
  {
    id: 'chrome',
    name: 'Google Chrome',
    macAppBundle: 'Google Chrome.app',
    macBinary: 'Google Chrome',
    windowsSegments: ['Google', 'Chrome', 'Application', 'chrome.exe'],
  },
  {
    id: 'edge',
    name: 'Microsoft Edge',
    macAppBundle: 'Microsoft Edge.app',
    macBinary: 'Microsoft Edge',
    windowsSegments: ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  },
  {
    id: 'brave',
    name: 'Brave Browser',
    macAppBundle: 'Brave Browser.app',
    macBinary: 'Brave Browser',
    windowsSegments: ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
  },
  {
    id: 'chromium',
    name: 'Chromium',
    macAppBundle: 'Chromium.app',
    macBinary: 'Chromium',
    windowsSegments: ['Chromium', 'Application', 'chrome.exe'],
  },
]

function candidatePathsForPlatform(
  entry: BrowserCatalogEntry,
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): string[] {
  if (platform === 'darwin') {
    const suffix = join('Applications', entry.macAppBundle, 'Contents', 'MacOS', entry.macBinary)
    return [join('/', suffix), join(home, suffix)]
  }
  if (platform === 'win32') {
    const roots = [
      env.PROGRAMFILES ?? 'C:\\Program Files',
      env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
      env.LOCALAPPDATA ?? '',
    ].filter(Boolean)
    return roots.map(root => join(root, ...entry.windowsSegments))
  }
  return []
}

/** 探测当前设备已安装的 Chromium 系外置浏览器（支持 macOS 与 Windows，支持测试注入环境）。 */
export function detectInstalledBrowsers(options?: {
  platform?: NodeJS.Platform
  exists?: (filePath: string) => boolean
  env?: NodeJS.ProcessEnv
  home?: string
}): AutomationDetectedBrowser[] {
  const platform = options?.platform ?? process.platform
  const exists = options?.exists ?? existsSync
  const env = options?.env ?? process.env
  const home = options?.home ?? homedir()
  const found: AutomationDetectedBrowser[] = []
  for (const entry of BROWSER_CATALOG) {
    const executablePath = candidatePathsForPlatform(entry, platform, home, env).find(path =>
      exists(path),
    )
    if (executablePath) {
      found.push({ id: entry.id, name: entry.name, executablePath })
    }
  }
  return found
}

/**
 * 校验 CDP 调试地址仅指向本机 loopback（127.0.0.1 / localhost / [::1]），
 * 可选钉住端口号与 `/devtools/` 路径前缀以防御 SSRF 与跨端口重绑定。
 * @throws 地址格式非法或违反本机安全约束时抛出错误。
 */
export function assertLoopbackDebugUrl(
  rawUrl: string,
  options?: { expectedPort?: number; requireDevToolsPath?: boolean },
): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch (error) {
    throw new Error(`CDP 调试地址格式无效：${rawUrl}`, { cause: error })
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'http:') {
    throw new Error(`SECURITY_BLOCK：仅允许本机明文 ws/http 调试协议，已拒绝 ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('SECURITY_BLOCK：CDP 调试地址禁止包含认证信息')
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `SECURITY_BLOCK：仅允许连接本机 loopback 调试端口，已拒绝主机 ${parsed.hostname}`,
    )
  }
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('CDP 调试地址必须包含合法端口号')
  }
  if (options?.expectedPort !== undefined && port !== options.expectedPort) {
    throw new Error(
      `SECURITY_BLOCK：CDP WebSocket 端口（${port}）与预期调试端口（${options.expectedPort}）不一致`,
    )
  }
  if (options?.requireDevToolsPath && !parsed.pathname.startsWith('/devtools/')) {
    throw new Error(`SECURITY_BLOCK：CDP 调试路径必须以 /devtools/ 开头，已拒绝 ${parsed.pathname}`)
  }
  return parsed
}

/** 从 Chromium stderr 输出中提取 `DevTools listening on ws://...` 地址并强制校验 loopback 边界。 */
export function parseDevToolsListeningUrl(output: string): string | null {
  const match = output.match(/DevTools listening on\s+(ws:\/\/[^\s]+)/iu)
  if (!match?.[1]) return null
  return assertLoopbackDebugUrl(match[1]).href
}

/** 查询本机 loopback DevTools JSON 接口，显式禁用 HTTP 重定向以防止 SSRF 跳转。 */
export async function queryLoopbackJson<T>(
  port: number,
  endpointPath: '/json/version' | '/json/list',
  signal?: AbortSignal,
): Promise<T> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('外置浏览器调试端口必须是 1024 至 65535 之间的整数')
  }
  const endpoint = assertLoopbackDebugUrl(`http://127.0.0.1:${port}${endpointPath}`)
  const timeout = AbortSignal.timeout(LOOPBACK_HTTP_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const response = await fetch(endpoint.href, {
    method: 'GET',
    redirect: 'error',
    signal: combined,
  })
  if (!response.ok) {
    throw new Error(`无法读取本机浏览器调试端口（HTTP ${response.status}）`)
  }
  return (await response.json()) as T
}

/** 判断受管外置浏览器子进程是否仍然存活。 */
export function isExternalChildAlive(child: ChildProcess | null): boolean {
  return child !== null && child.exitCode === null && child.signalCode === null
}

/** 向仍在运行的外置浏览器子进程发送温和终止信号，忽略已退出竞态异常。 */
export function terminateExternalChildBestEffort(child: ChildProcess | null): void {
  if (!isExternalChildAlive(child) || child?.killed) return
  try {
    child?.kill('SIGTERM')
  } catch {
    // 进程可能在检查与发送信号之间退出，无需向上传播。
  }
}

/**
 * 校验外置浏览器目标网址仅限合法 http(s) 网页，且不命中主进程黑名单。
 * @throws 协议非法或命中黑名单时抛出 `SECURITY_BLOCK` 错误。
 */
export function assertExternalUrlAllowed(
  rawUrl: string,
  settings: AutomationSettings,
  allowBlank = false,
): void {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.toLowerCase() === 'about:blank') {
    if (allowBlank) return
    throw new Error('导航需要提供有效的 http(s) 网址')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`SECURITY_BLOCK：外置浏览器自动化仅允许合法的 http(s) 网页，已拒绝 ${trimmed}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`SECURITY_BLOCK：外置浏览器自动化禁止操控非网页协议（${parsed.protocol}）`)
  }
  const origin = parsed.origin.toLowerCase()
  const isBlocked = settings.embeddedBrowser.blockedOrigins.some(
    rule => rule.toLowerCase() === origin,
  )
  if (isBlocked) {
    throw new Error(`SECURITY_BLOCK：目标站点 ${origin} 位于禁止自动化黑名单内，已拦截操作`)
  }
}

/**
 * 解析托管模式外置浏览器可执行路径：优先验证用户配置路径，否则自动选取本机首个已安装 Chromium 浏览器。
 * @throws 路径无效或未检测到受支持浏览器时抛出错误。
 */
export function resolveManagedBrowserExecutable(settings: AutomationSettings): {
  name: string
  executablePath: string
} {
  const configured = settings.externalBrowser.executablePath?.trim()
  if (configured) {
    if (!isAbsolute(configured) || !existsSync(configured) || !statSync(configured).isFile()) {
      throw new Error(`配置的外置浏览器可执行文件路径无效或不是文件：${configured}`)
    }
    return { name: '自定义浏览器', executablePath: configured }
  }
  const [first] = detectInstalledBrowsers()
  if (!first) {
    throw new Error(
      '未检测到本机 Chrome / Edge / Brave / Chromium，请在「设置 → 浏览器与桌面操控」中指定可执行路径',
    )
  }
  return { name: first.name, executablePath: first.executablePath }
}

function buildManagedLaunchArgs(profileDirectory: string, headless: boolean): string[] {
  return [
    `--user-data-dir=${profileDirectory}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-default-apps',
    ...(headless ? ['--headless=new', '--window-size=1280,800'] : []),
    'about:blank',
  ]
}

/**
 * 使用独立用户数据目录与随机 loopback 调试端口启动受管 Chromium 进程，
 * 等待其输出合法 DevTools 监听地址后返回；调用方负责后续终止子进程。
 */
export function launchManagedBrowserProcess(
  executablePath: string,
  profileDirectory: string,
  headless: boolean,
  signal?: AbortSignal,
): Promise<{ child: ChildProcess; wsUrl: string; port: number }> {
  signal?.throwIfAborted()
  mkdirSync(profileDirectory, { recursive: true })
  const child = spawn(executablePath, buildManagedLaunchArgs(profileDirectory, headless), {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false,
  })
  return new Promise((resolve, reject) => {
    let stderrTail = ''
    let settled = false
    const timer = setTimeout(
      () => settle(new Error('等待外置浏览器开启 CDP 调试端口超时')),
      MANAGED_LAUNCH_TIMEOUT_MS,
    )
    const settle = (err?: unknown, rawWsUrl?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      child.stderr?.removeListener('data', onStderr)
      child.removeListener('exit', onExit)
      child.removeListener('error', onError)
      if (err || !rawWsUrl) {
        terminateExternalChildBestEffort(child)
        reject(err ?? new Error('外置浏览器启动失败'))
        return
      }
      // 持续排空 stderr 流，防止浏览器日志填满 64 KiB 系统管道缓冲区导致阻塞。
      child.stderr?.resume()
      try {
        const verified = assertLoopbackDebugUrl(rawWsUrl, { requireDevToolsPath: true })
        resolve({ child, wsUrl: verified.href, port: Number(verified.port) })
      } catch (verifyError) {
        terminateExternalChildBestEffort(child)
        reject(verifyError)
      }
    }
    const onStderr = (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_RING_LIMIT)
      try {
        const listeningUrl = parseDevToolsListeningUrl(stderrTail)
        if (listeningUrl) settle(undefined, listeningUrl)
      } catch (parseError) {
        settle(parseError)
      }
    }
    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) =>
      settle(
        new Error(
          `外置浏览器启动后异常退出（退出码 ${code ?? '未知'}，信号 ${exitSignal ?? '无'}）`,
        ),
      )
    const onError = (error: Error) =>
      settle(new Error(`启动外置浏览器失败：${error.message}`, { cause: error }))
    const onAbort = () => settle(signal?.reason ?? new Error('启动外置浏览器已取消'))
    child.stderr?.on('data', onStderr)
    child.once('exit', onExit)
    child.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
