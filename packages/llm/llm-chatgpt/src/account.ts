/**
 * ChatGPT 订阅账号与目录服务：统筹 SIWC 授权流、串行令牌刷新、模型目录同步及原生压缩策略登记。
 * 运行在后台 Runtime 进程；拥有 `ChatGPTAdapter` 实例、取消控制器与原生压缩策略表，随 Cordis 插件销毁统一释放。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import '@deepseek-ai/dsh-authorization'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { LlmError, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ChatGPTStatus } from '../types.d.ts'
import { ChatGPTAdapter } from './adapter.ts'
import {
  MODELS_URL,
  fetchAuthEndpoint,
  hasPlanScopes,
  readBoundedJson,
  readPendingRegistration,
  readStoredGrant,
  refreshAccountGrant,
  revokeAccountGrant,
  runInteractiveAuthorization,
  stripGrantTokens,
} from './auth.ts'
import { PROVIDER, buildChatGPTError, isRecord } from './protocol.ts'
import type { ChatGPTCredential, ChatGPTModel, RecordValue } from './protocol.ts'

/** 私有凭据文件中存放 ChatGPT 订阅授权记录的固定键。 */
export const ACCOUNT_KEY = credentialKey('llm-chatgpt', 'account')

const HOST_KEY = credentialKey('llm-chatgpt', 'host')
const HOST_ID_PATTERN = /^urn:uuid:[0-9a-f-]{36}$/u
const TOKEN_REFRESH_LEAD_MS = 60_000
const REVOKE_TIMEOUT_MS = 10_000
const MAX_SLUG_LENGTH = 160

declare module '@deepseek-ai/cordis' {
  interface Context {
    chatgpt: ChatGPTAccount
  }
}

interface HostPathTranslator {
  processPathFromHostPath(path: string): string | undefined
}

async function ensureStableHostId(ctx: Context, signal: AbortSignal): Promise<string> {
  const stored = await ctx.credentials.modifyRecord(HOST_KEY, async current => {
    signal.throwIfAborted()
    if (
      current?.kind === 'grant' &&
      isRecord(current.payload) &&
      typeof current.payload.hostId === 'string' &&
      HOST_ID_PATTERN.test(current.payload.hostId)
    ) {
      return undefined
    }
    return { kind: 'grant', payload: { hostId: `urn:uuid:${randomUUID()}` } }
  })
  if (
    stored?.kind !== 'grant' ||
    !isRecord(stored.payload) ||
    typeof stored.payload.hostId !== 'string'
  ) {
    throw buildChatGPTError('无法保存本机授权标识', 'AUTH_REQUIRED')
  }
  return stored.payload.hostId
}

function parseCatalogEntry(
  entry: unknown,
  accountId: string,
  seenIds: ReadonlySet<string>,
): ChatGPTModel | undefined {
  if (!isRecord(entry) || entry.visibility !== 'list') return undefined
  if (Array.isArray(entry.input_modalities) && !entry.input_modalities.includes('text')) {
    return undefined
  }
  const contextWindow = entry.context_window ?? entry.max_context_window
  if (
    typeof entry.slug !== 'string' ||
    entry.slug.length === 0 ||
    entry.slug.length > MAX_SLUG_LENGTH ||
    seenIds.has(entry.slug) ||
    typeof contextWindow !== 'number' ||
    !Number.isSafeInteger(contextWindow) ||
    contextWindow <= 0 ||
    !Array.isArray(entry.supported_reasoning_levels)
  ) {
    return undefined
  }

  const efforts = entry.supported_reasoning_levels.map(level =>
    isRecord(level) ? level.effort : undefined,
  )
  const hasInvalidEffort = efforts.some(
    effort => typeof effort !== 'string' || effort.length === 0 || effort.length > MAX_SLUG_LENGTH,
  )
  if (hasInvalidEffort) return undefined

  const displayName =
    typeof entry.display_name === 'string' && entry.display_name.length > 0
      ? entry.display_name
      : entry.slug
  const supportsImage =
    Array.isArray(entry.input_modalities) && entry.input_modalities.includes('image')

  return {
    id: entry.slug,
    name: displayName,
    inputModalities: supportsImage ? ['text', 'image'] : ['text'],
    contextWindow,
    reasoningEfforts: [...new Set(efforts as string[])],
    accountId,
  }
}

