/**
 * SSH 连接管理核心服务：运行在后台 Runtime，暴露 `@Remote` 桌面契约、数据库安全隧道工厂与 Agent 连接池入口。
 * 拥有握手取消控制器、主机指纹挑战、会话提权表、交互终端注册表、数据库隧道管理器与独立 `SshAgentPool`；
 * 配置变更、禁用、删除或服务卸载时通过 `closeConnection()` / `closeOwned()` 统一回收全部网络资源。
 */
import { randomUUID } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Client, SFTPWrapper } from 'ssh2'
import type { ConnectionLease } from '@mydsh/connection-access'
import type {
  SaveSshProfile,
  SshAgentAccess,
  SshConnectResult,
  SshProfile,
  SshStatus,
  SshTerminalEvent,
} from '../types.d.ts'
import {
  isSupportedSshPlatform,
  normalizeSshAgentAccess,
  type SshPermissionElevation,
} from './agent-policy.ts'
import { SshAgentPool } from './agent-pool.ts'
import type { ResolvedAgentSshTarget } from './permission-negotiation.ts'
import {
  SSH_CREDENTIAL_PREFIX,
  SSH_MAX_CONNECTIONS,
  SSH_MAX_SECRET_CHARS,
  assertTerminalDimensions,
  parseStoredSshRecord,
  resolveEligibleAgentTarget,
  sshCredentialKey,
  toPublicSshProfile,
  validateSshProfileFields,
  type SshSecretPurpose,
  type SshStoredSecrets,
  type StoredSshRecord,
} from './profile-store.ts'
import {
  AgentElevationStore,
  HostChallengeStore,
  SshTunnelManager,
  authenticateStoredSsh,
  buildRedactedError,
  type AuthenticatedSession,
} from './session-auth.ts'
import { SshTerminalRegistry } from './terminal-registry.ts'
import { closeClient, probeHost } from './transport.ts'

const MAX_ACTIVE_TERMINALS = 12

function passthroughMessage(message: string): string {
  return message
}

/** 主进程凭据信封与系统密钥对话框桥接服务契约。 */
export interface ConnectionSystem {
  token: string
  call(method: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshSsh: SshConnections
    mydshConnectionSystem: ConnectionSystem
  }
}

/**
 * SSH 连接与远程终端的后台服务所有者：元信息与加密凭据信封在同一凭据记录内原子保存，
 * 不维护第二套配置文件，也不向模型或远端暴露明文凭据。
 */
export class SshConnections extends TypertRemoteService {
  static inject = ['credentials', 'mydshConnectionSystem']

  private readonly lifetime = new AbortController()
  private mutationQueue: Promise<unknown> = Promise.resolve()
  private readonly pendingHandshakes = new Map<string, AbortController>()
  private readonly terminals = new SshTerminalRegistry()
  private readonly tunnels = new SshTunnelManager()
  private readonly agentPool = new SshAgentPool()
  private readonly elevations = new AgentElevationStore()
  private readonly challenges = new HostChallengeStore()

