/**
 * ACP 引擎短生命周期探测与自有远端会话清理工具。
 * 每次探测复用常驻连接（或拉起独立临时进程）完成 `initialize` 与模型/模式目录发现。
 */
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import type { AcpAuthMethod, AcpEngineProfile, AcpProbeResult } from '../types.d.ts'
import type { AcpEnginePool } from './engine-pool.ts'
import { buildLaunchArgs } from './profiles.ts'
import {
  buildSanitizedChildEnv,
  buildWinBatchLaunchArgs,
  resolveAcpExecutable,
  spawnAcpProcess,
  type ManagedAcpProcess,
} from './process-runner.ts'
import { JsonRpcStdioTransport } from './protocol.ts'
import {
  parseInitializeResult,
  parseSessionMetadata,
  type ParsedSessionMetadata,
} from './update-normalizer.ts'

const execFileAsync = promisify(execFile)
const SAFE_DELETE_REMOTE_ID_PATTERN = /^[0-9a-zA-Z][0-9a-zA-Z_-]{0,127}$/u

/** ACP `initialize` 握手默认超时（毫秒）。 */
export const INITIALIZE_TIMEOUT_MS = 15_000

const CLIENT_INFO = { name: 'MyDSH', version: '0.1.0' }

/** 构造发送给外部 ACP 进程的 `initialize` 标准请求参数。 */
export function buildInitializeParams(): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: CLIENT_INFO,
  }
}

/** 判断 ACP 调用异常是否属于服务端尚未登录或登录态失效导致的未认证错误。 */
export function isAcpAuthenticationError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  if (code === -32000) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /authentication\s+required|unauthenticated|not\s+authenticated|尚未登录|尚未完成认证/iu.test(
    message,
  )
}

/** 根据引擎预设与服务端返回的认证方式构造可读的简体中文登录引导提示。 */
export function formatAcpAuthRequiredMessage(
  profile: Pick<AcpEngineProfile, 'name' | 'builtin'>,
  authMethods?: readonly AcpAuthMethod[],
): string {
  if (profile.builtin === 'antigravity') {
    return 'Antigravity ACP 尚未登录或登录态已过期，请先在终端运行 `agy acp --login` 完成授权后重试'
  }
  const primary = authMethods?.[0]
  if (primary) {
    const hint = primary.description ? `${primary.name}（${primary.description}）` : primary.name
    return `${profile.name} ACP 尚未完成认证（${hint}），请先在终端完成登录后重试`
  }
  return `${profile.name} ACP 尚未完成认证，请先在终端完成对应 CLI 登录后重试`
}

