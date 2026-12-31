/**
 * SSH 认证、临时安全状态与端口转发管理：运行在后台 Runtime，负责经主进程凭据信封完成认证、
 * 管理主机指纹确认挑战、维护主会话内存提权表与数据库 `forwardOut` 隧道生命周期。
 * 拥有活动数据库隧道句柄，在连接变更、中止或服务卸载时统一释放。
 */
import { randomUUID } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { Client, ClientChannel, ConnectConfig } from 'ssh2'
import { mergeSshElevations, type SshPermissionElevation } from './agent-policy.ts'
import type { ResolvedAgentSshTarget } from './permission-negotiation.ts'
import type { SshSecretPurpose, StoredSshRecord } from './profile-store.ts'
import { closeClient, connectSsh, fingerprintOf } from './transport.ts'

const MAX_ACTIVE_TUNNELS = 16
const HOST_CHALLENGE_TTL_MS = 120_000

/** 认证成功后返回给调用方的客户端与凭据脱敏函数。 */
export interface AuthenticatedSession {
  readonly client: Client
  safeMessage(message: string): string
}

/** 打开凭据信封的回调签名，由 `SshConnections` 委托主进程系统桥执行。 */
export type OpenSecretEnvelope = (
  connectionId: string,
  purpose: SshSecretPurpose,
  envelope: unknown,
  signal: AbortSignal,
) => Promise<unknown>

/** 建立数据库 SSH 转发隧道所需的参数。 */
export interface OpenTunnelParams {
  readonly connectionId: string
  readonly host: string
  readonly port: number
  readonly signal: AbortSignal
  readonly lifetimeSignal: AbortSignal
  readonly readStored: (id: string) => Promise<StoredSshRecord>
  readonly authenticate: (
    stored: StoredSshRecord,
    signal: AbortSignal,
  ) => Promise<AuthenticatedSession>
}

interface HostTrustChallenge {
  readonly fingerprint: string
  readonly revision: number
  readonly expiresAt: number
}

interface SessionElevationEntry {
  readonly sessionId: string
  readonly connectionId: string
  readonly elevation: SshPermissionElevation
}

interface ActiveTunnel {
  readonly connectionId: string
  close(): Promise<void>
}

/**
 * 构造脱敏后的新错误实例；刻意不挂接原始 `cause`，防止未脱敏的密码或私钥通过异常链泄漏。
 */
export function buildRedactedError(
  error: unknown,
  fallbackMessage: string,
  safeMessage: (message: string) => string,
): Error {
  const raw = error instanceof Error ? error.message : fallbackMessage
  return new Error(safeMessage(raw))
}

/**
 * 使用凭据信封解锁当前 SSH 记录的认证材料并建立经主机指纹核验的连接。
 * 不复制凭据到磁盘，也不继承宿主系统的 SSH Agent。
 */
export async function authenticateStoredSsh(
  stored: StoredSshRecord,
  signal: AbortSignal,
  openEnvelope: OpenSecretEnvelope,
): Promise<AuthenticatedSession> {
  const secretsToRedact: string[] = []
  const safeMessage = (message: string): string =>
    secretsToRedact.reduce(
      (text, secret) => (secret ? text.replaceAll(secret, '[已隐藏]') : text),
      message,
    )

  const readSecret = async (purpose: SshSecretPurpose): Promise<string | undefined> => {
    const envelope = stored.secrets[purpose]
    if (envelope === undefined) return undefined
    const plaintext = await openEnvelope(stored.profile.id, purpose, envelope, signal)
    if (typeof plaintext !== 'string') throw new Error('系统未返回可用凭据')
    secretsToRedact.push(plaintext)
    return plaintext
  }

  try {
    const auth: Pick<ConnectConfig, 'password' | 'privateKey' | 'passphrase'> = {}
    if (stored.profile.auth === 'password') {
      const password = await readSecret('ssh-password')
      if (password === undefined) throw new Error('请先保存密码或导入私钥')
      auth.password = password
    } else {
      const privateKey = await readSecret('ssh-private-key')
      const passphrase = await readSecret('ssh-passphrase')
      if (privateKey === undefined) throw new Error('请先保存密码或导入私钥')
      auth.privateKey = privateKey
      if (passphrase !== undefined) auth.passphrase = passphrase
    }
    const client = await connectSsh(
      stored.profile,
      auth,
      signal,
      key => fingerprintOf(key) === stored.profile.fingerprint,
    )
    return { client, safeMessage }
  } catch (error) {
    throw buildRedactedError(error, 'SSH 认证失败', safeMessage)
  }
}

/** 维护未知主机的短期 SHA-256 指纹确认挑战（有效期 120 秒），配置变动或确认后立即消费。 */
export class HostChallengeStore {
  private readonly challenges = new Map<string, HostTrustChallenge>()

  /** 记录一次针对指定连接版本的主机指纹确认挑战。 */
  issue(connectionId: string, revision: number, fingerprint: string): void {
    this.challenges.set(connectionId, {
      fingerprint,
      revision,
      expiresAt: Date.now() + HOST_CHALLENGE_TTL_MS,
    })
  }

  /** 校验并消费匹配且未过期的指纹挑战；校验失败返回 false。 */
  consumeMatching(connectionId: string, revision: number, fingerprint: string): boolean {
    const challenge = this.challenges.get(connectionId)
    const valid =
      challenge !== undefined &&
      challenge.revision === revision &&
      challenge.fingerprint === fingerprint &&
      challenge.expiresAt >= Date.now()
    if (!valid) return false
    this.challenges.delete(connectionId)
    return true
  }

