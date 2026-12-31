/**
 * 连接凭据密文信封编解码器：在主进程与隔离验收脚本中执行 AES-256-GCM 封装与解封，
 * 将每条凭据的随机数据密钥交由系统密钥后端保护，并以 AAD 绑定连接身份与用途。
 * 本模块不持有持久资源，但会在加解密结束后主动抹零临时密钥与明文 Buffer。
 * 注意：验收脚本会直接单独转译此文件，因此仅依赖 `node:crypto`，不引入仓库内相对模块。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** 凭据与目标连接记录的身份绑定上下文，参与 GCM AAD 完整性校验。 */
export interface CredentialBinding {
  connectionId: string
  purpose: string
}

/** 受支持的系统密钥保护后端标识。 */
export type SecretProtection = 'electron-safe-storage' | 'local-key-file'

/** 持久化写入本地凭据仓库的版本化密文信封结构。 */
export interface SecretEnvelope {
  format: string
  version: number
  protection: string
  algorithm: string
  wrappedKey: string
  nonce: string
  tag: string
  ciphertext: string
}

/** 负责包装与解包单条凭据随机数据密钥的系统安全存储接口。 */
export interface SystemSecretStorage {
  readonly protection?: SecretProtection
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

const ENVELOPE_SPEC = {
  format: 'mydsh-connection-secret',
  version: 1,
  algorithm: 'aes-256-gcm',
  defaultProtection: 'electron-safe-storage' as SecretProtection,
  dataKeyBytes: 32,
  nonceBytes: 12,
  authTagBytes: 16,
  maxWrappedKeyBytes: 4096,
  maxPlaintextBytes: 64 * 1024,
} as const

const ENVELOPE_KEYS = [
  'format',
  'version',
  'protection',
  'algorithm',
  'wrappedKey',
  'nonce',
  'tag',
  'ciphertext',
] as const

const VALID_UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const SUPPORTED_PROTECTIONS = new Set<string>(['electron-safe-storage', 'local-key-file'])
const SUPPORTED_PURPOSES = new Set<string>([
  'ssh-password',
  'ssh-private-key',
  'ssh-passphrase',
  'database-password',
])

const SEAL_FAILURE_MESSAGE = '凭据加密失败，未生成可保存记录。'
const OPEN_FAILURE_MESSAGE = '凭据无法解密或校验失败；请检查系统密钥与连接身份，原记录保持不变。'

interface DecodedEnvelopePayload {
  readonly wrappedKeyText: string
  readonly wrappedKeyBytes: Buffer
  readonly nonce: Buffer
  readonly tag: Buffer
  readonly ciphertext: Buffer
}

function wipeBuffers(...buffers: Array<Buffer | undefined>): void {
  for (const buffer of buffers) {
    buffer?.fill(0)
  }
}

function assertBindingAndProtection(
  binding: CredentialBinding,
  protection: SecretProtection,
): void {
  const validId =
    typeof binding?.connectionId === 'string' && VALID_UUID_PATTERN.test(binding.connectionId)
  const validPurpose =
    typeof binding?.purpose === 'string' && SUPPORTED_PURPOSES.has(binding.purpose)
  if (!validId || !validPurpose) {
    throw new Error('凭据绑定信息无效。')
  }
  if (!SUPPORTED_PROTECTIONS.has(protection)) {
    throw new Error('凭据保护方式不受支持。')
  }
}

function serializeEnvelopeAad(
  binding: CredentialBinding,
  protection: SecretProtection,
  wrappedKeyText: string,
): Buffer {
  // 身份与用途必须取自调用方校验后的连接记录，绝不信任密文信封自报字段。
  return Buffer.from(
    JSON.stringify([
      ENVELOPE_SPEC.format,
      ENVELOPE_SPEC.version,
      protection,
      ENVELOPE_SPEC.algorithm,
      binding.connectionId,
      binding.purpose,
      wrappedKeyText,
    ]),
  )
}

function decodeStrictBase64(encoded: unknown, minBytes: number, maxBytes: number): Buffer {
  const maxEncodedChars = Math.ceil(maxBytes / 3) * 4
  if (typeof encoded !== 'string' || encoded.length > maxEncodedChars) {
    throw new Error('凭据密文编码无效。')
  }
  const decoded = Buffer.from(encoded, 'base64')
  const validLength = decoded.length >= minBytes && decoded.length <= maxBytes
  if (!validLength || decoded.toString('base64') !== encoded) {
    throw new Error('凭据密文编码无效。')
  }
  return decoded
}

function assertStorageAvailable(storage: SystemSecretStorage): void {
  if (
    storage.isEncryptionAvailable() !== true ||
    storage.getSelectedStorageBackend?.() === 'basic_text'
  ) {
    throw new Error('系统凭据加密不可用。')
  }
}

function hasExactEnvelopeShape(input: unknown): input is SecretEnvelope {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false
  const record = input as Record<string, unknown>
  if (Object.keys(record).length !== ENVELOPE_KEYS.length) return false
  return ENVELOPE_KEYS.every(key => Object.hasOwn(record, key))
}

function parseEnvelopePayload(
  input: unknown,
  expectedProtection: SecretProtection,
): DecodedEnvelopePayload {
  if (!hasExactEnvelopeShape(input)) {
    throw new Error('凭据密文格式或版本不受支持。')
  }
  const headerValid =
    input.format === ENVELOPE_SPEC.format &&
    input.version === ENVELOPE_SPEC.version &&
    SUPPORTED_PROTECTIONS.has(input.protection) &&
    input.algorithm === ENVELOPE_SPEC.algorithm
  if (!headerValid) {
    throw new Error('凭据密文格式或版本不受支持。')
  }
  if (input.protection !== expectedProtection) {
    throw new Error(OPEN_FAILURE_MESSAGE)
  }
  return {
    wrappedKeyText: input.wrappedKey,
    wrappedKeyBytes: decodeStrictBase64(input.wrappedKey, 1, ENVELOPE_SPEC.maxWrappedKeyBytes),
    nonce: decodeStrictBase64(input.nonce, ENVELOPE_SPEC.nonceBytes, ENVELOPE_SPEC.nonceBytes),
    tag: decodeStrictBase64(input.tag, ENVELOPE_SPEC.authTagBytes, ENVELOPE_SPEC.authTagBytes),
    ciphertext: decodeStrictBase64(input.ciphertext, 0, ENVELOPE_SPEC.maxPlaintextBytes),
  }
}

/**
 * 使用一次性随机 256 位数据密钥加密凭据明文，并以系统安全存储封装该数据密钥。
 * 绑定信息通过 GCM AAD 参与完整性校验，防止密文被挪用到其他连接或凭据字段。
 * @throws 绑定信息无效、明文超限、非良构字符串或底层系统加密不可用时抛出固定中文错误，不透传敏感细节。
 */
export function sealCredential(
  secret: string,
  binding: CredentialBinding,
  storage: SystemSecretStorage,
): SecretEnvelope {
  const activeProtection = storage.protection ?? ENVELOPE_SPEC.defaultProtection
  assertBindingAndProtection(binding, activeProtection)
  const validSecret =
    typeof secret === 'string' &&
    secret.isWellFormed() &&
    Buffer.byteLength(secret) <= ENVELOPE_SPEC.maxPlaintextBytes
  if (!validSecret) {
    throw new Error('凭据内容无效或超过大小限制。')
  }
  let dataKey: Buffer | undefined
  let plaintext: Buffer | undefined
  try {
    assertStorageAvailable(storage)
    dataKey = randomBytes(ENVELOPE_SPEC.dataKeyBytes)
    plaintext = Buffer.from(secret)
    const wrappedBuffer = storage.encryptString(dataKey.toString('base64'))
    if (!Buffer.isBuffer(wrappedBuffer)) {
      throw new Error('系统加密结果无效。')
    }
    const wrappedKey = wrappedBuffer.toString('base64')
    decodeStrictBase64(wrappedKey, 1, ENVELOPE_SPEC.maxWrappedKeyBytes)
    const nonce = randomBytes(ENVELOPE_SPEC.nonceBytes)
    const cipher = createCipheriv(ENVELOPE_SPEC.algorithm, dataKey, nonce, {
      authTagLength: ENVELOPE_SPEC.authTagBytes,
    })
    cipher.setAAD(serializeEnvelopeAad(binding, activeProtection, wrappedKey))
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return {
      format: ENVELOPE_SPEC.format,
      version: ENVELOPE_SPEC.version,
      protection: activeProtection,
      algorithm: ENVELOPE_SPEC.algorithm,
      wrappedKey,
      nonce: nonce.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
  } catch {
    // 底层异常消息可能附带输入或系统状态，统一折算为固定错误且不挂载 cause。
    throw new Error(SEAL_FAILURE_MESSAGE)
  } finally {
    // JS 字符串及原生加密库内部副本无法彻底擦除，这里尽力清零本层持有的 Buffer。
    wipeBuffers(dataKey, plaintext)
  }
}

/**
 * 校验并解封连接凭据密文信封，仅在版本、编码、身份绑定与 GCM 认证标签全部通过后返回明文。
 * @throws 绑定信息无效、格式/版本不支持、编码非法或认证解密失败时抛出，原持久化记录保持不变。
 */
export function openCredential(
  input: unknown,
  binding: CredentialBinding,
  storage: SystemSecretStorage,
): string {
  const activeProtection = storage.protection ?? ENVELOPE_SPEC.defaultProtection
  assertBindingAndProtection(binding, activeProtection)
  const payload = parseEnvelopePayload(input, activeProtection)
  let dataKey: Buffer | undefined
  let headChunk: Buffer | undefined
  let tailChunk: Buffer | undefined
  let plaintext: Buffer | undefined
  try {
    assertStorageAvailable(storage)
    dataKey = decodeStrictBase64(
      storage.decryptString(payload.wrappedKeyBytes),
      ENVELOPE_SPEC.dataKeyBytes,
      ENVELOPE_SPEC.dataKeyBytes,
    )
    const decipher = createDecipheriv(ENVELOPE_SPEC.algorithm, dataKey, payload.nonce, {
      authTagLength: ENVELOPE_SPEC.authTagBytes,
    })
    decipher.setAAD(serializeEnvelopeAad(binding, activeProtection, payload.wrappedKeyText))
    decipher.setAuthTag(payload.tag)
    headChunk = decipher.update(payload.ciphertext)
    tailChunk = decipher.final()
    // 仅在 decipher.final() 完成 GCM 标签核验后才拼接并解码 UTF-8 明文。
    plaintext = Buffer.concat([headChunk, tailChunk])
    return new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
  } catch {
    throw new Error(OPEN_FAILURE_MESSAGE)
  } finally {
    wipeBuffers(dataKey, headChunk, tailChunk, plaintext)
  }
}
