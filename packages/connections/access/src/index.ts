/**
 * 后台会话连接访问授权服务：运行在后台 Runtime，维护内存态会话写入同意、一次性租约与同连接串行队列。
 * 拥有每个授权项对应的撤销 AbortController；会话结束、归档、连接改版或服务卸载时统一撤销并清理。
 */
import { randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import type { ConnectionConsentView, ConnectionIdentity } from '../types.d.ts'

const MAX_SESSION_CONSENTS = 1_024

interface SessionConsentEntry {
  readonly kind: 'session'
  readonly view: ConnectionConsentView
  readonly agent: Agent
  readonly controller: AbortController
}

interface TransientLeaseEntry {
  readonly kind: 'transient'
  readonly sessionId: string
  readonly connection: ConnectionIdentity
  readonly dependencies: readonly ConnectionIdentity[]
  readonly agent: Agent
  readonly controller: AbortController
}

type LeaseBacking = SessionConsentEntry | TransientLeaseEntry

type RevokePredicate = (
  sessionId: string,
  connection: ConnectionIdentity,
  dependencies: readonly ConnectionIdentity[],
) => boolean

/** 授予连接写入同意时的输入描述。 */
export interface SessionConsentRequest {
  readonly name: string
  readonly connection: ConnectionIdentity
  readonly dependencies: readonly ConnectionIdentity[]
}

/** 申请进程内连接执行租约时的输入描述。 */
export interface ConnectionLeaseRequest extends SessionConsentRequest {
  readonly requireSessionConsent: boolean
}

/** 由授权服务签发并冻结的进程内执行租约；调用方不可伪造或复用历史标识。 */
export interface ConnectionLease {
  readonly view: ConnectionConsentView
  readonly agent: Agent
  readonly signal: AbortSignal
  readonly persistent: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshConnectionAccess: ConnectionAccess
  }
  interface Events {
    'api-session/removed'(sessionId: SessionId): void
  }
}

function createFrozenConsentView(
  sessionId: string,
  request: SessionConsentRequest,
): ConnectionConsentView {
  const frozenConnection: ConnectionIdentity = Object.freeze({ ...request.connection })
  const frozenDependencies = Object.freeze(
    request.dependencies.map(item => Object.freeze({ ...item })),
  ) as ConnectionIdentity[]
  return Object.freeze({
    id: randomUUID(),
    sessionId,
    name: request.name,
    connection: frozenConnection,
    dependencies: frozenDependencies,
  })
}

function isSameIdentity(left: ConnectionIdentity, right: ConnectionIdentity): boolean {
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    left.revision === right.revision &&
    left.fingerprint === right.fingerprint
  )
}

function isSameDependencyList(
  left: readonly ConnectionIdentity[],
  right: readonly ConnectionIdentity[],
): boolean {
  if (left.length !== right.length) return false
  return left.every((item, index) => isSameIdentity(item, right[index]!))
}

function referencesConnection(
  primary: ConnectionIdentity,
  dependencies: readonly ConnectionIdentity[],
  target: Pick<ConnectionIdentity, 'kind' | 'id'>,
): boolean {
  if (primary.kind === target.kind && primary.id === target.id) return true
  return dependencies.some(item => item.kind === target.kind && item.id === target.id)
}

function waitForTurnWithAbort(turn: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return turn
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const done = (error?: unknown): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (error === undefined) resolve()
      else reject(error)
    }
    const onAbort = (): void => {
      done(signal.reason ?? new Error('连接操作已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    turn.then(
      () => done(),
      error => done(error),
    )
  })
}

/**
 * 会话级连接授权与在途租约的内存管理者；不持久化授权，也不直接打开网络连接。
 * 服务卸载时通过 `lifetime` 中止信号与 `revokeAll()` 释放全部在途操作。
 */
export class ConnectionAccess extends Service {
  static inject = ['agents', 'sessions', 'workspaceRegistry']
  private readonly sessionConsents = new Map<string, SessionConsentEntry>()
  private readonly transientEntries = new Set<TransientLeaseEntry>()
  private readonly leaseBackings = new WeakMap<ConnectionLease, LeaseBacking>()
  private readonly serialTails = new Map<string, Promise<void>>()
  private readonly lifetime = new AbortController()
  private readonly workspaceRegistry: WorkspaceRegistry

  /** 绑定会话与 Agent 销毁事件，确保生命周期结束时立即回收内存授权。 */
  constructor(ctx: Context) {
    super(ctx, 'mydshConnectionAccess')
    this.workspaceRegistry = ctx.workspaceRegistry
    ctx.on('agent/disposed', ({ agent }) => this.revokeSession(agent.id))
    ctx.on('session/disposed', session => this.revokeSession(session.id))
    ctx.on('api-session/removed', sessionId => this.revokeSession(sessionId))
    ctx.effect(() => () => {
      this.lifetime.abort(new Error('连接授权服务已关闭'))
      this.revokeAll()
    })
  }

