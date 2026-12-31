/**
 * ACP 会话级 Turbo 自动放行策略：挑选最合适的自动批准权限选项，并在开启 Turbo 时
 * 将外部 ACP 引擎尽量切换至最宽松的非只读执行模式。
 * 无状态纯计算模块，可同时运行在后台 Runtime 与单元测试中。
 */
import type { AcpOptionItem, AcpPermissionOption } from '../types.d.ts'

const DENY_TOKENS = ['reject', 'deny', 'cancel', 'forbid', 'refuse']
const TURBO_MODE_PRIORITY = [
  'turbo',
  'bypass_permissions',
  'full_access',
  'auto',
  'accept_edits',
  'auto_edit',
  'code',
]
const RESTRICTIVE_MODES = new Set(['plan', 'read_only', 'architect'])
const FALLBACK_EXECUTION_MODES = ['default', 'ask', 'standard']

function normalizeKey(raw: string): string {
  return raw
    .trim()
    .replace(/([a-z])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .replace(/[\s-]+/gu, '_')
}

function isDenyOption(option: AcpPermissionOption): boolean {
  const kind = normalizeKey(option.kind)
  const id = normalizeKey(option.optionId)
  return DENY_TOKENS.some(token => kind.includes(token) || id.includes(token))
}

/**
 * 为处于 Turbo 模式的 ACP 会话自动挑选最合适的放行选项。
 * 优先选择单次放行（`allow_once`），避免中途关闭 Turbo 后外部引擎继续静默记忆“始终允许”；
 * 找不到任何明确放行选项时返回 `null`，由调用方回退至人工确认卡。
 */
export function pickAutoApproveOption(
  options: readonly AcpPermissionOption[],
): AcpPermissionOption | null {
  const safeOptions = options.filter(option => !isDenyOption(option))
  const exactOnce = safeOptions.find(option => normalizeKey(option.kind) === 'allow_once')
  if (exactOnce) return exactOnce
  const anyAllowKind = safeOptions.find(option => normalizeKey(option.kind).includes('allow'))
  if (anyAllowKind) return anyAllowKind
  const anyAllowId = safeOptions.find(option => normalizeKey(option.optionId).includes('allow'))
  return anyAllowId ?? null
}

function findModeByKeys(
  modes: readonly AcpOptionItem[],
  candidates: readonly string[],
): AcpOptionItem | undefined {
  for (const key of candidates) {
    const matched = modes.find(
      mode => normalizeKey(mode.id) === key || normalizeKey(mode.name) === key,
    )
    if (matched) return matched
  }
  return undefined
}

/**
 * 计算开启 Turbo 模式时应当同步切换的外部 ACP 执行模式标识。
 * 若引擎本身支持宽松模式（如 `auto` / `accept_edits`）则切过去以减少不必要询问；
 * 若当前处于只读/计划类模式则退出到默认执行模式；无需切换时返回 `null`。
 */
export function pickTurboTargetMode(
  modes: readonly AcpOptionItem[],
  currentModeId: string | null,
): string | null {
  if (modes.length === 0) return null
  const preferred = findModeByKeys(modes, TURBO_MODE_PRIORITY)
  if (preferred) {
    return preferred.id === currentModeId ? null : preferred.id
  }
  const current = modes.find(mode => mode.id === currentModeId)
  const currentKey = current ? normalizeKey(current.id) : ''
  const currentNameKey = current ? normalizeKey(current.name) : ''
  if (!RESTRICTIVE_MODES.has(currentKey) && !RESTRICTIVE_MODES.has(currentNameKey)) {
    return null
  }
  const fallback = findModeByKeys(modes, FALLBACK_EXECUTION_MODES)
  if (fallback && fallback.id !== currentModeId) return fallback.id
  const firstNonRestrictive = modes.find(
    mode =>
      !RESTRICTIVE_MODES.has(normalizeKey(mode.id)) &&
      !RESTRICTIVE_MODES.has(normalizeKey(mode.name)),
  )
  return firstNonRestrictive && firstNonRestrictive.id !== currentModeId
    ? firstNonRestrictive.id
    : null
}
