/**
 * ACP 引擎短生命周期探测与自有远端会话清理工具。
 * 每次探测复用常驻连接（或拉起独立临时进程）完成 `initialize` 与模型/模式目录发现。
 */
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import type {
  AcpAuthMethod,
  AcpAvailableCommand,
  AcpEngineProfile,
  AcpProbeResult,
} from '../types.d.ts'
import {
  AcpExecutableNotFoundError,
  type AcpConnectionSessionHandler,
  type AcpEngineConnection,
  type AcpEnginePool,
} from './engine-pool.ts'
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
  normalizeSessionUpdate,
  parseInitializeResult,
  parseSessionMetadata,
  type ParsedSessionMetadata,
} from './update-normalizer.ts'

const PROBE_COMMANDS_SETTLE_MS = 120

const execFileAsync = promisify(execFile)
const SAFE_DELETE_REMOTE_ID_PATTERN = /^[0-9a-zA-Z][0-9a-zA-Z_-]{0,127}$/u

/** ACP `initialize` 握手默认超时（毫秒）。 */
export const INITIALIZE_TIMEOUT_MS = 15_000

const CLIENT_INFO = { name: 'MyDSH', version: '0.1.0' }

/** 构造发送给外部 ACP 进程的 `initialize` 标准请求参数，声明支持托管终端（`terminal`）与结构化表单提问（`elicitation.form`）。 */
export function buildInitializeParams(): Record<string, unknown> {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      terminal: true,
      elicitation: {
        form: {},
      },
    },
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
    return 'Antigravity 尚未登录或登录态已过期，请点击「登录」完成授权（也可在终端运行 `agy acp --login`）'
  }
  const primary = authMethods?.[0]
  if (primary) {
    const hint = primary.description ? `${primary.name}（${primary.description}）` : primary.name
    return `${profile.name} ACP 尚未完成认证（${hint}），请点击「登录」完成授权`
  }
  return `${profile.name} ACP 尚未完成认证，请先在终端完成对应 CLI 登录后重试`
}

function waitForProbeCommands(input: {
  readonly alreadyReceived: () => boolean
  readonly onSignalWait?: (wake: () => void) => () => void
  readonly signal?: AbortSignal
}): Promise<void> {
  if (input.alreadyReceived() || input.signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', finish)
      unregister?.()
      resolve()
    }
    const timer = setTimeout(finish, PROBE_COMMANDS_SETTLE_MS)
    timer.unref?.()
    input.signal?.addEventListener('abort', finish, { once: true })
    const unregister = input.onSignalWait?.(finish)
    if (input.alreadyReceived()) finish()
  })
}

async function collectProbeSessionCommands(input: {
  readonly remoteSessionId: string | null
  readonly sharedConnection: AcpEngineConnection | undefined
  readonly handleUpdate: (params: unknown) => void
  readonly hasCommands: () => boolean
  readonly setWakeWaiter: (wake: (() => void) | null) => void
  readonly signal?: AbortSignal
}): Promise<void> {
  const { remoteSessionId, sharedConnection, handleUpdate, hasCommands, setWakeWaiter, signal } =
    input
  const probeHandler: AcpConnectionSessionHandler | null =
    sharedConnection && remoteSessionId
      ? {
          onUpdate: handleUpdate,
          onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
          onElicitationRequest: async () => ({ action: 'cancel' }),
          onConnectionLost: () => undefined,
        }
      : null
  if (sharedConnection && remoteSessionId && probeHandler) {
    sharedConnection.registerSession(remoteSessionId, probeHandler)
  }
  try {
    await waitForProbeCommands({
      alreadyReceived: hasCommands,
      onSignalWait: wake => {
        setWakeWaiter(wake)
        return () => setWakeWaiter(null)
      },
      ...(signal ? { signal } : {}),
    })
  } finally {
    if (sharedConnection && remoteSessionId && probeHandler) {
      sharedConnection.unregisterSession(remoteSessionId, probeHandler)
    }
  }
}

