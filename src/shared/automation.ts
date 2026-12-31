/**
 * 浏览器自动化与系统级 Computer Use 共享策略契约及边界校验器。
 *
 * 运行在主进程、preload 与 renderer 共享边界，负责定义自动化 IPC 通道、安全默认配置、
 * 全局急停快捷键解析与配置补丁规范化；本模块不持有系统快捷键或子进程资源。
 */
import { isRecord, type UnknownRecord } from './validation.ts'

/** 桌面自动化读写设置、急停、权限检测与状态推送 IPC 通道白名单。 */
export const AUTOMATION_CHANNELS = Object.freeze({
  readSettings: 'dsh-desktop:automation:read-settings',
  updateSettings: 'dsh-desktop:automation:update-settings',
  status: 'dsh-desktop:automation:status',
  stopTakeover: 'dsh-desktop:automation:stop-takeover',
  checkPermissions: 'dsh-desktop:automation:check-permissions',
  openPermissionSettings: 'dsh-desktop:automation:open-permission-settings',
  detectBrowsers: 'dsh-desktop:automation:detect-browsers',
  testExternalBrowser: 'dsh-desktop:automation:test-external-browser',
  stateChanged: 'dsh-desktop:automation:state-changed',
  settingsChanged: 'dsh-desktop:automation:settings-changed',
})

/**
 * 解析当前运行平台对应的全局急停快捷键（Electron accelerator 格式）。
 * Windows 平台改用 `Control+Shift+F12`，避免与系统任务管理器 `Ctrl+Shift+Esc` 冲突。
 */
export function resolveKillSwitchShortcut(
  platform: string = typeof process !== 'undefined' ? process.platform : 'darwin',
): string {
  return platform === 'darwin' ? 'Command+Shift+Escape' : 'Control+Shift+F12'
}

/** 将全局急停快捷键转换为界面展示标签。 */
export function formatKillSwitchLabel(shortcut: string): string {
  if (shortcut === 'Command+Shift+Escape') return '⌘⇧Esc'
  if (shortcut === 'Control+Shift+F12') return 'Ctrl+Shift+F12'
  return shortcut
}

/** 按当前平台解析出的默认全局急停快捷键常量。 */
export const AUTOMATION_KILL_SWITCH_SHORTCUT = resolveKillSwitchShortcut()

/** 默认受保护的敏感桌面应用列表，防止自动输入误操作钥匙串或密码管理器。 */
export const DEFAULT_BLOCKED_APPS: readonly string[] = Object.freeze([
  'Keychain Access',
  '钥匙串访问',
  'SecurityAgent',
  'CoreServicesUIAgent',
  '1Password',
  'Bitwarden',
  'KeePassXC',
  'LastPass',
  'Dashlane',
  'CredentialUIBroker',
])

/** 自动化策略文件格式版本号。 */
export const AUTOMATION_SETTINGS_VERSION = 1 as const

/** 内置浏览器自动化策略配置。 */
export interface EmbeddedBrowserAutomationSettings {
  enabled: boolean
  allowLocalhostWithoutConfirm: boolean
  allowedOrigins: string[]
  blockedOrigins: string[]
}

/** 外置浏览器（CDP）自动化策略配置。 */
export interface ExternalBrowserAutomationSettings {
  enabled: boolean
  mode: 'managed' | 'attached'
  executablePath: string | null
  attachPort: number | null
  allowedOrigins: string[]
}

/** 系统级桌面操控（Computer Use）策略配置。 */
export interface ComputerUseSettings {
  enabled: boolean
  scope: 'window' | 'display'
  maxImageLongEdge: number
  confirmEveryAction: boolean
  blockedApps: string[]
}

/** 持久化在 `~/.mydsh/config/automation.json` 中的完整自动化策略配置。 */
export interface AutomationSettings {
  version: typeof AUTOMATION_SETTINGS_VERSION
  embeddedBrowser: EmbeddedBrowserAutomationSettings
  externalBrowser: ExternalBrowserAutomationSettings
  computerUse: ComputerUseSettings
  warning?: string
}

/** 用于局部更新自动化策略的补丁结构。 */
export interface AutomationSettingsPatch {
  embeddedBrowser?: Partial<EmbeddedBrowserAutomationSettings>
  externalBrowser?: Partial<ExternalBrowserAutomationSettings>
  computerUse?: Partial<ComputerUseSettings>
}

