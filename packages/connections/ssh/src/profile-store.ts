/**
 * SSH 连接持久化记录模型与边界校验：运行在后台 Runtime，负责凭据键构造、字段校验、
 * 脱敏公开摘要投影与 Agent 目标准入核查。纯逻辑模块，不直接读写凭据文件或打开网络连接。
 */
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { SaveSshProfile, SshProfile } from '../types.d.ts'
import { normalizeSshAgentAccess } from './agent-policy.ts'
import type { ResolvedAgentSshTarget } from './permission-negotiation.ts'

/** 凭据库中 SSH 连接记录的统一键前缀。 */
export const SSH_CREDENTIAL_PREFIX = 'mydsh-ssh/connection-'

/** 单实例允许保存的 SSH 连接记录上限。 */
export const SSH_MAX_CONNECTIONS = 200

/** 单个加密前凭据字段（密码或私钥口令）的最大字符数。 */
export const SSH_MAX_SECRET_CHARS = 65_536

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/u
const INVALID_HOST_PUNCTUATION = /[\s/@?#]/u

function hasControlChar(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) <= 0x1f) return true
  }
  return false
}

/** SSH 连接支持的凭据信封用途标识。 */
export type SshSecretPurpose = 'ssh-password' | 'ssh-private-key' | 'ssh-passphrase'

/** 随 SSH 连接记录一同原子保存的加密凭据信封集合。 */
export type SshStoredSecrets = Partial<Record<SshSecretPurpose, unknown>>

