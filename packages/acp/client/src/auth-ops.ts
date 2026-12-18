/**
 * ACP 协议级登录与退出登录协调器：调用标准 ACP `authenticate`（兼容 v2 `auth/login`）
 * 与 `logout`（兼容 v2 `auth/logout`），提供单飞去重、取消时进程清理与认证后自动重探测。
 * 运行在后台 Runtime；由 `AcpService` 持有并在关闭或停用时通过 `cancelAll()` 统一收口。
 */
import type {
  AcpAuthMethod,
  AcpAuthResult,
  AcpEngineProfile,
  AcpLogoutResult,
  AcpProbeResult,
} from '../types.d.ts'
import type { AcpEngineConnection, AcpEnginePool } from './engine-pool.ts'
import { buildLaunchArgs } from './profiles.ts'
import type { JsonRpcStdioTransport } from './protocol.ts'

const AUTHENTICATE_TIMEOUT_MS = 180_000
const LOGOUT_TIMEOUT_MS = 15_000
const METHOD_NOT_FOUND_CODE = -32601

function isMethodNotFoundError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if ((error as { code?: unknown }).code === METHOD_NOT_FOUND_CODE) return true
  }
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /method\s+not\s+found/iu.test(message)
}

function formatTerminalCommandPreview(profile: AcpEngineProfile, method: AcpAuthMethod): string {
  const args = [...buildLaunchArgs(profile), ...(method.args ?? [])]
  return [profile.command, ...args].join(' ').trim()
}

/** 从服务端声明的 `authMethods` 中挑选最适合桌面端直连的默认登录方式。 */
export function pickDefaultAcpAuthMethod(
  authMethods: readonly AcpAuthMethod[],
  builtin: AcpEngineProfile['builtin'],
): AcpAuthMethod | null {
  if (authMethods.length === 0) return null
  if (builtin === 'antigravity') {
    const personal = authMethods.find(item => item.id === 'oauth-personal')
    if (personal) return personal
  }
  const agentHandled = authMethods.find(item => item.type !== 'terminal')
  return agentHandled ?? authMethods[0] ?? null
}

function resolveTargetAuthMethod(
  profile: AcpEngineProfile,
  authMethods: readonly AcpAuthMethod[],
  requestedMethodId: string | null,
): AcpAuthMethod {
  if (requestedMethodId) {
    const matched = authMethods.find(item => item.id === requestedMethodId)
    if (matched) return matched
    if (authMethods.length > 0) {
      throw new Error(`当前 ACP 引擎不支持指定的认证方式：${requestedMethodId}`)
    }
    return { id: requestedMethodId, name: requestedMethodId, description: null, type: 'agent' }
  }
  const picked = pickDefaultAcpAuthMethod(authMethods, profile.builtin)
  if (!picked) {
    throw new Error('当前 ACP 引擎未声明协议登录方式，请先在终端完成对应 CLI 登录后重试')
  }
  return picked
}

async function requestWithFallback(input: {
  readonly transport: JsonRpcStdioTransport
  readonly primaryMethod: string
  readonly fallbackMethod: string
  readonly params: Record<string, unknown>
  readonly timeoutMs: number
  readonly signal: AbortSignal
}): Promise<unknown> {
  const { transport, primaryMethod, fallbackMethod, params, timeoutMs, signal } = input
  try {
    return await transport.request(primaryMethod, params, { timeoutMs, signal })
  } catch (error) {
    if (!isMethodNotFoundError(error) || signal.aborted) throw error
    return transport.request(fallbackMethod, params, { timeoutMs, signal })
  }
}

/** 执行单次 ACP `authenticate` 认证并在成功后刷新探测快照。 */
export interface RunAcpAuthenticateInput {
  readonly profile: AcpEngineProfile
  readonly methodId: string | null
  readonly cwd: string
  readonly enginePool: AcpEnginePool
  readonly lifetimeSignal: AbortSignal
  readonly callerSignal: AbortSignal
  readonly probeAfterAuth: (signal: AbortSignal) => Promise<AcpProbeResult>
  readonly onAuthenticated?: () => void
}

/** 执行单次 ACP `logout` 退出登录、释放常驻连接并刷新探测快照。 */
export interface RunAcpLogoutInput {
  readonly profile: AcpEngineProfile
  readonly cwd: string
  readonly enginePool: AcpEnginePool
  readonly lifetimeSignal: AbortSignal
  readonly callerSignal: AbortSignal
  readonly closeProfileSessions: () => Promise<void>
  readonly probeAfterLogout: (signal: AbortSignal) => Promise<AcpProbeResult>
}

interface ActiveAuthEntry {
  readonly controller: AbortController
  readonly promise: Promise<AcpAuthResult>
}

async function executeAuthenticateOnConnection(input: {
  readonly conn: AcpEngineConnection
  readonly profile: AcpEngineProfile
  readonly requestedMethodId: string | null
  readonly signal: AbortSignal
}): Promise<AcpAuthMethod> {
  const target = resolveTargetAuthMethod(
    input.profile,
    input.conn.initInfo.authMethods,
    input.requestedMethodId,
  )
  if (target.type === 'terminal') {
    const command = formatTerminalCommandPreview(input.profile, target)
    throw new Error(`该登录方式需要在终端交互执行：\`${command}\`，完成后点击「探测」即可`)
  }
  await requestWithFallback({
    transport: input.conn.transport,
    primaryMethod: 'authenticate',
    fallbackMethod: 'auth/login',
    params: { methodId: target.id },
    timeoutMs: AUTHENTICATE_TIMEOUT_MS,
    signal: input.signal,
  })
  return target
}