/** 操作系统级桌面操控权限检测状态。 */
export interface AutomationPermissionStatus {
  platform: 'darwin' | 'win32' | 'other'
  supported: boolean
  nativeLoaded: boolean
  accessibility: boolean
  screenRecording: boolean
  elevated?: boolean
  note?: string
}

/** 自动发现的本机 Chromium 内核外置浏览器条目。 */
export interface AutomationDetectedBrowser {
  id: string
  name: string
  executablePath: string
}

/** 当前自动化接管运行态快照，用于顶部状态条与悬浮急停控件同步展示。 */
export interface AutomationTakeoverState {
  active: boolean
  kind: 'embedded-browser' | 'external-browser' | 'computer-use' | null
  sessionId: string | null
  targetLabel: string | null
  stepCount: number
  killSwitchShortcut: string
  lastStoppedReason: string | null
}

/** renderer 查询桌面自动化运行总状态时的完整响应结构。 */
export interface AutomationRuntimeStatus {
  settings: AutomationSettings
  takeover: AutomationTakeoverState
  permissions: AutomationPermissionStatus
  externalConnected: boolean
  externalTargetLabel: string | null
}

const MAX_RULE_ENTRIES = 100
const MAX_ORIGIN_LENGTH = 256
const MAX_APP_NAME_LENGTH = 128
const MAX_EXECUTABLE_PATH_LENGTH = 1_024
const MIN_DEBUG_PORT = 1_024
const MAX_DEBUG_PORT = 65_535
const MIN_IMAGE_LONG_EDGE = 640
const MAX_IMAGE_LONG_EDGE = 2_048

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'version',
  'embeddedBrowser',
  'externalBrowser',
  'computerUse',
])
const EMBEDDED_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'allowLocalhostWithoutConfirm',
  'allowedOrigins',
  'blockedOrigins',
])
const EXTERNAL_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'mode',
  'executablePath',
  'attachPort',
  'allowedOrigins',
])
const COMPUTER_USE_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'scope',
  'maxImageLongEdge',
  'confirmEveryAction',
  'blockedApps',
])
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function containsControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

function assertOnlyAllowedKeys(
  record: UnknownRecord,
  allowedKeys: ReadonlySet<string>,
  errorMessage: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) throw new Error(errorMessage)
  }
}

function resolveBooleanField(value: unknown, fallback: boolean, errorMessage: string): boolean {
  const candidate = value === undefined ? fallback : value
  if (typeof candidate !== 'boolean') throw new Error(errorMessage)
  return candidate
}

/** 生成所有自动化通道默认关闭的安全策略模板。 */
export function createDefaultAutomationSettings(): AutomationSettings {
  return {
    version: AUTOMATION_SETTINGS_VERSION,
    embeddedBrowser: {
      enabled: false,
      allowLocalhostWithoutConfirm: true,
      allowedOrigins: [],
      blockedOrigins: [],
    },
    externalBrowser: {
      enabled: false,
      mode: 'managed',
      executablePath: null,
      attachPort: 9222,
      allowedOrigins: [],
    },
    computerUse: {
      enabled: false,
      scope: 'window',
      maxImageLongEdge: 1280,
      confirmEveryAction: false,
      blockedApps: [...DEFAULT_BLOCKED_APPS],
    },
  }
}

/** 生成空闲状态的自动化接管快照。 */
export function createIdleTakeoverState(): AutomationTakeoverState {
  return {
    active: false,
    kind: null,
    sessionId: null,
    targetLabel: null,
    stepCount: 0,
    killSwitchShortcut: AUTOMATION_KILL_SWITCH_SHORTCUT,
    lastStoppedReason: null,
  }
}

/** 深拷贝自动化策略配置，避免不同消费者共享可变数组引用。 */
export function cloneAutomationSettings(settings: AutomationSettings): AutomationSettings {
  return {
    version: AUTOMATION_SETTINGS_VERSION,
    embeddedBrowser: {
      ...settings.embeddedBrowser,
      allowedOrigins: [...settings.embeddedBrowser.allowedOrigins],
      blockedOrigins: [...settings.embeddedBrowser.blockedOrigins],
    },
    externalBrowser: {
      ...settings.externalBrowser,
      allowedOrigins: [...settings.externalBrowser.allowedOrigins],
    },
    computerUse: {
      ...settings.computerUse,
      blockedApps: [...settings.computerUse.blockedApps],
    },
    ...(settings.warning === undefined ? {} : { warning: settings.warning }),
  }
}