  /**
   * 按 `(sessionId, connectionId)` 串行排队执行异步工作，避免并发调用重复弹出授权卡片。
   * 等待中任务被 `signal` 取消时会立刻退出，但队列尾部仍等待前驱完成，防止后续任务插队。
   */
  async serializeForConnection<T>(
    sessionId: string,
    connectionId: string,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted()
    const key = `${sessionId}:${connectionId}`
    const predecessor = this.serialTails.get(key) ?? Promise.resolve()
    let releaseSlot!: () => void
    const slotDone = new Promise<void>(resolve => {
      releaseSlot = resolve
    })
    // 队列尾必须先等前驱结束再等本槽释放，避免本槽在等待阶段被取消时让后续请求越过仍在运行的前驱。
    const nextTail = predecessor.then(
      () => slotDone,
      () => slotDone,
    )
    this.serialTails.set(key, nextTail)
    void nextTail.then(() => {
      if (this.serialTails.get(key) === nextTail) this.serialTails.delete(key)
    })
    try {
      await waitForTurnWithAbort(predecessor, signal)
      signal?.throwIfAborted()
      return await work()
    } finally {
      releaseSlot()
    }
  }

  /**
   * 断言调用方为当前活跃的主会话 Agent，拦截子 Agent、已归档或已替换实例。
   * @throws 服务已关闭、会话已归档或非主会话 Agent 调用时抛出。
   */
  assertMainAgent(agent: Agent | undefined): Agent {
    return this.verifyLiveMainAgent(agent?.id ?? '', agent)
  }

  /** 判断当前主会话是否已持有与指定连接版本及依赖完全一致的会话级写入同意。 */
  hasSessionConsent(
    agent: Agent | undefined,
    connection: ConnectionIdentity,
    dependencies: readonly ConnectionIdentity[] = [],
  ): boolean {
    if (agent === undefined) return false
    const liveAgent = this.verifyLiveMainAgent(agent.id, agent)
    return this.findActiveConsent(liveAgent, connection, dependencies) !== undefined
  }

  /**
   * 为当前主会话登记指定连接的会话级写入同意，并替换同连接旧同意记录。
   * @throws 授权记录达到 1024 条上限或主会话校验失败时抛出。
   */
  grantSessionConsent(
    agent: Agent | undefined,
    input: SessionConsentRequest,
  ): ConnectionConsentView {
    const liveAgent = this.verifyLiveMainAgent(agent?.id ?? '', agent)
    this.revokeConnection(liveAgent.id, input.connection.id)
    if (this.sessionConsents.size >= MAX_SESSION_CONSENTS) {
      throw new Error('会话连接同意记录已达到上限，请重新开启会话后再试')
    }
    const view = createFrozenConsentView(liveAgent.id, input)
    const entry: SessionConsentEntry = {
      kind: 'session',
      view,
      agent: liveAgent,
      controller: new AbortController(),
    }
    this.sessionConsents.set(view.id, entry)
    return structuredClone(view)
  }

  /** 返回指定会话当前全部有效的写入同意摘要副本。 */
  listSessionConsents(sessionId: string): ConnectionConsentView[] {
    this.lifetime.signal.throwIfAborted()
    const items: ConnectionConsentView[] = []
    for (const entry of this.sessionConsents.values()) {
      if (entry.view.sessionId === sessionId) {
        items.push(structuredClone(entry.view))
      }
    }
    return items
  }

  /**
   * 签发受撤销信号保护的执行租约；一次性租约用完后必须由调用方调用 `releaseLease` 释放。
   * @throws 要求会话同意但未授权，或主会话状态无效时抛出。
   */
  acquireLease(agent: Agent | undefined, input: ConnectionLeaseRequest): ConnectionLease {
    const liveAgent = this.verifyLiveMainAgent(agent?.id ?? '', agent)
    if (input.requireSessionConsent) {
      const consent = this.findActiveConsent(liveAgent, input.connection, input.dependencies)
      if (!consent) {
        throw new Error('NOT_AUTHORIZED：当前会话尚未同意写入该连接')
      }
      return this.bindLease(consent, consent.view, true)
    }
    const view = createFrozenConsentView(liveAgent.id, input)
    const entry: TransientLeaseEntry = {
      kind: 'transient',
      sessionId: liveAgent.id,
      connection: view.connection,
      dependencies: view.dependencies,
      agent: liveAgent,
      controller: new AbortController(),
    }
    this.transientEntries.add(entry)
    return this.bindLease(entry, view, false)
  }

