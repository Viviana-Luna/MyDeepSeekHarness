/**
 * 二级 CLI 会话租约管理器：为受管 Shell 调用与外部 ACP 长会话签发高熵随机凭证，
 * 将本地 IPC 请求精确绑定回发起会话的 `Agent` 实例与能力域白名单。
 * 运行在后台 Runtime；租约仅存于进程内存，随过期时间、所属 Agent 释放或插件卸载自动清理。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'

/** 内存中的单条有效 CLI / MCP 调用租约记录。 */
export interface CliExecutionLease<TAgent extends object = object> {
  readonly id: string
  readonly secret: string
  readonly agent: TAgent | undefined
  readonly allowedDomains?: ReadonlySet<string>
  readonly createdAt: number
  readonly expiresAt: number
}

/** 带显式吊销方法的受控长会话租约句柄。 */
export interface ScopedCliLeaseHandle {
  readonly token: string
  revoke(): void
}

/** 签发带能力域白名单的会话级租约参数。 */
export interface IssueScopedLeaseOptions<TAgent extends object = object> {
  readonly agent?: TAgent | undefined
  readonly allowedDomains: readonly string[]
  readonly ttlMs?: number | undefined
}

/** 普通单次 Shell 租约默认存活 30 分钟，覆盖后台长作业与交互审批等待。 */
const DEFAULT_SHELL_LEASE_TTL_MS = 30 * 60 * 1000
/** 受控长会话（如 ACP MCP Bridge）租约默认存活 12 小时，并在 Agent 释放时即时吊销。 */
const DEFAULT_SCOPED_LEASE_TTL_MS = 12 * 60 * 60 * 1000
const MAX_ACTIVE_LEASES = 512
const MIN_TOKEN_LENGTH = 20
const MAX_TOKEN_LENGTH = 128

function createRandomCredentials(): {
  readonly id: string
  readonly secret: string
  readonly token: string
} {
  const id = randomBytes(8).toString('hex')
  const secret = randomBytes(24).toString('hex')
  return { id, secret, token: `${id}.${secret}` }
}

function parseLeaseToken(
  rawToken: unknown,
): { readonly id: string; readonly secret: string } | null {
  if (typeof rawToken !== 'string') return null
  if (rawToken.length < MIN_TOKEN_LENGTH || rawToken.length > MAX_TOKEN_LENGTH) return null
  const separator = rawToken.indexOf('.')
  if (separator <= 0 || separator >= rawToken.length - 1) return null
  return {
    id: rawToken.slice(0, separator),
    secret: rawToken.slice(separator + 1),
  }
}

function constantTimeEqualsUtf8(expected: string, candidate: string): boolean {
  if (expected.length !== candidate.length) return false
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(candidate, 'utf8'))
}

/** 运行期内存租约池：提供常量时间核验、容量淘汰及按 Agent 生命周期自动吊销。 */
export class CliLeaseStore<TAgent extends object = object> {
  private readonly records = new Map<string, CliExecutionLease<TAgent>>()
  private readonly watchedAgents = new WeakSet<object>()
  private readonly defaultTtlMs: number

  constructor(ttlMs = DEFAULT_SHELL_LEASE_TTL_MS) {
    this.defaultTtlMs = ttlMs
  }

  private evictExpiredAndOverflow(now: number): void {
    for (const [id, lease] of this.records.entries()) {
      if (lease.expiresAt <= now) this.records.delete(id)
    }
    while (this.records.size >= MAX_ACTIVE_LEASES) {
      // 优先淘汰普通单次 Shell 短租约，防止高频命令把长存活的受控 ACP 会话租约挤出缓存。
      const ephemeralKey = this.findOldestEphemeralLeaseKey()
      const victimKey = ephemeralKey ?? this.records.keys().next().value
      if (victimKey === undefined) break
      this.records.delete(victimKey)
    }
  }

  private findOldestEphemeralLeaseKey(): string | undefined {
    for (const [id, lease] of this.records.entries()) {
      if (lease.allowedDomains === undefined) return id
    }
    return undefined
  }

  private attachAgentDisposalHook(agent: TAgent): void {
    const candidate = agent as { ctx?: { effect?: (fn: () => () => void) => void } }
    if (!candidate || typeof candidate !== 'object' || this.watchedAgents.has(candidate)) return
    if (typeof candidate.ctx?.effect !== 'function') return
    this.watchedAgents.add(candidate)
    candidate.ctx.effect(() => () => {
      this.revokeForAgent(agent)
    })
  }

  /**
   * 为一次 Shell 工具调用签发 `<id>.<secret>` 格式的高熵随机租约。
   * 仅作会话关联令牌使用，不包含任何凭据或私钥材料。
   */
  issue(agent: TAgent | undefined): string {
    const now = Date.now()
    this.evictExpiredAndOverflow(now)
    const { id, secret, token } = createRandomCredentials()
    this.records.set(id, {
      id,
      secret,
      agent,
      createdAt: now,
      expiresAt: now + this.defaultTtlMs,
    })
    if (agent !== undefined) this.attachAgentDisposalHook(agent)
    return token
  }

  /**
   * 为外部 ACP 会话等受控长连接签发绑定能力域白名单的租约。
   * 调用方在会话结束时须调用返回句柄的 `revoke()`，同时由 Agent 释放钩子兜底回收。
   */
  issueScoped(options: IssueScopedLeaseOptions<TAgent>): ScopedCliLeaseHandle {
    const now = Date.now()
    this.evictExpiredAndOverflow(now)
    const { id, secret, token } = createRandomCredentials()
    const ttlMs = options.ttlMs ?? DEFAULT_SCOPED_LEASE_TTL_MS
    this.records.set(id, {
      id,
      secret,
      agent: options.agent,
      allowedDomains: new Set(options.allowedDomains),
      createdAt: now,
      expiresAt: now + ttlMs,
    })
    if (options.agent !== undefined) this.attachAgentDisposalHook(options.agent)
    return {
      token,
      revoke: () => {
        this.records.delete(id)
      },
    }
  }

  /**
   * 以常量时间比对校验客户端提交的租约令牌，并返回绑定的租约记录。
   * 格式非法、不存在或已过期时返回 `null`。
   */
  verify(rawToken: unknown): CliExecutionLease<TAgent> | null {
    const parsed = parseLeaseToken(rawToken)
    if (parsed === null) return null
    const record = this.records.get(parsed.id)
    if (!record) return null
    if (record.expiresAt <= Date.now()) {
      this.records.delete(parsed.id)
      return null
    }
    return constantTimeEqualsUtf8(record.secret, parsed.secret) ? record : null
  }

  /** 立即吊销归属指定 Agent 的全部活动租约。 */
  revokeForAgent(agent: TAgent): void {
    for (const [id, lease] of this.records.entries()) {
      if (lease.agent === agent) this.records.delete(id)
    }
  }

  /** 清空全部内存租约记录。 */
  clear(): void {
    this.records.clear()
  }
}