function parseModelCatalog(data: RecordValue, accountId: string): ChatGPTModel[] {
  if (!Array.isArray(data.models)) {
    throw new LlmError('ChatGPT 模型目录格式无效', 'INVALID_RESPONSE')
  }
  const models: ChatGPTModel[] = []
  const seenIds = new Set<string>()
  for (const entry of data.models) {
    const parsed = parseCatalogEntry(entry, accountId, seenIds)
    if (!parsed) continue
    seenIds.add(parsed.id)
    models.push(parsed)
  }
  return models
}

/**
 * ChatGPT 订阅账号管理服务；通过 Typert Remote 向受信任设置页暴露脱敏后的连接操作。
 * 账号、目录与底层适配器共享同一 Cordis 插件生命周期，插件卸载时自动取消授权并中止在途请求。
 */
export class ChatGPTAccount extends TypertRemoteService {
  static inject = ['credentials', 'authorization', 'llm']

  private readonly lifetime = new AbortController()
  private accountLifetime = new AbortController()
  private connecting = false
  private activeNotice: { url?: string } = {}
  private statusMessage: string | null = null
  private catalogModels: ChatGPTModel[] = []
  private readonly adapter: ChatGPTAdapter
  private readonly notifyCatalogChanged: () => void
  private readonly compactionPolicies = new Map<string, number>()

  constructor(ctx: Context) {
    super(ctx, 'chatgpt')
    this.adapter = new ChatGPTAdapter({
      models: () => this.catalogModels,
      attachments: () => ctx.get('attachments'),
      imageAccess: ref => this.resolveImageAccess(ref),
      credential: (signal, rejected) => this.credential(signal, rejected),
      compactionThreshold: (options, model) =>
        this.resolveCompactionThreshold(options.sessionId, model),
      onAuthFailure: () =>
        this.recordFailure(buildChatGPTError('ChatGPT 授权已失效，请重新连接', 'AUTH_REQUIRED')),
      onReplayDegrade: () => {
        ctx.logger.warn('ChatGPT 账号或模型已变化，本次只回放兼容的可见历史与工具结果。')
      },
    })

    const registration = ctx.llm.registerAdapter([PROVIDER], this.adapter)
    this.notifyCatalogChanged = () => {
      if (!this.lifetime.signal.aborted) registration.replace([PROVIDER])
    }

    this.registerSiwcAuthorizationFlow()
    ctx.effect(() => () => {
      this.lifetime.abort()
      this.accountLifetime.abort()
      ctx.authorization.cancel(ACCOUNT_KEY)
      this.adapter.dispose()
    })
    void this.refresh(this.lifetime.signal).catch(() => undefined)
  }

  /**
   * 为指定会话登记 Responses 原生压缩阈值比例；仅供后台压缩插件调用，不暴露给 Remote。
   * 返回的清理函数由调用方插件作用域自动持有并在卸载时注销策略。
   * @throws 会话标识为空、比例不在 `(0, 1)` 区间或会话已登记时抛出 `INVALID_CONFIG`。
   */
  enableNativeCompaction(sessionId: string, thresholdRatio: number): () => Promise<void> {
    if (
      !sessionId ||
      !Number.isFinite(thresholdRatio) ||
      thresholdRatio <= 0 ||
      thresholdRatio >= 1
    ) {
      throw new LlmError('ChatGPT 原生压缩策略无效', 'INVALID_CONFIG')
    }
    return this.ctx.effect(() => {
      if (this.compactionPolicies.has(sessionId)) {
        throw new LlmError('此会话已启用 ChatGPT 原生压缩', 'INVALID_CONFIG')
      }
      this.compactionPolicies.set(sessionId, thresholdRatio)
      return () => {
        this.compactionPolicies.delete(sessionId)
      }
    })
  }

