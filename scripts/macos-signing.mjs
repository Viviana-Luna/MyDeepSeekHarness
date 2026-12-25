/**
 * macOS 代码签名辅助模块：解析本地或 CI 传入的签名环境变量、校验代码签名身份，
 * 并生成最终外层 `codesign` 参数与非 ad-hoc 指定代码要求（Designated Requirement）校验结果。
 * 兼容默认 ad-hoc、固定自签名证书与正式 Apple Developer ID 证书，不修改系统或用户钥匙串。
 */
import { execFileSync } from 'node:child_process'

const APPLE_ISSUED_PREFIXES = [
  'Developer ID Application:',
  '3rd Party Mac Developer Application:',
  'Apple Development:',
  'Mac Developer:',
]

const IDENTITY_LINE_PATTERN = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(?:\s+\(([^)]+)\))?\s*$/u

/**
 * 去除首尾空白；为空字符串时返回 `undefined`。
 * @param {string | undefined} value 原始环境变量值。
 * @returns {string | undefined}
 */
function normalizeOptionalEnv(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * 判断证书通用名是否属于 Apple 签发的官方开发或分发证书。
 * @param {string} name 证书名称。
 * @returns {boolean}
 */
export function isAppleIssuedIdentityName(name) {
  return APPLE_ISSUED_PREFIXES.some(prefix => name.startsWith(prefix))
}

/**
 * 解析 `security find-identity -p codesigning` 输出，按 SHA-1 指纹去重并保留状态标记。
 * 遇到 `Valid identities only` 段落后即停止，避免有效证书被重复统计。
 * @param {string} output `security find-identity` 标准输出。
 * @returns {Array<{ hash: string; name: string; status?: string }>}
 */
export function parseCodesigningIdentities(output) {
  const seenHashes = new Set()
  const identities = []
  for (const line of String(output ?? '').split(/\r?\n/u)) {
    if (line.trim() === 'Valid identities only') break
    const match = IDENTITY_LINE_PATTERN.exec(line)
    if (!match) continue
    const hash = match[1].toUpperCase()
    if (seenHashes.has(hash)) continue
    seenHashes.add(hash)
    identities.push({
      hash,
      name: match[2],
      ...(match[3] === undefined ? {} : { status: match[3] }),
    })
  }
  return identities
}

/**
 * 按 SHA-1 指纹或完整证书名称从候选列表中选中唯一可用的代码签名身份。
 * 允许自签名证书携带 `CSSMERR_TP_NOT_TRUSTED`；拒绝已过期、已吊销或重名冲突的身份。
 * @param {Array<{ hash: string; name: string; status?: string }>} identities 候选身份列表。
 * @param {string} query 用户指定的证书名称或 40 位十六进制 SHA-1 指纹。
 * @returns {{ hash: string; name: string; status?: string }}
 * @throws 未找到匹配身份、存在多张同名证书或证书已过期/吊销时抛出错误。
 */
export function selectSigningIdentity(identities, query) {
  const normalizedQuery = query.trim()
  const upperQuery = normalizedQuery.toUpperCase()
  const hashMatches = identities.filter(item => item.hash.toUpperCase() === upperQuery)
  const matches =
    hashMatches.length > 0 ? hashMatches : identities.filter(item => item.name === normalizedQuery)
  if (matches.length === 0) {
    throw new Error(
      `在钥匙串中找不到匹配的代码签名证书：${normalizedQuery}。请确认证书已导入且包含代码签名私钥。`,
    )
  }
  if (matches.length > 1) {
    throw new Error(
      `钥匙串中存在多张名为「${normalizedQuery}」的代码签名证书，请改用 40 位 SHA-1 指纹指定唯一证书。`,
    )
  }
  const chosen = matches[0]
  if (chosen.status !== undefined && /(?:EXPIRED|REVOKED)/iu.test(chosen.status)) {
    throw new Error(`代码签名证书不可用（${chosen.status}）：${chosen.name}`)
  }
  return chosen
}

/**
 * 解析代码签名时间戳参数：Apple 官方证书默认启用 Apple TSA，自签名证书默认关闭（`none`）。
 * 显式传入 `MYDSH_SIGN_TIMESTAMP` 时，支持 `none`、`default` 或自定义 `http(s)://` 地址。
 * @param {string | undefined} rawTimestamp 原始时间戳配置。
 * @param {string} identityName 解析出的证书名称。
 * @returns {string | undefined} 返回 `undefined` 表示启用 `codesign --timestamp` 默认服务器。
 * @throws 时间戳配置既非 `none`、`default` 也不是有效 HTTP(S) URL 时抛出错误。
 */
export function resolveSigningTimestamp(rawTimestamp, identityName) {
  const normalized = normalizeOptionalEnv(rawTimestamp)
  if (normalized === undefined) {
    return isAppleIssuedIdentityName(identityName) ? undefined : 'none'
  }
  if (normalized === 'default') return undefined
  if (normalized === 'none') return 'none'
  if (/^https?:\/\/\S+$/iu.test(normalized)) return normalized
  throw new Error(
    `MYDSH_SIGN_TIMESTAMP 无效（${normalized}），仅支持 none、default 或 http(s):// 时间戳服务地址。`,
  )
}

/**
 * 调用 macOS `security find-identity -p codesigning` 读取代码签名身份列表（不带 `-v` 以兼容自签名证书）。
 * @param {string | undefined} keychain 可选钥匙串路径。
 * @returns {Array<{ hash: string; name: string; status?: string }>}
 */
function readKeychainIdentities(keychain) {
  const args = ['find-identity', '-p', 'codesigning']
  if (keychain !== undefined) args.push(keychain)
  const output = execFileSync('/usr/bin/security', args, { encoding: 'utf8' })
  return parseCodesigningIdentities(output)
}

/**
 * 从环境变量解析 macOS 签名配置；未提供 `MYDSH_SIGN_IDENTITY` 时返回 `undefined` 表示沿用 ad-hoc 签名。
 * @param {Record<string, string | undefined>} [env] 环境变量对象，默认使用 `process.env`。
 * @param {(keychain?: string) => Array<{ hash: string; name: string; status?: string }>} [findIdentities]
 * 可选身份查询函数（便于单元测试注入）。
 * @returns {{ identity: string; name: string; keychain?: string; timestamp?: string; mode: 'developer-id' | 'self-signed' } | undefined}
 */
export function resolveMacSigningConfig(
  env = process.env,
  findIdentities = readKeychainIdentities,
) {
  const rawIdentity = normalizeOptionalEnv(env.MYDSH_SIGN_IDENTITY)
  if (rawIdentity === undefined) return undefined
  const keychain = normalizeOptionalEnv(env.MYDSH_SIGN_KEYCHAIN)
  const identities = findIdentities(keychain)
  const chosen = selectSigningIdentity(identities, rawIdentity)
  const timestamp = resolveSigningTimestamp(env.MYDSH_SIGN_TIMESTAMP, chosen.name)
  const mode = isAppleIssuedIdentityName(chosen.name) ? 'developer-id' : 'self-signed'
  return {
    identity: chosen.hash,
    name: chosen.name,
    ...(keychain === undefined ? {} : { keychain }),
    ...(timestamp === undefined ? {} : { timestamp }),
    mode,
  }
}

/**
 * 构造外层 `.app` 重封签名时传给 `/usr/bin/codesign` 的参数列表。
 * @param {{ applicationPath: string; entitlementsPath: string; signingConfig?: { identity: string; keychain?: string; timestamp?: string } }} options 参数选项。
 * @returns {string[]}
 */
export function buildFinalCodesignArgs(options) {
  const { applicationPath, entitlementsPath, signingConfig } = options
  if (signingConfig === undefined) {
    return ['--force', '--sign', '-', applicationPath]
  }
  const args = ['--force', '--sign', signingConfig.identity]
  if (signingConfig.keychain !== undefined) {
    args.push('--keychain', signingConfig.keychain)
  }
  args.push('--options', 'runtime', '--entitlements', entitlementsPath)
  if (signingConfig.timestamp !== undefined) {
    args.push(`--timestamp=${signingConfig.timestamp}`)
  } else {
    args.push('--timestamp')
  }
  args.push(applicationPath)
  return args
}

/**
 * 校验 `codesign -dv --verbose=4 -r -` 合并输出是否具备稳定的非 ad-hoc 指定代码要求（DR）。
 * 用于确认启用正式或自签名证书后，应用未静默退化为绑定构建哈希的 `cdhash` 要求。
 * @param {string} codesignOutput `codesign -dv --verbose=4 -r -` 的标准输出与错误输出合并文本。
 * @param {string} expectedBundleId 期望的 CFBundleIdentifier。
 * @returns {{ ok: boolean; reason?: string; designatedRequirement?: string; authority?: string }}
 */
export function inspectAppSignatureRequirement(codesignOutput, expectedBundleId) {
  const text = String(codesignOutput ?? '')
  if (/^Signature=adhoc$/mu.test(text)) {
    return { ok: false, reason: '应用仍为 ad-hoc 签名，未绑定固定代码签名证书' }
  }
  const authorityMatch = /^Authority=(.+)$/mu.exec(text)
  const drMatch = /^(?:#\s*)?designated\s*=>\s*(.+)$/mu.exec(text)
  const designatedRequirement = drMatch?.[1]?.trim()
  if (!designatedRequirement) {
    return { ok: false, reason: '无法从代码签名中读取 Designated Requirement' }
  }
  if (/^cdhash\b/iu.test(designatedRequirement)) {
    return {
      ok: false,
      reason: 'Designated Requirement 仍绑定单次构建 cdhash，升级后会导致 macOS 权限失效',
      designatedRequirement,
    }
  }
  if (!designatedRequirement.includes(`identifier "${expectedBundleId}"`)) {
    return {
      ok: false,
      reason: `Designated Requirement 未绑定预期的 Bundle ID（${expectedBundleId}）`,
      designatedRequirement,
    }
  }
  if (
    !designatedRequirement.includes('certificate leaf') &&
    !designatedRequirement.includes('anchor apple generic')
  ) {
    return {
      ok: false,
      reason: 'Designated Requirement 缺少证书锚点（certificate leaf 或 anchor apple generic）',
      designatedRequirement,
    }
  }
  return {
    ok: true,
    designatedRequirement,
    ...(authorityMatch?.[1] ? { authority: authorityMatch[1].trim() } : {}),
  }
}
