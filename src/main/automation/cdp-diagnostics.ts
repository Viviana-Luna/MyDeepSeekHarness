/**
 * CDP 诊断采集与跨平台键码解析辅助：在主进程或纯 Node 环境中收集脱敏 Console/Network 环形缓冲，
 * 并提供按键描述符解析、可中断延时与纯 Node PNG 透传缩放器。
 * 订阅传输层事件；调用方必须在生命周期结束时调用返回句柄的 `dispose()` 解除订阅。
 */
import type {
  CdpDiagnosticConsoleEntry,
  CdpDiagnosticNetworkEntry,
  CdpTransport,
  ScaledImageOutput,
} from './cdp-transport.ts'

const RING_CAPACITY = 200
const DEFAULT_READ_LIMIT = 50
const MAX_URL_CHARS = 500
const MAX_TEXT_CHARS = 1000

const SENSITIVE_PARAM_PATTERN =
  /(?:token|access_token|refresh_token|secret|password|passwd|api_key|apikey|key|auth|signature|sig|session|cookie)/iu

const TEXT_REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, '$1 [REDACTED]'],
  [/\b(Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n;]+/giu, '$1: [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, '[REDACTED_JWT]'],
  [/(?:sk|pk|ghp|gho|xoxb)-[A-Za-z0-9_-]{12,}/gu, '[REDACTED_TOKEN]'],
  [
    /\b(password|passwd|secret|token|access_token|refresh_token|api_key|apikey)\s*([=:])\s*([^\s&;,]+)/giu,
    '$1$2[REDACTED]',
  ],
]

const STREAMING_RESOURCE_TYPES = new Set(['EventSource', 'WebSocket'])

class BoundedList<T> {
  private readonly items: T[] = []
  private readonly capacity: number
  private readonly onEvict: ((evicted: T) => void) | undefined

  constructor(capacity: number, onEvict?: (evicted: T) => void) {
    this.capacity = capacity
    this.onEvict = onEvict
  }

  append(item: T): void {
    this.items.push(item)
    if (this.items.length > this.capacity) {
      const evicted = this.items.shift()
      if (evicted !== undefined) this.onEvict?.(evicted)
    }
  }

  tailSnapshot(limit: number): T[] {
    const clamped = Math.max(1, Math.min(this.capacity, limit))
    return this.items.slice(-clamped).map(entry => Object.assign({}, entry))
  }

  clear(): void {
    this.items.length = 0
  }
}

function redactFragment(fragment: string): string {
  if (fragment.length <= 1) return fragment
  const body = fragment.slice(1)
  if (!SENSITIVE_PARAM_PATTERN.test(body)) return fragment
  if (!body.includes('=')) return '#[REDACTED]'
  const params = new URLSearchParams(body)
  for (const key of params.keys()) {
    if (SENSITIVE_PARAM_PATTERN.test(key)) params.set(key, '[REDACTED]')
  }
  return `#${params.toString()}`
}

/** 清除 URL 中的用户凭据，并脱敏查询参数与 Hash 片段中的敏感令牌，避免诊断结果泄露密钥。 */
export function sanitizeDiagnosticUrl(rawUrl: string): string {
  if (!rawUrl) return ''
  try {
    const parsed = new URL(rawUrl)
    parsed.username = ''
    parsed.password = ''
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_PARAM_PATTERN.test(key)) parsed.searchParams.set(key, '[REDACTED]')
    }
    parsed.hash = redactFragment(parsed.hash)
    return parsed.href.slice(0, MAX_URL_CHARS)
  } catch {
    return sanitizeDiagnosticText(rawUrl).slice(0, MAX_URL_CHARS)
  }
}

/** 脱敏页面 Console 与异常文本中的授权头、Cookie、JWT 及常见访问令牌。 */
export function sanitizeDiagnosticText(text: string): string {
  let output = text
  for (const [pattern, replacement] of TEXT_REDACTION_RULES) {
    output = output.replace(pattern, replacement)
  }
  return output.slice(0, MAX_TEXT_CHARS)
}

function stringifyRemoteObject(candidate: unknown): string {
  if (typeof candidate !== 'object' || candidate === null) return ''
  const record = candidate as Record<string, unknown>
  if (typeof record.value === 'string') return record.value
  if (typeof record.value === 'number' || typeof record.value === 'boolean') {
    return String(record.value)
  }
  if (typeof record.description === 'string') return record.description
  if (typeof record.unserializableValue === 'string') return record.unserializableValue
  return typeof record.type === 'string' ? `[${record.type}]` : ''
}

function extractExceptionSummary(params: Record<string, unknown>): string {
  const details = params.exceptionDetails as Record<string, unknown> | undefined
  const exception = details?.exception as Record<string, unknown> | undefined
  if (typeof exception?.description === 'string' && exception.description.length > 0) {
    return exception.description
  }
  if (typeof details?.text === 'string' && details.text.length > 0) {
    return details.text
  }
  return '未捕获页面异常'
}