/**
 * 校验并标准化单条 HTTP/HTTPS Origin 规则（剥离路径、查询串并拒绝内嵌凭据）。
 * @throws 规则为空、含控制字符、无法解析为 URL 或不是无凭据 HTTP(S) 地址时抛出中文错误。
 */
export function normalizeOriginRule(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw.length > MAX_ORIGIN_LENGTH ||
    containsControlCharacters(raw)
  ) {
    throw new Error('域名规则格式无效，请填写如 https://example.com 或 http://localhost:3000')
  }
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`无法解析域名规则「${trimmed}」，请包含 http:// 或 https:// 协议头`)
  }
  const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
  if (!isHttp || parsed.username !== '' || parsed.password !== '') {
    throw new Error('域名规则仅支持不含账号密码的 http:// 或 https:// 地址')
  }
  return parsed.origin.toLowerCase()
}

function normalizeOriginList(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_RULE_ENTRIES) {
    throw new Error(`${label}必须是列表且最多 100 条`)
  }
  const deduped = new Set<string>()
  for (const entry of raw) {
    deduped.add(normalizeOriginRule(entry))
  }
  return [...deduped]
}

function normalizeBlockedApps(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_RULE_ENTRIES) {
    throw new Error('屏蔽应用列表必须是数组且最多 100 条')
  }
  const result: string[] = []
  const seenLower = new Set<string>()
  for (const entry of raw) {
    if (
      typeof entry !== 'string' ||
      entry.trim().length === 0 ||
      entry.length > MAX_APP_NAME_LENGTH ||
      containsControlCharacters(entry)
    ) {
      throw new Error('屏蔽应用名称无效或包含控制字符')
    }
    const trimmed = entry.trim()
    const key = trimmed.toLowerCase()
    if (!seenLower.has(key)) {
      seenLower.add(key)
      result.push(trimmed)
    }
  }
  return result
}

function normalizeEmbeddedSettings(
  raw: unknown,
  fallback: EmbeddedBrowserAutomationSettings,
): EmbeddedBrowserAutomationSettings {
  if (raw === undefined) {
    return {
      ...fallback,
      allowedOrigins: [...fallback.allowedOrigins],
      blockedOrigins: [...fallback.blockedOrigins],
    }
  }
  if (!isRecord(raw)) throw new Error('内置浏览器配置必须是对象')
  assertOnlyAllowedKeys(raw, EMBEDDED_KEYS, '内置浏览器配置包含未知字段')
  return {
    enabled: resolveBooleanField(raw.enabled, fallback.enabled, '内置浏览器开关必须是布尔值'),
    allowLocalhostWithoutConfirm: resolveBooleanField(
      raw.allowLocalhostWithoutConfirm,
      fallback.allowLocalhostWithoutConfirm,
      '内置浏览器开关必须是布尔值',
    ),
    allowedOrigins:
      raw.allowedOrigins === undefined
        ? [...fallback.allowedOrigins]
        : normalizeOriginList(raw.allowedOrigins, '内置浏览器允许域名'),
    blockedOrigins:
      raw.blockedOrigins === undefined
        ? [...fallback.blockedOrigins]
        : normalizeOriginList(raw.blockedOrigins, '内置浏览器禁止域名'),
  }
}

function resolveExternalExecutablePath(raw: unknown, fallback: string | null): string | null {
  const candidate = raw === undefined ? fallback : raw
  if (candidate === null) return null
  if (
    typeof candidate !== 'string' ||
    candidate.trim().length === 0 ||
    candidate.length > MAX_EXECUTABLE_PATH_LENGTH ||
    containsControlCharacters(candidate)
  ) {
    throw new Error('外置浏览器可执行路径无效')
  }
  return candidate.trim()
}

function resolveAttachPort(raw: unknown, fallback: number | null): number | null {
  const candidate = raw === undefined ? fallback : raw
  if (candidate === null) return null
  if (
    typeof candidate !== 'number' ||
    !Number.isInteger(candidate) ||
    candidate < MIN_DEBUG_PORT ||
    candidate > MAX_DEBUG_PORT
  ) {
    throw new Error('外置浏览器调试端口必须是 1024 至 65535 之间的整数')
  }
  return candidate
}

