/**
 * SSH 模型访问策略与路径边界校验：运行在后台 Runtime，负责策略规范化、POSIX 路径白名单判定与会话提权合并。
 * 纯逻辑模块，不持有网络连接或敏感凭据，所有路径比较严格按远端 POSIX 绝对路径语义执行。
 */
import { posix } from 'node:path'
import type { SshAgentAccess, SshAgentAccessMode } from '../types.d.ts'

/** 当前会话内临时批准的 SSH 权限提升；仅存于内存，不改写持久化连接配置。 */
export interface SshPermissionElevation {
  mode?: SshAgentAccessMode
  allowSudo?: boolean
}

const VALID_MODES = new Set<SshAgentAccessMode>(['readonly', 'standard', 'full'])
const ALLOWED_POLICY_KEYS = new Set(['enabled', 'mode', 'allowSudo', 'allowedPaths'])
const MAX_REMOTE_PATH_LENGTH = 1_024
const MAX_ALLOWED_PATH_LENGTH = 512
const MAX_ALLOWED_PATH_COUNT = 50

const MODE_ORDER: Readonly<Record<SshAgentAccessMode, number>> = Object.freeze({
  readonly: 0,
  standard: 1,
  full: 2,
})

const MODE_DISPLAY_NAMES: Readonly<Record<SshAgentAccessMode, string>> = Object.freeze({
  readonly: '只读',
  standard: '常规运维',
  full: '完整访问',
})