/** CDP 诊断环形缓冲句柄：提供受限读取、在途请求计数及事件退订清理。 */
export interface CdpDiagnosticsBuffer {
  read(options?: { consoleLimit?: number; networkLimit?: number; clear?: boolean }): {
    console: CdpDiagnosticConsoleEntry[]
    network: CdpDiagnosticNetworkEntry[]
    inFlightRequests: number
  }
  getInFlightCount(): number
  dispose(): void
}

function subscribeConsoleStreams(
  transport: CdpTransport,
  consoleRing: BoundedList<CdpDiagnosticConsoleEntry>,
): Array<() => void> {
  const offConsole = transport.onEvent('Runtime.consoleAPICalled', params => {
    const rawArgs = Array.isArray(params.args) ? params.args : []
    const text = rawArgs.map(stringifyRemoteObject).filter(Boolean).join(' ')
    consoleRing.append({
      level: typeof params.type === 'string' ? params.type : 'log',
      text: sanitizeDiagnosticText(text),
      timestamp: Date.now(),
    })
  })
  const offLog = transport.onEvent('Log.entryAdded', params => {
    const entry = params.entry as Record<string, unknown> | undefined
    if (!entry) return
    const url = typeof entry.url === 'string' ? sanitizeDiagnosticUrl(entry.url) : undefined
    consoleRing.append({
      level: typeof entry.level === 'string' ? entry.level : 'info',
      text: sanitizeDiagnosticText(typeof entry.text === 'string' ? entry.text : ''),
      timestamp: Date.now(),
      ...(url !== undefined ? { url } : {}),
    })
  })
  const offException = transport.onEvent('Runtime.exceptionThrown', params => {
    consoleRing.append({
      level: 'error',
      text: sanitizeDiagnosticText(extractExceptionSummary(params)),
      timestamp: Date.now(),
    })
  })
  return [offConsole, offLog, offException]
}

function subscribeNetworkStreams(
  transport: CdpTransport,
  networkRing: BoundedList<CdpDiagnosticNetworkEntry>,
  index: Map<string, CdpDiagnosticNetworkEntry>,
  inFlight: Set<string>,
): Array<() => void> {
  const offRequest = transport.onEvent('Network.requestWillBeSent', params => {
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    const request = params.request as Record<string, unknown> | undefined
    if (!requestId || !request) return
    const resourceType = typeof params.type === 'string' ? params.type : ''
    // 长连接流式请求不会触发 loadingFinished，排除在在途集合外以防 networkIdle 永远挂起。
    if (!STREAMING_RESOURCE_TYPES.has(resourceType)) {
      inFlight.add(requestId)
    }
    const record: CdpDiagnosticNetworkEntry = {
      requestId,
      method: typeof request.method === 'string' ? request.method : 'GET',
      url: sanitizeDiagnosticUrl(typeof request.url === 'string' ? request.url : ''),
      ...(resourceType ? { resourceType } : {}),
      timestamp: Date.now(),
    }
    index.set(requestId, record)
    networkRing.append(record)
  })
  const offResponse = transport.onEvent('Network.responseReceived', params => {
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    const response = params.response as Record<string, unknown> | undefined
    const target = index.get(requestId)
    if (!target || !response || typeof response.status !== 'number') return
    Object.assign(target, {
      status: response.status,
      ok: response.status >= 200 && response.status < 400,
    })
  })
  const offFinished = transport.onEvent('Network.loadingFinished', params => {
    if (typeof params.requestId === 'string') inFlight.delete(params.requestId)
  })
  const offFailed = transport.onEvent('Network.loadingFailed', params => {
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    inFlight.delete(requestId)
    const target = index.get(requestId)
    if (!target) return
    const errorText = typeof params.errorText === 'string' ? params.errorText : '加载失败'
    Object.assign(target, { ok: false, errorText })
  })
  const offNavigated = transport.onEvent('Page.frameNavigated', params => {
    const frame = params.frame as Record<string, unknown> | undefined
    if (frame && !frame.parentId) inFlight.clear()
  })
  return [offRequest, offResponse, offFinished, offFailed, offNavigated]
}

/** 绑定 CDP 传输层诊断事件，返回有界脱敏环形缓冲区句柄；调用方负责调用 `dispose()` 退订。 */
export function attachCdpDiagnostics(transport: CdpTransport): CdpDiagnosticsBuffer {
  const index = new Map<string, CdpDiagnosticNetworkEntry>()
  const inFlight = new Set<string>()
  const consoleRing = new BoundedList<CdpDiagnosticConsoleEntry>(RING_CAPACITY)
  const networkRing = new BoundedList<CdpDiagnosticNetworkEntry>(RING_CAPACITY, evicted => {
    if (index.get(evicted.requestId) === evicted) {
      index.delete(evicted.requestId)
    }
  })

  const disposers = [
    ...subscribeConsoleStreams(transport, consoleRing),
    ...subscribeNetworkStreams(transport, networkRing, index, inFlight),
  ]

  return {
    read(options) {
      const result = {
        console: consoleRing.tailSnapshot(options?.consoleLimit ?? DEFAULT_READ_LIMIT),
        network: networkRing.tailSnapshot(options?.networkLimit ?? DEFAULT_READ_LIMIT),
        inFlightRequests: inFlight.size,
      }
      if (options?.clear) {
        consoleRing.clear()
        networkRing.clear()
        index.clear()
      }
      return result
    },
    getInFlightCount: () => inFlight.size,
    dispose() {
      for (const unsubscribe of disposers.splice(0)) unsubscribe()
      consoleRing.clear()
      networkRing.clear()
      index.clear()
      inFlight.clear()
    },
  }
}