function normalizeExternalSettings(
  raw: unknown,
  fallback: ExternalBrowserAutomationSettings,
): ExternalBrowserAutomationSettings {
  if (raw === undefined) {
    return { ...fallback, allowedOrigins: [...fallback.allowedOrigins] }
  }
  if (!isRecord(raw)) throw new Error('外置浏览器配置必须是对象')
  assertOnlyAllowedKeys(raw, EXTERNAL_KEYS, '外置浏览器配置包含未知字段')
  const mode = raw.mode === undefined ? fallback.mode : raw.mode
  if (mode !== 'managed' && mode !== 'attached') {
    throw new Error('外置浏览器模式无效')
  }
  return {
    enabled: resolveBooleanField(raw.enabled, fallback.enabled, '外置浏览器开关必须是布尔值'),
    mode,
    executablePath: resolveExternalExecutablePath(raw.executablePath, fallback.executablePath),
    attachPort: resolveAttachPort(raw.attachPort, fallback.attachPort),
    allowedOrigins:
      raw.allowedOrigins === undefined
        ? [...fallback.allowedOrigins]
        : normalizeOriginList(raw.allowedOrigins, '外置浏览器允许域名'),
  }
}

function normalizeComputerUseSettings(
  raw: unknown,
  fallback: ComputerUseSettings,
): ComputerUseSettings {
  if (raw === undefined) {
    return { ...fallback, blockedApps: [...fallback.blockedApps] }
  }
  if (!isRecord(raw)) throw new Error('桌面操控配置必须是对象')
  assertOnlyAllowedKeys(raw, COMPUTER_USE_KEYS, '桌面操控配置包含未知字段')
  const scope = raw.scope === undefined ? fallback.scope : raw.scope
  if (scope !== 'window' && scope !== 'display') {
    throw new Error('桌面操控作用域无效')
  }
  const maxLongEdge =
    raw.maxImageLongEdge === undefined ? fallback.maxImageLongEdge : raw.maxImageLongEdge
  if (
    typeof maxLongEdge !== 'number' ||
    !Number.isInteger(maxLongEdge) ||
    maxLongEdge < MIN_IMAGE_LONG_EDGE ||
    maxLongEdge > MAX_IMAGE_LONG_EDGE
  ) {
    throw new Error('截图最大长边必须是 640 至 2048 之间的整数')
  }
  return {
    enabled: resolveBooleanField(raw.enabled, fallback.enabled, '桌面操控开关必须是布尔值'),
    scope,
    maxImageLongEdge: maxLongEdge,
    confirmEveryAction: resolveBooleanField(
      raw.confirmEveryAction,
      fallback.confirmEveryAction,
      '桌面操控开关必须是布尔值',
    ),
    blockedApps:
      raw.blockedApps === undefined
        ? [...fallback.blockedApps]
        : normalizeBlockedApps(raw.blockedApps),
  }
}

/**
 * 严格校验并将输入对象与基准策略合并为受信任的完整自动化配置。
 * @throws 顶级或子段包含未知键、版本不兼容或任意字段越界时抛出中文错误。
 */
export function normalizeAutomationSettings(
  input: unknown,
  base: AutomationSettings = createDefaultAutomationSettings(),
): AutomationSettings {
  if (!isRecord(input)) throw new Error('自动化配置必须是对象')
  assertOnlyAllowedKeys(input, TOP_LEVEL_KEYS, '自动化配置包含未知顶级字段')
  if (input.version !== undefined && input.version !== AUTOMATION_SETTINGS_VERSION) {
    throw new Error('不支持的自动化配置版本')
  }
  return {
    version: AUTOMATION_SETTINGS_VERSION,
    embeddedBrowser: normalizeEmbeddedSettings(input.embeddedBrowser, base.embeddedBrowser),
    externalBrowser: normalizeExternalSettings(input.externalBrowser, base.externalBrowser),
    computerUse: normalizeComputerUseSettings(input.computerUse, base.computerUse),
  }
}

/** 判断 URL 是否指向本机环回主机（localhost / 127.0.0.1 / ::1）且使用 HTTP/HTTPS 协议。 */
export function isLocalhostOrigin(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}