  /** 返回当前连接页可安全展示的脱敏状态快照，不含任何令牌明文。 */
  @Remote
  async status(): Promise<ChatGPTStatus> {
    const saved = this.lifetime.signal.aborted
      ? undefined
      : await this.ctx.credentials.readRecord(ACCOUNT_KEY)
    const grant = readStoredGrant(saved)
    const pending = readPendingRegistration(saved)
    const connected = grant?.tokens !== undefined && hasPlanScopes(grant)

    return {
      connected,
      registered: grant !== undefined || pending !== undefined,
      planEnabled: grant !== undefined && hasPlanScopes(grant),
      connecting: this.connecting,
      needsPlanNotice: connected && grant?.planNoticeAcknowledged !== true,
      account: grant ? `…${grant.accountId.slice(-6)}` : null,
      authorizationUrl: this.activeNotice.url ?? null,
      message: this.statusMessage,
      models: this.catalogModels.map(model => ({
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        reasoningEfforts: [...model.reasoningEfforts],
      })),
    }
  }

  /**
   * 发起 SIWC 浏览器授权并在授权成功后重置账号作用域、刷新可用模型目录。
   * 同一时刻只允许一个进行中的连接流程，重复调用会抛出 `ALREADY_IN_FLIGHT`。
   */
  @Remote
  async connect(signal: AbortSignal): Promise<ChatGPTStatus> {
    if (this.connecting) {
      throw buildChatGPTError('ChatGPT 授权已在进行中', 'ALREADY_IN_FLIGHT')
    }
    const scoped = AbortSignal.any([signal, this.lifetime.signal])
    scoped.throwIfAborted()
    this.connecting = true
    this.statusMessage = null
    this.activeNotice = {}

    try {
      const outcome = await this.ctx.authorization.begin({
        key: ACCOUNT_KEY,
        signal: scoped,
        interaction: {
          notify: notice => {
            this.activeNotice = { ...notice }
          },
          prompt: async () => {
            throw new LlmError('浏览器授权不接受密码输入', 'INVALID_REQUEST')
          },
        },
      })
      if (outcome.status === 'authorized') {
        this.resetAccountScope()
        await this.refresh(scoped)
      }
    } catch (error) {
      if (!scoped.aborted) {
        this.statusMessage =
          error instanceof LlmError ? error.message : 'ChatGPT 授权未完成，请重新连接'
      }
    } finally {
      this.connecting = false
      this.activeNotice = {}
    }
    return this.status()
  }

  /** 取消正在等待中的浏览器授权会话。 */
  @Remote
  cancel(): boolean {
    this.ctx.authorization.cancel(ACCOUNT_KEY)
    return true
  }

  /** 持久化用户对首次订阅用量说明的确认状态。 */
  @Remote
  async acknowledgePlanUse(): Promise<ChatGPTStatus> {
    await this.ctx.credentials.modifyRecord(ACCOUNT_KEY, async current => {
      const grant = readStoredGrant(current)
      if (!grant?.tokens || !hasPlanScopes(grant)) return undefined
      return { kind: 'grant', payload: { ...grant, planNoticeAcknowledged: true } }
    })
    return this.status()
  }