async function discoverSessionCatalog(input: {
  readonly transport: JsonRpcStdioTransport
  readonly initInfo: ReturnType<typeof parseInitializeResult>
  readonly profile: Pick<AcpEngineProfile, 'name' | 'builtin'>
  readonly signal?: AbortSignal
  readonly sharedConnection?: AcpEngineConnection
}): Promise<{
  readonly catalog: ParsedSessionMetadata | null
  readonly availableCommands?: AcpAvailableCommand[]
  readonly authRequired: boolean
  readonly authError: string | null
}> {
  const { transport, initInfo, profile, signal, sharedConnection } = input
  let commands: AcpAvailableCommand[] | undefined
  let wakeWaiter: (() => void) | null = null
  const handleUpdate = (params: unknown): void => {
    const normalized = normalizeSessionUpdate(params)
    if (normalized.kind === 'commands-updated') {
      commands = normalized.commands
      wakeWaiter?.()
    }
  }
  if (!sharedConnection) {
    transport.onNotification((method, params) => {
      if (method === 'session/update') handleUpdate(params)
    })
  }
  try {
    // 仅在系统临时目录发起无 MCP 注入的空探测会话，避免向用户任何项目目录写入历史。
    const raw = await transport.request(
      'session/new',
      { cwd: tmpdir(), mcpServers: [] },
      { timeoutMs: INITIALIZE_TIMEOUT_MS, ...(signal ? { signal } : {}) },
    )
    const meta = parseSessionMetadata(raw)
    await collectProbeSessionCommands({
      remoteSessionId: meta.remoteSessionId,
      sharedConnection,
      handleUpdate,
      hasCommands: () => commands !== undefined,
      setWakeWaiter: wake => {
        wakeWaiter = wake
      },
      ...(signal ? { signal } : {}),
    })
    if (initInfo.supportsClose && meta.remoteSessionId) {
      await transport
        .request('session/close', { sessionId: meta.remoteSessionId }, { timeoutMs: 2_000 })
        .catch(() => undefined)
    }
    return {
      catalog: meta,
      ...(commands !== undefined ? { availableCommands: commands } : {}),
      authRequired: false,
      authError: null,
    }
  } catch (error) {
    if (isAcpAuthenticationError(error)) {
      return {
        catalog: null,
        authRequired: true,
        authError: formatAcpAuthRequiredMessage(profile, initInfo.authMethods),
      }
    }
    return { catalog: null, authRequired: false, authError: null }
  }
}

function buildUnavailableProbe(input: {
  readonly profile: AcpEngineProfile
  readonly executablePath: string | null
  readonly error: string
  readonly checkedAt: number
  readonly missingExecutable?: boolean
}): AcpProbeResult {
  return {
    profileId: input.profile.id,
    available: false,
    executablePath: input.executablePath,
    agentName: null,
    agentVersion: null,
    protocolVersion: null,
    supportsLoad: false,
    supportsList: false,
    supportsLogout: false,
    authMethods: [],
    ...(input.missingExecutable ? { missingExecutable: true } : {}),
    error: input.error,
    checkedAt: input.checkedAt,
  }
}

function buildProbeResult(input: {
  readonly profileId: string
  readonly executablePath: string
  readonly initInfo: ReturnType<typeof parseInitializeResult>
  readonly discovery: {
    readonly catalog: ParsedSessionMetadata | null
    readonly availableCommands?: AcpAvailableCommand[]
    readonly authRequired: boolean
    readonly authError: string | null
  }
  readonly checkedAt: number
}): AcpProbeResult {
  const { profileId, executablePath, initInfo, discovery, checkedAt } = input
  const { catalog, availableCommands, authRequired, authError } = discovery
  return {
    profileId,
    available: authError === null,
    executablePath,
    agentName: initInfo.agentName,
    agentVersion: initInfo.agentVersion,
    protocolVersion: initInfo.protocolVersion,
    supportsLoad: initInfo.supportsLoad,
    supportsList: initInfo.supportsList,
    supportsLogout: initInfo.supportsLogout,
    mcpCapabilities: { ...initInfo.mcpCapabilities },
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
    ...(availableCommands !== undefined ? { availableCommands } : {}),
    ...(authRequired ? { authRequired: true } : {}),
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
    const discovery = await discoverSessionCatalog({
      transport: conn.transport,
      initInfo: conn.initInfo,
      profile: input.profile,
      sharedConnection: conn,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return buildProbeResult({
      profileId: input.profile.id,
      executablePath: conn.executablePath,
      initInfo: conn.initInfo,
      discovery,
      checkedAt: input.checkedAt,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return buildUnavailableProbe({
      profile: input.profile,
      executablePath: null,
      error: message,
      checkedAt: input.checkedAt,
      missingExecutable: error instanceof AcpExecutableNotFoundError,
    })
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
        ? '未检测到本机 agy CLI（支持自动安装官方 Antigravity CLI 或手动指定路径）'
        : `未找到可执行文件：${profile.command}`
    return buildUnavailableProbe({
      profile,
      executablePath: null,
      error: missingMessage,
      checkedAt,
      missingExecutable: true,
    })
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
    const discovery = await discoverSessionCatalog({
      transport,
      initInfo: parsed,
      profile,
      ...(signal ? { signal } : {}),
    })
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
    return buildUnavailableProbe({
      profile,
      executablePath,
      error: tail ? `${base}（${tail.slice(0, 300)}）` : base,
      checkedAt,
    })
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
