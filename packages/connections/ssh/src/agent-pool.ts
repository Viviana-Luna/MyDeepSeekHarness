/**
 * SSH Agent 独立连接池：运行在后台 Runtime，按连接标识复用已认证的 ssh2 Client 与 SFTP 通道。
 * 与人工交互终端隔离；拥有空闲回收定时器与底层网络连接，配置变更、空闲到期或应用退出时统一释放。
 */
import type { Client, SFTPWrapper } from 'ssh2'
import { closeClient } from './transport.ts'

const DEFAULT_IDLE_TIMEOUT_MS = 120_000
const MAX_POOLED_HOSTS = 8

/** 池化连接版本身份，用于检测配置版本号或已确认主机指纹是否发生变化。 */
export interface PooledSshIdentity {
  readonly id: string
  readonly revision: number
  readonly fingerprint: string
}

/** 新建并完成认证的 SSH 客户端及其敏感信息脱敏函数。 */
export interface AuthenticatedSshClient {
  readonly client: Client
  safeMessage(message: string): string
}

/** 向连接池借用会话时的入参定义。 */
export interface PoolSessionRequest {
  readonly identity: PooledSshIdentity
  readonly signal: AbortSignal
  readonly connect: (signal: AbortSignal) => Promise<AuthenticatedSshClient>
  readonly needsSftp?: boolean
}

/** 借用池化会话后提供给业务回调的上下文句柄。 */
export interface PoolSessionHandle {
  readonly client: Client
  readonly sftp?: SFTPWrapper
  readonly safeMessage: (message: string) => string
}

interface PoolSlot {
  readonly identity: PooledSshIdentity
  readonly client: Client
  readonly safeMessage: (message: string) => string
  sftpPromise?: Promise<SFTPWrapper>
  inFlight: number
  idleTimer?: ReturnType<typeof setTimeout>
  closed: boolean
}

function isMatchingIdentity(left: PooledSshIdentity, right: PooledSshIdentity): boolean {
  return left.revision === right.revision && left.fingerprint === right.fingerprint
}

/**
 * 仅供 Agent 工具复用的 SSH 连接池，负责容量控制、按需开启 SFTP、空闲超时回收与配置变更淘汰。
 */
export class SshAgentPool {
  private readonly slots = new Map<string, PoolSlot>()
  private readonly idleTimeoutMs: number

  /** 创建连接池实例，默认在无在途操作 120 秒后自动关闭空闲连接。 */
  constructor(idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS) {
    this.idleTimeoutMs = idleTimeoutMs
  }

  /**
   * 借用指定主机的复用连接执行任务；版本变化时自动淘汰旧连接，按需懒开启并缓存 SFTP 通道。
   * @throws 连接池已满、建立连接失败或 `signal` 中止时抛出。
   */
  async withSession<T>(
    input: PoolSessionRequest,
    work: (session: PoolSessionHandle) => Promise<T>,
  ): Promise<T> {
    input.signal.throwIfAborted()
    const slot = await this.checkoutSlot(input.identity, input.signal, input.connect)
    slot.inFlight += 1
    this.clearIdleTimer(slot)
    try {
      const sftp = input.needsSftp ? await this.acquireSftp(slot, input.signal) : undefined
      return await work({
        client: slot.client,
        ...(sftp ? { sftp } : {}),
        safeMessage: slot.safeMessage,
      })
    } finally {
      slot.inFlight = Math.max(0, slot.inFlight - 1)
      if (!slot.closed && slot.inFlight === 0 && this.slots.get(slot.identity.id) === slot) {
        this.armIdleTimer(slot)
      }
    }
  }

  /** 立即关闭并移除指定连接的池化客户端。 */
  async closeConnection(connectionId: string): Promise<void> {
    const slot = this.slots.get(connectionId)
    if (!slot) return
    await this.disposeSlot(slot)
  }

  /** 并发关闭池中所有 SSH 客户端并清理全部空闲定时器。 */
  async closeAll(): Promise<void> {
    const active = [...this.slots.values()]
    await Promise.all(active.map(slot => this.disposeSlot(slot)))
  }

  private async checkoutSlot(
    identity: PooledSshIdentity,
    signal: AbortSignal,
    connect: (signal: AbortSignal) => Promise<AuthenticatedSshClient>,
  ): Promise<PoolSlot> {
    const existing = this.slots.get(identity.id)
    if (existing && !existing.closed) {
      if (isMatchingIdentity(existing.identity, identity)) return existing
      await this.disposeSlot(existing)
    }
    await this.ensureCapacity()
    const authenticated = await connect(signal)
    if (signal.aborted) {
      await closeClient(authenticated.client).catch(() => {})
      signal.throwIfAborted()
    }
    return this.registerSlot(identity, authenticated)
  }

  private async ensureCapacity(): Promise<void> {
    if (this.slots.size < MAX_POOLED_HOSTS) return
    const idleSlot = [...this.slots.values()].find(slot => slot.inFlight === 0)
    if (idleSlot) await this.disposeSlot(idleSlot)
    if (this.slots.size >= MAX_POOLED_HOSTS) {
      throw new Error('Agent SSH 连接池已达 8 台主机上限，请稍后重试')
    }
  }

  private registerSlot(
    identity: PooledSshIdentity,
    authenticated: AuthenticatedSshClient,
  ): PoolSlot {
    const slot: PoolSlot = {
      identity,
      client: authenticated.client,
      safeMessage: authenticated.safeMessage,
      inFlight: 0,
      closed: false,
    }
    const onDisconnected = (): void => {
      slot.closed = true
      delete slot.sftpPromise
      this.clearIdleTimer(slot)
      if (this.slots.get(identity.id) === slot) this.slots.delete(identity.id)
    }
    slot.client.once('close', onDisconnected)
    slot.client.once('end', onDisconnected)
    slot.client.on('error', onDisconnected)
    this.slots.set(identity.id, slot)
    return slot
  }

  private acquireSftp(slot: PoolSlot, signal: AbortSignal): Promise<SFTPWrapper> {
    signal.throwIfAborted()
    if (slot.closed) return Promise.reject(new Error('SSH 连接已断开，请重试'))
    if (slot.sftpPromise) return slot.sftpPromise
    const pending = new Promise<SFTPWrapper>((resolve, reject) => {
      slot.client.sftp((error, sftp) => {
        if (error) {
          if (slot.sftpPromise === pending) delete slot.sftpPromise
          reject(new Error(slot.safeMessage(error.message)))
          return
        }
        const resetSftp = (): void => {
          if (slot.sftpPromise === pending) delete slot.sftpPromise
        }
        sftp.once('close', resetSftp)
        sftp.once('end', resetSftp)
        sftp.on('error', resetSftp)
        resolve(sftp)
      })
    })
    slot.sftpPromise = pending
    return pending
  }

  private clearIdleTimer(slot: PoolSlot): void {
    if (!slot.idleTimer) return
    clearTimeout(slot.idleTimer)
    delete slot.idleTimer
  }

  private armIdleTimer(slot: PoolSlot): void {
    this.clearIdleTimer(slot)
    slot.idleTimer = setTimeout(() => {
      if (slot.inFlight === 0) void this.disposeSlot(slot)
    }, this.idleTimeoutMs)
    slot.idleTimer.unref?.()
  }

  private async disposeSlot(slot: PoolSlot): Promise<void> {
    slot.closed = true
    delete slot.sftpPromise
    this.clearIdleTimer(slot)
    if (this.slots.get(slot.identity.id) === slot) this.slots.delete(slot.identity.id)
    await closeClient(slot.client).catch(() => {})
  }
}