  /** 断开当前订阅连接：取消进行中请求、尝试撤销远端令牌并清除本机令牌，同时保留客户端注册。 */
  @Remote
  async disconnect(): Promise<ChatGPTStatus> {
    this.cancel()
    this.resetAccountScope()
    this.statusMessage = null

    await this.ctx.credentials.modifyRecord(ACCOUNT_KEY, async current => {
      const grant = readStoredGrant(current)
      if (!grant) return undefined
      try {
        const revokeSignal = AbortSignal.any([
          this.lifetime.signal,
          AbortSignal.timeout(REVOKE_TIMEOUT_MS),
        ])
        await revokeAccountGrant(grant, revokeSignal)
      } catch {
        this.statusMessage =
          '本机已断开，远端授权撤销尚未确认；请在 ChatGPT 设置中检查并断开 MyDSH。'
      }
      return { kind: 'grant', payload: stripGrantTokens(grant) }
    })
    return this.status()
  }

  /**
   * 删除本机保存的客户端注册记录；调用前必须先断开连接且无进行中授权。
   * @throws 仍处于已连接或授权中状态时抛出 `INVALID_REQUEST`。
   */
  @Remote
  async forget(): Promise<ChatGPTStatus> {
    const grant = readStoredGrant(await this.ctx.credentials.readRecord(ACCOUNT_KEY))
    if (this.connecting || grant?.tokens) {
      throw new LlmError('请先断开 ChatGPT 连接，再移除本机注册信息', 'INVALID_REQUEST')
    }
    await this.ctx.credentials.deleteRecord(ACCOUNT_KEY)
    this.statusMessage = null
    return this.status()
  }

  /** 使用当前有效订阅令牌拉取最新模型目录；遇到 401 时自动刷新重试一次。 */
  @Remote
  async refresh(signal: AbortSignal): Promise<ChatGPTStatus> {
    const scoped = AbortSignal.any([signal, this.lifetime.signal, this.accountLifetime.signal])
    try {
      const loaded = await this.fetchCatalogWithRetry(scoped)
      if (!loaded) {
        this.catalogModels = []
        this.notifyCatalogChanged()
        return this.status()
      }
      const models = parseModelCatalog(loaded.data, loaded.accountId)
      scoped.throwIfAborted()
      this.catalogModels = models
      this.statusMessage = models.length > 0 ? null : '账号目录没有返回可用的文本模型，请稍后刷新'
      this.notifyCatalogChanged()
    } catch (error) {
      if (!scoped.aborted) this.recordFailure(error)
      throw error
    }
    return this.status()
  }

  private resolveImageAccess(ref: ImageAttachmentRef) {
    const store = this.ctx.get('attachments')
    const fs = this.ctx.get('fs') as HostPathTranslator | undefined
    if (!store || !fs) return undefined
    return resolveImageAttachmentAccess(store, path => fs.processPathFromHostPath(path), ref)
  }

  private resolveCompactionThreshold(
    sessionId: string | undefined,
    model: ChatGPTModel,
  ): number | undefined {
    if (sessionId === undefined) return undefined
    const ratio = this.compactionPolicies.get(sessionId)
    return ratio === undefined ? undefined : Math.floor(model.contextWindow * ratio)
  }

  private registerSiwcAuthorizationFlow(): void {
    this.ctx.authorization.registerFlow({
      key: ACCOUNT_KEY,
      label: 'ChatGPT 订阅',
      methods: [{ id: 'siwc', label: '使用 ChatGPT 订阅登录' }],
      run: async session => {
        const hostId = await ensureStableHostId(this.ctx, session.signal)
        const saved = await this.ctx.credentials.readRecord(ACCOUNT_KEY)
        const grant = await runInteractiveAuthorization({
          session,
          hostId,
          previous: readStoredGrant(saved),
          pendingClientId: readPendingRegistration(saved),
          onPersistRegistration: async clientId => {
            await this.ctx.credentials.modifyRecord(ACCOUNT_KEY, async () => {
              session.signal.throwIfAborted()
              return { kind: 'grant', payload: { kind: 'mydsh-siwc-pending', clientId } }
            })
          },
        })
        await this.ctx.credentials.modifyRecord(ACCOUNT_KEY, async () => {
          session.signal.throwIfAborted()
          return { kind: 'grant', payload: grant }
        })
      },
    })
  }