/** 持久化在本地凭据存储中的 SSH 连接版本化记录结构。 */
export interface StoredSshRecord {
  readonly version: 1
  readonly profile: Omit<SshProfile, 'credentialConfigured'>
  readonly secrets: SshStoredSecrets
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  // 独立工作区包不直接引用 src/shared/validation.ts，因此在解析边界保留最小对象判别。
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 校验连接 UUID 并构造对应的凭据库记录键。
 * @throws `id` 不是标准小写 UUID 时抛出。
 */
export function sshCredentialKey(id: string): ReturnType<typeof credentialKey> {
  if (!UUID_PATTERN.test(id)) throw new Error('连接标识无效')
  return credentialKey('mydsh-ssh', `connection-${id}`)
}

/**
 * 校验 SSH 连接的基础配置字段（名称、主机、端口、用户名、认证方式、环境与项目归属）。
 * @throws 任一字段类型非法或超出长度/范围约束时抛出。
 */
export function validateSshProfileFields(
  value: Pick<
    SaveSshProfile,
    'name' | 'host' | 'port' | 'username' | 'auth' | 'environment' | 'projectId' | 'disabled'
  >,
): void {
  const validName =
    typeof value.name === 'string' && value.name.trim().length > 0 && value.name.length <= 100
  const validHost =
    typeof value.host === 'string' &&
    value.host.length > 0 &&
    value.host.length <= 253 &&
    !INVALID_HOST_PUNCTUATION.test(value.host) &&
    !hasControlChar(value.host)
  const validPort = Number.isInteger(value.port) && value.port >= 1 && value.port <= 65_535
  const validUser =
    typeof value.username === 'string' &&
    value.username.length > 0 &&
    value.username.length <= 128 &&
    !hasControlChar(value.username)
  const validAuth = value.auth === 'password' || value.auth === 'key'
  const validEnvironment = typeof value.environment === 'string' && value.environment.length <= 40
  const validProject =
    value.projectId === null ||
    (typeof value.projectId === 'string' && value.projectId.length <= 512)
  const validDisabled = typeof value.disabled === 'boolean'
  if (
    !validName ||
    !validHost ||
    !validPort ||
    !validUser ||
    !validAuth ||
    !validEnvironment ||
    !validProject ||
    !validDisabled
  ) {
    throw new Error('请检查连接名称、地址、端口和用户名')
  }
}

/**
 * 将凭据存储中的原始载荷校验并还原为可信的 `StoredSshRecord`。
 * 兼容历史记录缺失 `agentAccess` 字段的场景，自动补齐默认关闭策略。
 * @throws 版本号、结构或身份字段不合法时抛出。
 */
export function parseStoredSshRecord(raw: unknown): StoredSshRecord {
  if (
    !isPlainRecord(raw) ||
    raw.version !== 1 ||
    !isPlainRecord(raw.profile) ||
    !isPlainRecord(raw.secrets)
  ) {
    throw new Error('SSH 连接记录格式无效')
  }
  const agentAccess = normalizeSshAgentAccess(raw.profile.agentAccess)
  const profile = {
    ...(raw.profile as unknown as StoredSshRecord['profile']),
    agentAccess,
  }
  validateSshProfileFields(profile)
  const validIdentity =
    UUID_PATTERN.test(profile.id) &&
    Number.isSafeInteger(profile.revision) &&
    profile.revision >= 1 &&
    (profile.fingerprint === null || FINGERPRINT_PATTERN.test(profile.fingerprint))
  if (!validIdentity) throw new Error('SSH 连接记录身份无效')
  return {
    version: 1,
    profile,
    secrets: raw.secrets as SshStoredSecrets,
  }
}

/** 将内部存储记录投影为不含任何密文信封的公开 `SshProfile` 摘要。 */
export function toPublicSshProfile(stored: StoredSshRecord): SshProfile {
  const secretKey: SshSecretPurpose =
    stored.profile.auth === 'password' ? 'ssh-password' : 'ssh-private-key'
  return {
    id: stored.profile.id,
    revision: stored.profile.revision,
    name: stored.profile.name,
    host: stored.profile.host,
    port: stored.profile.port,
    username: stored.profile.username,
    auth: stored.profile.auth,
    environment: stored.profile.environment,
    projectId: stored.profile.projectId,
    disabled: stored.profile.disabled,
    fingerprint: stored.profile.fingerprint,
    credentialConfigured: Boolean(stored.secrets[secretKey]),
    agentAccess: {
      ...stored.profile.agentAccess,
      allowedPaths: [...stored.profile.agentAccess.allowedPaths],
    },
  }
}

/**
 * 校验交互式终端行列尺寸（2..500 列、1..200 行）。
 * @throws 尺寸不是合法正整数或越界时抛出。
 */
export function assertTerminalDimensions(columns: number, rows: number): void {
  const validCols = Number.isInteger(columns) && columns >= 2 && columns <= 500
  const validRows = Number.isInteger(rows) && rows >= 1 && rows <= 200
  if (!validCols || !validRows) throw new Error('终端尺寸无效')
}

/**
 * 检查 SSH 记录是否满足 Agent 工具准入条件（已启用、开放模型访问、凭据完整且已信任主机指纹）。
 * @throws 任一安全门槛未满足时抛出带明确错误码前缀的异常。
 */
export function resolveEligibleAgentTarget(stored: StoredSshRecord): ResolvedAgentSshTarget {
  const profile = toPublicSshProfile(stored)
  if (profile.disabled) throw new Error('PERMISSION_DENIED：该 SSH 连接已禁用')
  if (!profile.agentAccess.enabled) {
    throw new Error(
      'PERMISSION_DENIED：该 SSH 连接未向模型开放，请在「SSH」连接编辑弹窗的「Agent 权限」中开启',
    )
  }
  if (!profile.credentialConfigured) {
    throw new Error('CREDENTIAL_MISSING：该 SSH 连接尚未配置密码或私钥，请先在「SSH」面板保存凭据')
  }
  if (!profile.fingerprint) {
    throw new Error(
      'HOST_UNTRUSTED：该 SSH 连接尚未核对并信任主机指纹，请先在「SSH」面板手动连接并确认指纹',
    )
  }
  return {
    profile,
    connection: {
      kind: 'ssh',
      id: profile.id,
      revision: profile.revision,
      fingerprint: profile.fingerprint,
    },
  }
}