  /** 初始化 SSH 服务并挂载会话销毁清理与 Runtime 卸载回收钩子。 */
  constructor(ctx: Context) {
    super(ctx, 'mydshSsh')
    this.elevations.bindCleanupEvents(ctx)
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await this.closeOwned()
      await this.mutationQueue.catch(() => {})
    })
  }

  /**
   * 仅供同仓数据库插件调用的内部端口转发工厂；显式接收所有者实例，不暴露到 Remote 契约。
   */
  // oxlint-disable-next-line max-params -- 既有跨包隧道工厂六参公开契约，由 @mydsh/database 直接调用。
  static openTunnel(
    owner: SshConnections,
    windowToken: string,
    id: string,
    host: string,
    port: number,
    signal: AbortSignal,
  ): Promise<{ stream: Duplex; close(): Promise<void> }> {
    owner.authorizeDesktopCaller(windowToken)
    return owner.tunnels.open({
      connectionId: id,
      host,
      port,
      signal,
      lifetimeSignal: owner.lifetime.signal,
      readStored: targetId => owner.readStored(targetId),
      authenticate: (stored, authSignal) => owner.authenticateRecord(stored, authSignal),
    })
  }

  /** 读取已启用且已确认主机指纹的 SSH 身份摘要，供数据库依赖版本校验使用。 */
  static async trustedIdentity(
    owner: SshConnections,
    id: string,
  ): Promise<{ id: string; revision: number; fingerprint: string; name: string }> {
    const stored = await owner.readStored(id)
    if (stored.profile.disabled) throw new Error('关联的 SSH 连接已禁用')
    if (!stored.profile.fingerprint) throw new Error('关联的 SSH 连接尚未核对并信任主机指纹')
    return {
      id: stored.profile.id,
      revision: stored.profile.revision,
      fingerprint: stored.profile.fingerprint,
      name: stored.profile.name,
    }
  }

  /** 列出当前已启用、凭据完整、已信任主机指纹且开放模型访问的 SSH 目标集合。 */
  static async agentCatalog(owner: SshConnections): Promise<ResolvedAgentSshTarget[]> {
    if (!isSupportedSshPlatform()) return []
    owner.lifetime.signal.throwIfAborted()
    const records = await owner.listCredentialEntries()
    const loaded = await Promise.all(
      records.map(async entry => {
        try {
          owner.lifetime.signal.throwIfAborted()
          const stored = await owner.readStored(entry.key.slice(SSH_CREDENTIAL_PREFIX.length))
          return resolveEligibleAgentTarget(stored)
        } catch {
          // 跳过已禁用、未信任指纹或未对模型开放的连接，不影响其余有效主机的发现。
          return undefined
        }
      }),
    )
    return loaded.filter((item): item is ResolvedAgentSshTarget => item !== undefined)
  }

  /** 解析单个可供 Agent 工具访问的 SSH 目标；未达安全门槛时明确拒绝。 */
  static async resolveAgentConnection(
    owner: SshConnections,
    connectionId: string,
  ): Promise<ResolvedAgentSshTarget> {
    if (!isSupportedSshPlatform()) throw new Error('SSH 连接目前仅支持 macOS 与 Windows')
    owner.lifetime.signal.throwIfAborted()
    return resolveEligibleAgentTarget(await owner.readStored(connectionId))
  }

  /** 读取当前主会话对指定版本 SSH 连接的内存临时提权副本。 */
  static agentElevation(
    owner: SshConnections,
    agent: { id: string } | undefined,
    target: ResolvedAgentSshTarget,
  ): SshPermissionElevation | undefined {
    return owner.elevations.get(agent?.id, target)
  }

  /** 登记当前主会话对指定版本 SSH 连接的内存临时提权；连接改版或重置指纹时自动清除。 */
  static grantAgentElevation(
    owner: SshConnections,
    agent: { id: string },
    target: ResolvedAgentSshTarget,
    elevation: SshPermissionElevation,
  ): void {
    owner.elevations.grant(agent.id, target, elevation)
  }

  /**
   * 仅供同包 Agent 工具调用：校验连接版本、主机指纹与执行租约后，借用独立连接池执行远端操作。
   */
  static async runForAgent<T>(
    owner: SshConnections,
    target: ResolvedAgentSshTarget,
    options: {
      signal: AbortSignal
      lease?: ConnectionLease
      needsSftp?: boolean
    },
    work: (session: {
      client: Client
      sftp?: SFTPWrapper
      safeMessage: (message: string) => string
      signal: AbortSignal
    }) => Promise<T>,
  ): Promise<T> {
    if (!isSupportedSshPlatform()) throw new Error('SSH 连接目前仅支持 macOS 与 Windows')
    const signals = options.lease
      ? [options.signal, owner.lifetime.signal, options.lease.signal]
      : [options.signal, owner.lifetime.signal]
    const combined = AbortSignal.any(signals)
    combined.throwIfAborted()

    const latest = resolveEligibleAgentTarget(await owner.readStored(target.profile.id))
    owner.assertTargetUnchanged(
      latest,
      target,
      'GRANT_EXPIRED：SSH 连接配置或主机指纹已变化，请重新读取连接状态后再试',
    )
    return owner.agentPool.withSession(
      {
        identity: {
          id: latest.profile.id,
          revision: latest.connection.revision,
          fingerprint: latest.connection.fingerprint!,
        },
        signal: combined,
        ...(options.needsSftp ? { needsSftp: true } : {}),
        connect: async connectSignal => {
          const fresh = await owner.readStored(target.profile.id)
          const verified = resolveEligibleAgentTarget(fresh)
          owner.assertTargetUnchanged(
            verified,
            target,
            'GRANT_EXPIRED：SSH 连接配置或主机指纹已变化，本次连接已取消',
          )
          return owner.authenticateRecord(fresh, connectSignal)
        },
      },
      session => work({ ...session, signal: combined }),
    )
  }

  /** 返回当前平台支持状态、全部已保存 SSH 连接摘要及活动交互终端列表。 */
  @Remote
  async status(windowToken: string): Promise<SshStatus> {
    if (!isSupportedSshPlatform()) return { supported: false, connections: [], terminals: [] }
    this.authorizeDesktopCaller(windowToken)
    const entries = await this.listCredentialEntries()
    if (entries.length > SSH_MAX_CONNECTIONS) throw new Error('SSH 连接记录超过 200 条上限')
    const connections = await Promise.all(
      entries.map(async entry =>
        toPublicSshProfile(await this.readStored(entry.key.slice(SSH_CREDENTIAL_PREFIX.length))),
      ),
    )
    return {
      supported: true,
      connections,
      terminals: this.terminals.listDescriptors(),
    }
  }

  /** 新建或更新 SSH 连接配置与加密凭据；配置落盘前断开旧连接并撤销既有授权。 */
  @Remote
  async save(windowToken: string, request: SaveSshProfile): Promise<SshProfile> {
    this.authorizeDesktopCaller(windowToken)
    validateSshProfileFields(request)
    return this.runSerializedMutation(async () => {
      const previous = request.id === null ? undefined : await this.readStored(request.id)
      if (previous && previous.profile.revision !== request.revision) {
        throw new Error('连接已被修改，请刷新后重试')
      }
      if (!previous && (await this.listCredentialEntries()).length >= SSH_MAX_CONNECTIONS) {
        throw new Error('SSH 连接已达到上限')
      }
      const id = previous?.profile.id ?? randomUUID()
      const secrets = await this.sealRequestedSecrets(id, request, previous)
      const endpointChanged =
        previous !== undefined &&
        (previous.profile.host !== request.host || previous.profile.port !== request.port)
      const agentAccess: SshAgentAccess = normalizeSshAgentAccess(
        request.agentAccess,
        previous?.profile.agentAccess,
      )
      await this.closeConnection(id)
      this.invalidateAccess(id)
      this.challenges.delete(id)
      return this.persistRecord({
        version: 1,
        secrets,
        profile: {
          id,
          revision: (previous?.profile.revision ?? 0) + 1,
          name: request.name.trim(),
          host: request.host,
          port: request.port,
          username: request.username,
          auth: request.auth,
          environment: request.environment.trim(),
          projectId: request.projectId,
          disabled: request.disabled,
          fingerprint: endpointChanged ? null : (previous?.profile.fingerprint ?? null),
          agentAccess,
        },
      })
    })
  }

  /** 经主进程安全文件选择器导入私钥并封装为加密信封，更新连接版本号。 */
  @Remote
  async importKey(
    windowToken: string,
    id: string,
    revision: number,
    signal: AbortSignal,
  ): Promise<SshProfile> {
    this.authorizeDesktopCaller(windowToken)
    return this.runSerializedMutation(async () => {
      const stored = await this.readStored(id)
      if (stored.profile.revision !== revision || stored.profile.auth !== 'key') {
        throw new Error('连接已改变或不使用私钥，请刷新后重试')
      }
      const envelope = await this.ctx.mydshConnectionSystem.call(
        'ssh.import-key',
        { connectionId: id },
        AbortSignal.any([signal, this.lifetime.signal]),
      )
      signal.throwIfAborted()
      if (envelope === null) return toPublicSshProfile(stored)
      await this.closeConnection(id)
      this.invalidateAccess(id)
      signal.throwIfAborted()
      return this.persistRecord({
        ...stored,
        profile: { ...stored.profile, revision: revision + 1 },
        secrets: { ...stored.secrets, 'ssh-private-key': envelope },
      })
    })
  }

  /** 删除 SSH 连接记录并释放其拥有的全部终端、隧道、连接池与凭据。 */
  @Remote
  async remove(windowToken: string, id: string, revision: number): Promise<boolean> {
    this.authorizeDesktopCaller(windowToken)
    return this.runSerializedMutation(async () => {
      const stored = await this.readStored(id)
      if (stored.profile.revision !== revision) throw new Error('连接已改变，请刷新后重试')
      await this.closeConnection(id)
      this.invalidateAccess(id)
      await this.ctx.credentials.deleteRecord(sshCredentialKey(id))
      this.challenges.delete(id)
      return true
    })
  }

  /** 确认此前探测返回的主机 SHA-256 指纹并持久化为已信任身份。 */
  @Remote
  async trustHost(
    windowToken: string,
    id: string,
    revision: number,
    fingerprint: string,
  ): Promise<SshProfile> {
    this.authorizeDesktopCaller(windowToken)
    return this.runSerializedMutation(async () => {
      const stored = await this.readStored(id)
      const accepted =
        stored.profile.fingerprint === null &&
        stored.profile.revision === revision &&
        this.challenges.consumeMatching(id, revision, fingerprint)
      if (!accepted) throw new Error('主机指纹确认已失效，请重新连接并核对')
      this.invalidateAccess(id)
      return this.persistRecord({
        ...stored,
        profile: { ...stored.profile, fingerprint, revision: revision + 1 },
      })
    })
  }

  /** 清除已保存的主机指纹，断开活动连接并撤销所有关联的会话授权。 */
  @Remote
  async resetHost(windowToken: string, id: string, revision: number): Promise<SshProfile> {
    this.authorizeDesktopCaller(windowToken)
    return this.runSerializedMutation(async () => {
      const stored = await this.readStored(id)
      if (stored.profile.revision !== revision) throw new Error('连接已改变，请刷新后重试')
      await this.closeConnection(id)
      this.invalidateAccess(id)
      this.challenges.delete(id)
      return this.persistRecord({
        ...stored,
        profile: { ...stored.profile, fingerprint: null, revision: revision + 1 },
      })
    })
  }

  /**
   * 探测未知主机指纹、测试连接或建立新的交互式 SSH 终端。
   * 尚未信任主机指纹时仅返回 `confirm-host`，绝不提前发送用户凭据。
   */
  @Remote
  // oxlint-disable-next-line max-params -- 既有 @Remote 六参公开协议，受 Typert 与主进程白名单严格约束。
  async connect(
    windowToken: string,
    id: string,
    testOnly: boolean,
    columns: number,
    rows: number,
    signal: AbortSignal,
  ): Promise<SshConnectResult> {
    this.authorizeDesktopCaller(windowToken)
    assertTerminalDimensions(columns, rows)
    if (this.pendingHandshakes.has(id)) throw new Error('该连接正在建立，请等待或取消')
    if (this.pendingHandshakes.size + this.terminals.size >= MAX_ACTIVE_TERMINALS) {
      throw new Error('SSH 终端已达到 12 个上限')
    }
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal, this.lifetime.signal])
    this.pendingHandshakes.set(id, controller)
    let client: Client | undefined
    let handedOff = false
    let safeMessage = passthroughMessage
    try {
      const stored = await this.readStored(id)
      if (stored.profile.disabled) throw new Error('该连接已禁用')
      if (stored.profile.fingerprint === null) {
        const fingerprint = await probeHost(stored.profile, combined)
        combined.throwIfAborted()
        this.challenges.issue(id, stored.profile.revision, fingerprint)
        return {
          kind: 'confirm-host',
          connectionId: id,
          revision: stored.profile.revision,
          fingerprint,
        }
      }
      const authenticated = await this.authenticateRecord(stored, combined)
      client = authenticated.client
      safeMessage = authenticated.safeMessage
      combined.throwIfAborted()
      if ((await this.readStored(id)).profile.revision !== stored.profile.revision) {
        throw new Error('连接配置已变化，本次连接已取消')
      }
      combined.throwIfAborted()
      if (testOnly) return { kind: 'tested' }
      const terminal = await this.terminals.openShell({
        client,
        connectionId: id,
        name: stored.profile.name,
        columns,
        rows,
        signal: combined,
        safeMessage,
      })
      handedOff = true
      return { kind: 'terminal', terminal }
    } catch (error) {
      throw buildRedactedError(error, 'SSH 连接失败', safeMessage)
    } finally {
      this.pendingHandshakes.delete(id)
      if (client && !handedOff) await closeClient(client)
    }
  }

  /** 向已打开的交互式 SSH 终端发送键盘输入数据。 */
  @Remote
  async input(windowToken: string, id: string, data: string): Promise<boolean> {
    this.authorizeDesktopCaller(windowToken)
    await this.terminals.writeInput(id, data)
    return true
  }

  /** 调整已打开的交互式 SSH 终端列宽与行数。 */
  @Remote
  resize(windowToken: string, id: string, columns: number, rows: number): boolean {
    this.authorizeDesktopCaller(windowToken)
    this.terminals.resizeTerminal(id, columns, rows)
    return true
  }

  /** 关闭单个交互式 SSH 终端并释放其底层连接。 */
  @Remote
  async close(windowToken: string, id: string): Promise<boolean> {
    this.authorizeDesktopCaller(windowToken)
    await this.terminals.closeTerminal(id)
    return true
  }

  /** 关闭本应用当前拥有的全部交互式终端、数据库隧道、在途握手与 Agent 连接池。 */
  @Remote
  async closeAll(windowToken: string): Promise<boolean> {
    this.authorizeDesktopCaller(windowToken)
    await this.closeOwned()
    return true
  }

  /** 订阅指定交互式 SSH 终端的快照与实时增量事件流。 */
  @Remote({ mode: 'stream' })
  async *events(
    windowToken: string,
    id: string,
    signal: AbortSignal,
  ): AsyncIterable<SshTerminalEvent> {
    this.authorizeDesktopCaller(windowToken)
    yield* this.terminals.subscribeEvents(id, signal)
  }

  private assertTargetUnchanged(
    latest: ResolvedAgentSshTarget,
    expected: ResolvedAgentSshTarget,
    message: string,
  ): void {
    const unchanged =
      latest.connection.revision === expected.connection.revision &&
      latest.connection.fingerprint === expected.connection.fingerprint
    if (!unchanged) throw new Error(message)
  }

  private authorizeDesktopCaller(windowToken: string): void {
    if (!isSupportedSshPlatform()) throw new Error('SSH 连接目前仅支持 macOS 与 Windows')
    if (windowToken !== this.ctx.mydshConnectionSystem.token) {
      throw new Error('该操作只允许当前桌面窗口使用，尚未向 Agent 开放')
    }
    this.lifetime.signal.throwIfAborted()
  }

  private async listCredentialEntries() {
    const records = await this.ctx.credentials.listRecords()
    return records.filter(entry => entry.key.startsWith(SSH_CREDENTIAL_PREFIX))
  }

  private async readStored(id: string): Promise<StoredSshRecord> {
    const record = await this.ctx.credentials.readRecord(sshCredentialKey(id))
    if (record?.kind !== 'grant') throw new Error('SSH 连接不存在')
    const parsed = parseStoredSshRecord(record.payload)
    if (parsed.profile.id !== id) throw new Error('SSH 连接记录不匹配')
    return parsed
  }

  private async persistRecord(record: StoredSshRecord): Promise<SshProfile> {
    await this.ctx.credentials.modifyRecord(sshCredentialKey(record.profile.id), async () => {
      this.lifetime.signal.throwIfAborted()
      return { kind: 'grant', payload: record }
    })
    return toPublicSshProfile(record)
  }

  private runSerializedMutation<T>(work: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(() => {
      this.lifetime.signal.throwIfAborted()
      return work()
    })
    this.mutationQueue = next.catch(() => {})
    return next
  }

  private async sealRequestedSecrets(
    connectionId: string,
    request: SaveSshProfile,
    previous: StoredSshRecord | undefined,
  ): Promise<SshStoredSecrets> {
    const secrets: SshStoredSecrets =
      previous?.profile.auth === request.auth ? { ...previous.secrets } : {}
    const sealOne = async (raw: string | undefined, purpose: SshSecretPurpose): Promise<void> => {
      if (raw === undefined) return
      if (typeof raw !== 'string' || raw.length > SSH_MAX_SECRET_CHARS) {
        throw new Error('凭据内容无效')
      }
      secrets[purpose] = await this.ctx.mydshConnectionSystem.call(
        'ssh.seal',
        { connectionId, purpose, secret: raw },
        this.lifetime.signal,
      )
    }
    await sealOne(request.password, 'ssh-password')
    await sealOne(request.passphrase, 'ssh-passphrase')
    return secrets
  }

  private authenticateRecord(
    stored: StoredSshRecord,
    signal: AbortSignal,
  ): Promise<AuthenticatedSession> {
    return authenticateStoredSsh(stored, signal, (connectionId, purpose, envelope, authSignal) =>
      this.ctx.mydshConnectionSystem.call(
        'ssh.open',
        { connectionId, purpose, envelope },
        authSignal,
      ),
    )
  }

  private invalidateAccess(id: string): void {
    this.elevations.clearForConnection(id)
    const access = (
      this.ctx.get as (
        serviceName: string,
      ) => { invalidate(target: { kind: 'ssh'; id: string }): void } | undefined
    )('mydshConnectionAccess')
    access?.invalidate({ kind: 'ssh', id })
  }

  private async closeConnection(id: string): Promise<void> {
    this.pendingHandshakes.get(id)?.abort(new Error('连接配置已改变或连接已关闭'))
    this.elevations.clearForConnection(id)
    await Promise.all([
      this.agentPool.closeConnection(id),
      this.terminals.closeForConnection(id),
      this.tunnels.closeForConnection(id),
    ])
  }

  private async closeOwned(): Promise<void> {
    for (const controller of this.pendingHandshakes.values()) {
      controller.abort(new Error('桌面连接已关闭'))
    }
    this.elevations.clear()
    await Promise.all([
      this.agentPool.closeAll(),
      this.terminals.closeAll(),
      this.tunnels.closeAll(),
    ])
    this.challenges.clear()
  }
}

/** Cordis 插件名称。 */
export const name = 'mydsh-ssh'

/** Cordis 插件注入依赖声明。 */
export const inject = ['credentials', 'mydshConnectionSystem']

/** 将 SSH 连接与终端服务注册到后台 Cordis 上下文。 */
export function apply(ctx: Context): void {
  ctx.plugin(SshConnections)
}