  private recordFailure(error: unknown): void {
    this.statusMessage = error instanceof LlmError ? error.message : 'ChatGPT 操作未完成，请重试'
    if (error instanceof LlmError && error.code === 'AUTH_REQUIRED') {
      this.catalogModels = []
      this.notifyCatalogChanged()
    }
  }

  private resetAccountScope(): void {
    this.accountLifetime.abort()
    this.accountLifetime = new AbortController()
    this.adapter.cancelRequests()
    this.catalogModels = []
    this.notifyCatalogChanged()
  }

  private async fetchCatalogWithRetry(
    signal: AbortSignal,
  ): Promise<{ data: RecordValue; accountId: string } | undefined> {
    let activeCredential = await this.credential(signal)
    if (!activeCredential) return undefined

    const loadOnce = (cred: ChatGPTCredential) =>
      fetchAuthEndpoint(MODELS_URL, signal, {
        headers: { authorization: `Bearer ${cred.accessToken}` },
      })

    let response = await loadOnce(activeCredential)
    if (response.status === 401) {
      await response.body?.cancel()
      activeCredential = await this.credential(signal, activeCredential)
      if (!activeCredential) {
        throw buildChatGPTError('请重新连接 ChatGPT 订阅', 'AUTH_REQUIRED')
      }
      response = await loadOnce(activeCredential)
    }
    if (!response.ok) {
      await response.body?.cancel()
      const code = response.status === 401 ? 'AUTH_REQUIRED' : 'NETWORK'
      throw buildChatGPTError(`ChatGPT 模型目录读取失败（HTTP ${response.status}）`, code)
    }
    const data = await readBoundedJson(response)
    return { data, accountId: activeCredential.accountId }
  }

  /**
   * 在凭据提供方同一把写锁内串行读取、判断是否过期并刷新令牌，避免并发刷新与断开后写回旧令牌。
   */
  private async credential(
    signal: AbortSignal,
    rejected?: ChatGPTCredential,
  ): Promise<ChatGPTCredential | undefined> {
    const scoped = AbortSignal.any([signal, this.lifetime.signal, this.accountLifetime.signal])
    try {
      let authFailure: unknown
      const stored = await this.ctx.credentials.modifyRecord(ACCOUNT_KEY, async current => {
        scoped.throwIfAborted()
        const grant = readStoredGrant(current)
        if (!grant?.tokens || !hasPlanScopes(grant)) return undefined
        if (rejected && rejected.accountId !== grant.accountId) {
          throw buildChatGPTError('ChatGPT 账号已变化，请重新发送', 'ACCOUNT_CHANGED')
        }
        const stillFresh =
          grant.tokens.expiresAt > Date.now() + TOKEN_REFRESH_LEAD_MS &&
          (!rejected || rejected.accessToken !== grant.tokens.accessToken)
        if (stillFresh) return undefined

        try {
          const updated = await refreshAccountGrant(grant, scoped)
          scoped.throwIfAborted()
          return { kind: 'grant', payload: updated }
        } catch (error) {
          const isPermanentAuthError =
            !scoped.aborted && error instanceof LlmError && error.code === 'AUTH_REQUIRED'
          if (!isPermanentAuthError) throw error
          authFailure = error
          return { kind: 'grant', payload: stripGrantTokens(grant) }
        }
      })

      scoped.throwIfAborted()
      if (authFailure) throw authFailure

      const grant = readStoredGrant(stored)
      if (grant && !hasPlanScopes(grant)) {
        this.catalogModels = []
        this.statusMessage = '当前账号尚未授权使用 ChatGPT 订阅'
        this.notifyCatalogChanged()
      }
      if (!grant?.tokens || !hasPlanScopes(grant)) return undefined
      return { accountId: grant.accountId, accessToken: grant.tokens.accessToken }
    } catch (error) {
      if (!scoped.aborted) this.recordFailure(error)
      throw error
    }
  }
}