/** 管理每个 ACP 引擎配置的登录单飞去重、取消清理与登出编排。 */
export class AcpAuthCoordinator {
  private readonly inflightAuth = new Map<string, ActiveAuthEntry>()
  private readonly inflightLogout = new Map<string, Promise<AcpLogoutResult>>()

  /** 触发指定引擎的协议登录；相同配置并发调用复用在途流程，调用方取消时会释放空闲 OAuth 进程。 */
  authenticate(input: RunAcpAuthenticateInput): Promise<AcpAuthResult> {
    const existing = this.inflightAuth.get(input.profile.id)
    if (existing) return existing.promise
    const controller = new AbortController()
    const onCallerAbort = (): void => {
      controller.abort(input.callerSignal.reason ?? new Error('已取消 ACP 登录'))
    }
    const onLifetimeAbort = (): void => {
      controller.abort(input.lifetimeSignal.reason ?? new Error('ACP 服务已关闭'))
    }
    input.callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    input.lifetimeSignal.addEventListener('abort', onLifetimeAbort, { once: true })
    const promise = this.runAuthenticate(input, controller.signal).finally(() => {
      input.callerSignal.removeEventListener('abort', onCallerAbort)
      input.lifetimeSignal.removeEventListener('abort', onLifetimeAbort)
      if (this.inflightAuth.get(input.profile.id)?.promise === promise) {
        this.inflightAuth.delete(input.profile.id)
      }
    })
    this.inflightAuth.set(input.profile.id, { controller, promise })
    return promise
  }

  /** 触发指定引擎的协议退出登录：先关活动会话，再调用 `logout` 并回收常驻进程与缓存。 */
  logout(input: RunAcpLogoutInput): Promise<AcpLogoutResult> {
    const existing = this.inflightLogout.get(input.profile.id)
    if (existing) return existing
    // 登出前先中止同配置正在进行的登录流，避免并发修改凭据状态。
    this.inflightAuth.get(input.profile.id)?.controller.abort(new Error('正在退出登录'))
    const signal = AbortSignal.any([input.callerSignal, input.lifetimeSignal])
    const promise = this.runLogout(input, signal).finally(() => {
      if (this.inflightLogout.get(input.profile.id) === promise) {
        this.inflightLogout.delete(input.profile.id)
      }
    })
    this.inflightLogout.set(input.profile.id, promise)
    return promise
  }

  /** 在 ACP 停用或退出时取消所有在途认证流程。 */
  cancelAll(): void {
    for (const entry of this.inflightAuth.values()) {
      entry.controller.abort(new Error('ACP 服务已关闭'))
    }
    this.inflightAuth.clear()
  }

  private async runAuthenticate(
    input: RunAcpAuthenticateInput,
    signal: AbortSignal,
  ): Promise<AcpAuthResult> {
    signal.throwIfAborted()
    let conn: AcpEngineConnection | undefined
    try {
      conn = await input.enginePool.acquire(input.profile, input.cwd, signal)
      const target = await executeAuthenticateOnConnection({
        conn,
        profile: input.profile,
        requestedMethodId: input.methodId,
        signal,
      })
      signal.throwIfAborted()
      const probe = await input.probeAfterAuth(signal)
      if (probe.available) input.onAuthenticated?.()
      return {
        profileId: input.profile.id,
        methodId: target.id,
        authenticated: probe.available,
        probe,
      }
    } catch (error) {
      // 用户主动取消登录或超时时，若连接无活动会话则立即释放，避免子进程遗留本地 OAuth 回调监听。
      if (signal.aborted && conn && !conn.hasActiveSessions()) {
        await input.enginePool.disposeProfile(input.profile.id).catch(() => undefined)
      }
      throw error
    }
  }

  private async runLogout(input: RunAcpLogoutInput, signal: AbortSignal): Promise<AcpLogoutResult> {
    signal.throwIfAborted()
    await input.closeProfileSessions()
    signal.throwIfAborted()
    const conn = await input.enginePool.acquire(input.profile, input.cwd, signal)
    if (!conn.initInfo.supportsLogout) {
      throw new Error('当前 ACP 引擎未声明退出登录能力，请使用对应 CLI 工具手动退出登录')
    }
    try {
      await requestWithFallback({
        transport: conn.transport,
        primaryMethod: 'logout',
        fallbackMethod: 'auth/logout',
        params: {},
        timeoutMs: LOGOUT_TIMEOUT_MS,
        signal,
      })
    } finally {
      // 无论登出请求是否返回异常，均销毁旧连接，避免进程内存残留失效凭据。
      await input.enginePool.disposeProfile(input.profile.id).catch(() => undefined)
    }
    signal.throwIfAborted()
    const probe = await input.probeAfterLogout(signal)
    return {
      profileId: input.profile.id,
      loggedOut: true,
      probe,
    }
  }
}