/** CDP `Input.dispatchKeyEvent` 所需的标准化按键描述。 */
export interface CdpKeyDescriptor {
  readonly key: string
  readonly code: string
  readonly keyCode: number
  readonly text?: string
}

// 使用 Map 存储命名键与修饰键，彻底隔离 Object.prototype 键名（如 constructor / toString）。
const NAMED_KEY_TABLE: ReadonlyMap<string, CdpKeyDescriptor> = new Map([
  ['enter', { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }],
  ['return', { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }],
  ['tab', { key: 'Tab', code: 'Tab', keyCode: 9 }],
  ['escape', { key: 'Escape', code: 'Escape', keyCode: 27 }],
  ['esc', { key: 'Escape', code: 'Escape', keyCode: 27 }],
  ['backspace', { key: 'Backspace', code: 'Backspace', keyCode: 8 }],
  ['delete', { key: 'Delete', code: 'Delete', keyCode: 46 }],
  ['space', { key: ' ', code: 'Space', keyCode: 32, text: ' ' }],
  ['arrowup', { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 }],
  ['arrowdown', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 }],
  ['arrowleft', { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 }],
  ['arrowright', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 }],
  ['home', { key: 'Home', code: 'Home', keyCode: 36 }],
  ['end', { key: 'End', code: 'End', keyCode: 35 }],
  ['pageup', { key: 'PageUp', code: 'PageUp', keyCode: 33 }],
  ['pagedown', { key: 'PageDown', code: 'PageDown', keyCode: 34 }],
])

const MODIFIER_BIT_TABLE: ReadonlyMap<string, number> = new Map([
  ['alt', 1],
  ['option', 1],
  ['ctrl', 2],
  ['control', 2],
  ['meta', 4],
  ['cmd', 4],
  ['command', 4],
  ['shift', 8],
])

function computeModifierMask(tokens: readonly string[]): number {
  let mask = 0
  for (const token of tokens) {
    const bit = MODIFIER_BIT_TABLE.get(token.toLowerCase())
    if (bit !== undefined) mask |= bit
  }
  return mask
}

function buildSingleCharacterDescriptor(char: string, modifierMask: number): CdpKeyDescriptor {
  const upper = char.toUpperCase()
  let code = char
  if (/[A-Z]/u.test(upper)) code = `Key${upper}`
  else if (/[0-9]/u.test(upper)) code = `Digit${upper}`
  const producesText = modifierMask === 0 || modifierMask === 8
  return {
    key: char,
    code,
    keyCode: upper.charCodeAt(0),
    ...(producesText ? { text: char } : {}),
  }
}

/**
 * 将按键名称（可含 `+` 组合前缀）及修饰键列表解析为 CDP 按键描述与位掩码。
 * @throws 无法识别按键名称时抛出错误。
 */
export function resolveCdpKey(
  rawKey: string,
  modifiers: readonly string[] = [],
): { descriptor: CdpKeyDescriptor; modifierMask: number } {
  const segments = rawKey
    .split('+')
    .map(part => part.trim())
    .filter(Boolean)
  const modifierTokens = [...modifiers]
  let primary = rawKey.trim()
  if (segments.length > 1) {
    primary = segments.at(-1) ?? ''
    modifierTokens.push(...segments.slice(0, -1))
  }
  const modifierMask = computeModifierMask(modifierTokens)
  const named = NAMED_KEY_TABLE.get(primary.toLowerCase())
  if (named) return { descriptor: named, modifierMask }
  if (primary.length === 1) {
    return { descriptor: buildSingleCharacterDescriptor(primary, modifierMask), modifierMask }
  }
  throw new Error(`不支持的按键名称：${rawKey}`)
}

/** 可被 `AbortSignal` 立即中断的异步延时等待。 */
export async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  signal?.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('浏览器操作已取消'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const PNG_HEADER_BYTES = [0x89, 0x50, 0x4e, 0x47] as const

/** 纯 Node 或单测环境下的默认透传缩放器：解析 PNG IHDR 宽高，无缩放开销。 */
export function defaultPassthroughScaler(input: Buffer): ScaledImageOutput {
  const isPng = input.byteLength >= 24 && PNG_HEADER_BYTES.every((byte, idx) => input[idx] === byte)
  const width = isPng ? input.readUInt32BE(16) : 1280
  const height = isPng ? input.readUInt32BE(20) : 800
  return { buffer: input, mediaType: 'image/png', width, height }
}