  /** 清除单个连接的待确认挑战。 */
  delete(connectionId: string): void {
    this.challenges.delete(connectionId)
  }

  /** 清空全部待确认挑战。 */
  clear(): void {
    this.challenges.clear()
  }
}

/** 维护各主会话对指定版本 SSH 连接的内存临时提权，并随会话销毁或连接变更即时清理。 */
export class AgentElevationStore {
  private readonly entries = new Map<string, SessionElevationEntry>()

  /** 挂载会话与 Agent 销毁事件监听，确保会话释放后不遗留临时提权。 */
  bindCleanupEvents(ctx: Context): void {
    const events = ctx as unknown as {
      on(event: string, listener: (...args: unknown[]) => void): () => void
    }
    events.on('agent/disposed', (payload: unknown) => {
      const id = (payload as { agent?: { id?: string } })?.agent?.id
      if (typeof id === 'string') this.clearForSession(id)
    })
    events.on('session/disposed', (payload: unknown) => {
      const id = (payload as { id?: string })?.id
      if (typeof id === 'string') this.clearForSession(id)
    })
    events.on('api-session/removed', (sessionId: unknown) => {
      if (typeof sessionId === 'string') this.clearForSession(sessionId)
    })
  }

  /** 读取主会话对目标连接当前版本的临时提权副本。 */
  get(
    sessionId: string | undefined,
    target: ResolvedAgentSshTarget,
  ): SshPermissionElevation | undefined {
    if (!sessionId) return undefined
    const entry = this.entries.get(this.keyOf(sessionId, target))
    return entry ? { ...entry.elevation } : undefined
  }

  /** 合并并登记主会话对目标连接当前版本的内存临时提权。 */
  grant(
    sessionId: string,
    target: ResolvedAgentSshTarget,
    elevation: SshPermissionElevation,
  ): void {
    const key = this.keyOf(sessionId, target)
    const merged = mergeSshElevations(this.entries.get(key)?.elevation, elevation)
    if (!merged) return
    this.entries.set(key, {
      sessionId,
      connectionId: target.profile.id,
      elevation: merged,
    })
  }

  /** 清除指定会话的全部内存提权。 */
  clearForSession(sessionId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.sessionId === sessionId) this.entries.delete(key)
    }
  }

  /** 清除指定连接的全部内存提权。 */
  clearForConnection(connectionId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.connectionId === connectionId) this.entries.delete(key)
    }
  }

  /** 清空全部内存提权记录。 */
  clear(): void {
    this.entries.clear()
  }

  private keyOf(sessionId: string, target: ResolvedAgentSshTarget): string {
    return `${sessionId}:${target.connection.id}:${target.connection.revision}:${target.connection.fingerprint ?? ''}`
  }
}

/** 管理供数据库插件使用的 SSH `forwardOut` 转发通道，不监听本机 TCP 端口。 */
export class SshTunnelManager {
  private readonly tunnels = new Map<string, ActiveTunnel>()

  /**
   * 为目标主机与端口建立单条 SSH 转发流，并在异常、配置改版或显式关闭时回收底层连接。
   * @throws 超过 16 条隧道上限、连接被禁用、未信任主机指纹或认证失败时抛出。
   */
  async open(params: OpenTunnelParams): Promise<{ stream: Duplex; close(): Promise<void> }> {
    if (this.tunnels.size >= MAX_ACTIVE_TUNNELS) {
      throw new Error('SSH 数据库通道已达到上限')
    }
    const controller = new AbortController()
    const combined = AbortSignal.any([params.signal, controller.signal, params.lifetimeSignal])
    const tunnelId = randomUUID()
    let client: Client | undefined
    let closeTask: Promise<void> | undefined
    const close = (): Promise<void> => {
      closeTask ??= (async () => {
        controller.abort()
        this.tunnels.delete(tunnelId)
        if (client) await closeClient(client)
      })()
      return closeTask
    }
    this.tunnels.set(tunnelId, { connectionId: params.connectionId, close })
    try {
      const stored = await params.readStored(params.connectionId)
      if (stored.profile.disabled) throw new Error('SSH 连接已禁用')
      if (!stored.profile.fingerprint) {
        throw new Error('请先在服务器连接中核对并信任 SSH 主机指纹')
      }
      const authenticated = await params.authenticate(stored, combined)
      client = authenticated.client
      const onAbort = (): void => {
        client?.destroy()
      }
      combined.addEventListener('abort', onAbort, { once: true })
      client.once('close', () => {
        combined.removeEventListener('abort', onAbort)
        this.tunnels.delete(tunnelId)
      })
      combined.throwIfAborted()
      const latest = await params.readStored(params.connectionId)
      if (latest.profile.revision !== stored.profile.revision) {
        throw new Error('SSH 连接配置已变化')
      }
      const stream = await new Promise<ClientChannel>((resolve, reject) => {
        client!.forwardOut('127.0.0.1', 0, params.host, params.port, (error, channel) =>
          error ? reject(new Error(authenticated.safeMessage(error.message))) : resolve(channel),
        )
      })
      combined.throwIfAborted()
      client.on('error', () => stream.destroy())
      return { stream, close }
    } catch (error) {
      await close()
      if (client) await closeClient(client)
      throw error
    }
  }

  /** 关闭指定 SSH 连接名下的全部转发隧道。 */
  async closeForConnection(connectionId: string): Promise<void> {
    const related = [...this.tunnels.values()].filter(item => item.connectionId === connectionId)
    await Promise.all(related.map(item => item.close()))
  }

  /** 关闭全部已打开的转发隧道。 */
  async closeAll(): Promise<void> {
    await Promise.all([...this.tunnels.values()].map(item => item.close()))
  }
}