  /** 释放一次性执行租约；对会话级持久租约无副作用。 */
  releaseLease(lease: ConnectionLease): void {
    const backing = this.leaseBackings.get(lease)
    if (!backing || backing.kind !== 'transient') return
    this.transientEntries.delete(backing)
    this.leaseBackings.delete(lease)
  }

  /**
   * 在异步边界前后复核租约有效性；连接改版、撤权或 Agent 变更时立即抛错终止操作。
   * @throws 租约不存在、已被撤销或所属会话状态变化时抛出 `GRANT_EXPIRED`。
   */
  assertLease(lease: ConnectionLease): void {
    const backing = this.leaseBackings.get(lease)
    if (!backing) throw new Error('GRANT_EXPIRED：连接访问租约已失效')
    if (backing.kind === 'session' && this.sessionConsents.get(backing.view.id) !== backing) {
      throw new Error('GRANT_EXPIRED：连接写入同意已失效，请重新确认')
    }
    if (backing.kind === 'transient' && !this.transientEntries.has(backing)) {
      throw new Error('GRANT_EXPIRED：连接操作已终止')
    }
    backing.controller.signal.throwIfAborted()
    this.verifyLiveMainAgent(lease.view.sessionId, lease.agent)
    if (backing.agent !== lease.agent) {
      throw new Error('GRANT_EXPIRED：连接操作所属实例已变化')
    }
  }

  /** 撤销指定会话对单个连接的写入同意与在途操作，不影响其余会话。 */
  revokeConnection(sessionId: string, connectionId: string): void {
    this.revokeWhere((sid, conn) => sid === sessionId && conn.id === connectionId)
  }

  /** 当连接或其依赖（如 SSH 隧道）配置变化时，撤销所有关联同意与在途操作。 */
  invalidate(connection: Pick<ConnectionIdentity, 'kind' | 'id'>): void {
    this.revokeWhere((_sid, primary, dependencies) =>
      referencesConnection(primary, dependencies, connection),
    )
  }

  /** 清空指定会话持有的全部连接写入同意与在途操作。 */
  revokeSession(sessionId: string): void {
    this.revokeWhere(sid => sid === sessionId)
  }

  /** 撤销当前 Runtime 内全部连接授权与在途操作。 */
  revokeAll(): void {
    this.revokeWhere(() => true)
  }

  private verifyLiveMainAgent(sessionId: string, agent: Agent | undefined): Agent {
    this.lifetime.signal.throwIfAborted()
    if (this.workspaceRegistry.archivedSessionIds.includes(SessionId(sessionId))) {
      throw new Error('GRANT_EXPIRED：会话已归档，请恢复会话后再试')
    }
    if (agent === undefined) {
      throw new Error('NOT_AUTHORIZED：连接工具需要当前会话身份')
    }
    const isCurrentMain =
      this.ctx.agents.get(agent.id) === agent &&
      agent.id === sessionId &&
      agent.session.header.origin !== 'subagent'
    if (!isCurrentMain) {
      throw new Error('NOT_AUTHORIZED：连接工具仅供当前主会话 Agent 使用')
    }
    return agent
  }

  private findActiveConsent(
    agent: Agent,
    connection: ConnectionIdentity,
    dependencies: readonly ConnectionIdentity[],
  ): SessionConsentEntry | undefined {
    for (const entry of this.sessionConsents.values()) {
      const matches =
        entry.view.sessionId === agent.id &&
        entry.agent === agent &&
        !entry.controller.signal.aborted &&
        isSameIdentity(entry.view.connection, connection) &&
        isSameDependencyList(entry.view.dependencies, dependencies)
      if (matches) return entry
    }
    return undefined
  }

  private bindLease(
    backing: LeaseBacking,
    view: ConnectionConsentView,
    persistent: boolean,
  ): ConnectionLease {
    const lease: ConnectionLease = Object.freeze({
      view,
      agent: backing.agent,
      signal: backing.controller.signal,
      persistent,
    })
    this.leaseBackings.set(lease, backing)
    return lease
  }

  private revokeWhere(predicate: RevokePredicate): void {
    for (const [consentId, entry] of this.sessionConsents) {
      if (!predicate(entry.view.sessionId, entry.view.connection, entry.view.dependencies)) {
        continue
      }
      this.sessionConsents.delete(consentId)
      entry.controller.abort(new Error('GRANT_EXPIRED：连接授权已失效'))
    }
    for (const entry of this.transientEntries) {
      if (!predicate(entry.sessionId, entry.connection, entry.dependencies)) continue
      this.transientEntries.delete(entry)
      entry.controller.abort(new Error('GRANT_EXPIRED：连接配置或会话状态已变化'))
    }
  }
}

/** 将连接访问授权服务装配到后台 Cordis 上下文。 */
export function apply(ctx: Context): void {
  ctx.plugin(ConnectionAccess)
}