function isPlainObject(value: unknown): value is Record<string, unknown> {
  // 独立工作区包有单独编译入口，无法直接引用 src/shared/validation.ts，因此在边界保留最小判别。
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function containsControlChar(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** 判断当前操作系统平台是否开放 MyDSH SSH 连接与工具能力（仅支持 macOS 与 Windows）。 */
export function isSupportedSshPlatform(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32'
}

/** 返回默认 SSH 模型访问策略：默认关闭，开启后初始为只读且不允许 sudo。 */
export function createDefaultSshAgentAccess(): SshAgentAccess {
  return {
    enabled: false,
    mode: 'readonly',
    allowSudo: false,
    allowedPaths: [],
  }
}

/**
 * 校验并规范化远端 POSIX 绝对路径（去除末尾多余斜杠并折叠 `.` / `..`）。
 * @throws 非字符串、空串、含控制字符、超过 1024 字符或不以 `/` 开头时抛出。
 */
export function normalizeRemotePosixPath(value: unknown, label = '远端路径'): string {
  if (typeof value !== 'string') throw new Error(`${label}必须是字符串`)
  if (value.length === 0 || value.length > MAX_REMOTE_PATH_LENGTH || containsControlChar(value)) {
    throw new Error(`${label}格式无效或超过 1024 字符上限`)
  }
  if (!value.startsWith('/')) {
    throw new Error(`${label}必须是绝对 POSIX 路径（以 / 开头），不支持相对路径或 ~`)
  }
  const normalized = posix.normalize(value)
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
}

function normalizeAllowedPathList(rawPaths: unknown): string[] {
  if (!Array.isArray(rawPaths) || rawPaths.length > MAX_ALLOWED_PATH_COUNT) {
    throw new Error('允许访问路径必须是列表且最多 50 条')
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of rawPaths) {
    if (typeof item !== 'string' || item !== item.trim() || item.length > MAX_ALLOWED_PATH_LENGTH) {
      throw new Error('允许访问路径不能含首尾空白或超过 512 字符')
    }
    const canonical = normalizeRemotePosixPath(item, '允许访问路径')
    if (seen.has(canonical)) throw new Error(`允许访问路径存在重复项：${canonical}`)
    seen.add(canonical)
    result.push(canonical)
  }
  return result
}

/**
 * 校验并规范化 SSH 连接保存的模型访问策略；未提供时回退至 `fallback` 或默认关闭策略。
 * @throws 策略结构异常、含未知键、档位不合法或目录列表越限时抛出。
 */
export function normalizeSshAgentAccess(value: unknown, fallback?: SshAgentAccess): SshAgentAccess {
  if (value === undefined) {
    const base = fallback ?? createDefaultSshAgentAccess()
    return { ...base, allowedPaths: [...base.allowedPaths] }
  }
  if (!isPlainObject(value)) throw new Error('SSH 模型访问策略格式无效')
  if (Object.keys(value).some(key => !ALLOWED_POLICY_KEYS.has(key))) {
    throw new Error('SSH 模型访问策略包含未知字段')
  }
  if (typeof value.enabled !== 'boolean') throw new Error('SSH 模型访问开关必须是布尔值')
  if (typeof value.mode !== 'string' || !VALID_MODES.has(value.mode as SshAgentAccessMode)) {
    throw new Error('SSH 模型访问档位无效，仅支持 readonly、standard 或 full')
  }
  if (typeof value.allowSudo !== 'boolean') throw new Error('SSH sudo 提权开关必须是布尔值')
  return {
    enabled: value.enabled,
    mode: value.mode as SshAgentAccessMode,
    allowSudo: value.allowSudo,
    allowedPaths: normalizeAllowedPathList(value.allowedPaths),
  }
}

/** 获取 SSH 权限档位对应的中文展示标签。 */
export function sshModeLabel(mode: SshAgentAccessMode): string {
  return MODE_DISPLAY_NAMES[mode]
}

/** 判断规范化后的远端绝对路径是否落入目录白名单内；白名单为空时默认放行全部路径。 */
export function isPathWithinAllowed(
  resolvedPath: string,
  allowedPaths: readonly string[],
): boolean {
  if (allowedPaths.length === 0) return true
  const target = normalizeRemotePosixPath(resolvedPath, '远端路径')
  return allowedPaths.some(allowed => {
    const root = normalizeRemotePosixPath(allowed, '允许访问路径')
    if (root === '/') return true
    return target === root || target.startsWith(`${root}/`)
  })
}

/**
 * 断言远端真实路径符合当前连接的目录白名单约束。
 * @throws 路径超出允许访问列表时抛出带 `PERMISSION_DENIED` 前缀的错误。
 */
export function assertRemotePathAllowed(
  resolvedPath: string,
  allowedPaths: readonly string[],
  label = '目标路径',
): void {
  if (!isPathWithinAllowed(resolvedPath, allowedPaths)) {
    throw new Error(
      `PERMISSION_DENIED：${label} ${resolvedPath} 不在当前连接允许访问的路径范围内（允许：${allowedPaths.join('、')}）`,
    )
  }
}

/** 返回档位对应的权限级别序数，用于比较是否需要临时提权。 */
export function sshModeRank(mode: SshAgentAccessMode): number {
  return MODE_ORDER[mode]
}

/** 计算基础档位与会话临时提权叠加后的有效最高档位。 */
export function effectiveSshMode(
  baseMode: SshAgentAccessMode,
  elevation?: SshPermissionElevation,
): SshAgentAccessMode {
  if (!elevation?.mode) return baseMode
  return MODE_ORDER[elevation.mode] > MODE_ORDER[baseMode] ? elevation.mode : baseMode
}

/** 计算基础配置与会话临时提权合并后是否允许进入 sudo 单次确认流程。 */
export function effectiveAllowSudo(
  baseAllowSudo: boolean,
  elevation?: SshPermissionElevation,
): boolean {
  return baseAllowSudo || Boolean(elevation?.allowSudo)
}

/** 合并两份 SSH 会话临时提权，取更高档位并保留已获得的 sudo 放行状态。 */
export function mergeSshElevations(
  left: SshPermissionElevation | undefined,
  right: SshPermissionElevation | undefined,
): SshPermissionElevation | undefined {
  if (!left) return right ? { ...right } : undefined
  if (!right) return { ...left }
  let mergedMode = left.mode ?? right.mode
  if (left.mode && right.mode) {
    mergedMode = MODE_ORDER[right.mode] > MODE_ORDER[left.mode] ? right.mode : left.mode
  }
  const allowSudo = Boolean(left.allowSudo || right.allowSudo)
  return {
    ...(mergedMode ? { mode: mergedMode } : {}),
    ...(allowSudo ? { allowSudo: true } : {}),
  }
}

/** 生成用于 `ssh_connections_list` 输出的脱敏模型访问策略摘要。 */
export function summarizeSshAgentAccess(access: SshAgentAccess): {
  enabled: boolean
  mode: SshAgentAccessMode
  allow_sudo: boolean
  allowed_paths: string[]
} {
  return {
    enabled: access.enabled,
    mode: access.mode,
    allow_sudo: access.allowSudo,
    allowed_paths: [...access.allowedPaths],
  }
}

/** 生成当前会话临时提权摘要，供模型与审计日志查看当前已提权范围。 */
export function summarizeSshElevation(
  elevation: SshPermissionElevation | undefined,
): { mode?: SshAgentAccessMode; allow_sudo?: true } | null {
  if (!elevation || (!elevation.mode && !elevation.allowSudo)) return null
  return {
    ...(elevation.mode ? { mode: elevation.mode } : {}),
    ...(elevation.allowSudo ? { allow_sudo: true } : {}),
  }
}