async function discoverSessionCatalog(
  transport: JsonRpcStdioTransport,
  initInfo: ReturnType<typeof parseInitializeResult>,
  profile: Pick<AcpEngineProfile, 'name' | 'builtin'>,
  signal?: AbortSignal,
): Promise<{ readonly catalog: ParsedSessionMetadata | null; readonly authError: string | null }> {
  try {
    // 仅在系统临时目录发起无 MCP 注入的空探测会话，避免向用户任何项目目录写入历史。
    const raw = await transport.request(
      'session/new',
      { cwd: tmpdir(), mcpServers: [] },
      { timeoutMs: INITIALIZE_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    )
    const meta = parseSessionMetadata(raw)
    if (initInfo.supportsClose && meta.remoteSessionId) {
      await transport
        .request('session/close', { sessionId: meta.remoteSessionId }, { timeoutMs: 2_000 })
        .catch(() => undefined)
    }
    return { catalog: meta, authError: null }
  } catch (error) {
    if (isAcpAuthenticationError(error)) {
      return {
        catalog: null,
        authError: formatAcpAuthRequiredMessage(profile, initInfo.authMethods),
      }
    }
    return { catalog: null, authError: null }
  }
}

function buildUnavailableProbe(
  profile: AcpEngineProfile,
  executablePath: string | null,
  error: string,
  checkedAt: number,
): AcpProbeResult {
  return {
    profileId: profile.id,
    available: false,
    executablePath,
    agentName: null,
    agentVersion: null,
    protocolVersion: null,
    supportsLoad: false,
    supportsList: false,
    authMethods: [],
    error,
    checkedAt,
  }
}

function buildProbeResult(input: {
  readonly profileId: string
  readonly executablePath: string
  readonly initInfo: ReturnType<typeof parseInitializeResult>
  readonly discovery: {
    readonly catalog: ParsedSessionMetadata | null
    readonly authError: string | null
  }
  readonly checkedAt: number
}): AcpProbeResult {
  const { profileId, executablePath, initInfo, discovery, checkedAt } = input
  const { catalog, authError } = discovery
  return {
    profileId,
    available: authError === null,
    executablePath,
    agentName: initInfo.agentName,
    agentVersion: initInfo.agentVersion,
    protocolVersion: initInfo.protocolVersion,
    supportsLoad: initInfo.supportsLoad,
    supportsList: initInfo.supportsList,
    authMethods: initInfo.authMethods,
    ...(catalog
      ? {
          availableModels: catalog.availableModels,
          defaultModelId: catalog.currentModelId,
          availableThoughtLevels: catalog.availableThoughtLevels,
          defaultThoughtLevelId: catalog.currentThoughtLevelId,
          availableModes: catalog.availableModes,
          defaultModeId: catalog.currentModeId,
        }
      : {}),
    error: authError,
    checkedAt,
  }
}

async function probeViaPool(input: {
  readonly profile: AcpEngineProfile
  readonly cwd: string
  readonly checkedAt: number
  readonly pool: AcpEnginePool
  readonly signal?: AbortSignal
}): Promise<AcpProbeResult> {
  try {
    const conn = await input.pool.acquire(input.profile, input.cwd, input.signal)
    const discovery = await discoverSessionCatalog(
      conn.transport,
      conn.initInfo,
      input.profile,
      input.signal,
    )
    return buildProbeResult({
      profileId: input.profile.id,
      executablePath: conn.executablePath,
      initInfo: conn.initInfo,
      discovery,
      checkedAt: input.checkedAt,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return buildUnavailableProbe(input.profile, null, message, input.checkedAt)
  }
}

/** 对单个 ACP 引擎执行可执行文件定位与 `initialize` 握手探测；提供连接池时复用常驻连接完成预热。 */
export async function probeAcpProfile(
  profile: AcpEngineProfile,
  cwd: string,
  signal?: AbortSignal,
  pool?: AcpEnginePool,
): Promise<AcpProbeResult> {
  const checkedAt = Date.now()
  if (pool) {
    return probeViaPool({ profile, cwd, checkedAt, pool, ...(signal ? { signal } : {}) })
  }
  const executablePath = await resolveAcpExecutable(profile.command, profile.builtin)
  if (!executablePath) {
    const missingMessage =
      profile.builtin === 'antigravity'
        ? '未检测到本机 agy CLI（请先安装 Antigravity CLI 或在引擎设置中手动指定路径）'
        : `未找到可执行文件：${profile.command}`
    return buildUnavailableProbe(profile, null, missingMessage, checkedAt)
  }
  let proc: ManagedAcpProcess | undefined
  let transport: JsonRpcStdioTransport | undefined
  try {
    proc = await spawnAcpProcess({
      command: executablePath,
      args: buildLaunchArgs(profile),
      cwd,
      builtin: profile.builtin,
    })
    transport = new JsonRpcStdioTransport(proc.stdin, proc.stdout)
    const raw = await transport.request('initialize', buildInitializeParams(), {
      timeoutMs: INITIALIZE_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    })
    const parsed = parseInitializeResult(raw)
    const discovery = await discoverSessionCatalog(transport, parsed, profile, signal)
    return buildProbeResult({
      profileId: profile.id,
      executablePath: proc.executablePath,
      initInfo: parsed,
      discovery,
      checkedAt,
    })
  } catch (error) {
    const tail = proc?.stderrTail() ?? ''
    const base = error instanceof Error ? error.message : String(error)
    return buildUnavailableProbe(
      profile,
      executablePath,
      tail ? `${base}（${tail.slice(0, 300)}）` : base,
      checkedAt,
    )
  } finally {
    transport?.close('ACP 探测已结束')
    await proc?.close(500)
  }
}

/** 尝试调用外部引擎的原生历史清理命令删除单条由 MyDSH 创建的远端会话（当前内置 Antigravity 支持按 ID 删除）。 */
export async function deleteRemoteAcpSession(
  profile: AcpEngineProfile,
  remoteSessionId: string,
): Promise<boolean> {
  if (profile.builtin !== 'antigravity') return false
  if (!SAFE_DELETE_REMOTE_ID_PATTERN.test(remoteSessionId)) return false
  const executablePath = await resolveAcpExecutable(profile.command, profile.builtin)
  if (!executablePath) return false
  const args = ['conversations', 'clean', '--yes', remoteSessionId]
  const env = buildSanitizedChildEnv()
  try {
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executablePath)) {
      const comspec = process.env.ComSpec ?? 'cmd.exe'
      await execFileAsync(comspec, buildWinBatchLaunchArgs(executablePath, args), {
        windowsHide: true,
        windowsVerbatimArguments: true,
        timeout: 10_000,
        env,
      })
    } else {
      await execFileAsync(executablePath, args, {
        windowsHide: true,
        timeout: 10_000,
        env,
      })
    }
    return true
  } catch {
    return false
  }
}
