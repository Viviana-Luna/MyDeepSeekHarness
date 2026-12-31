/**
 * 统一 CDP 页面操控引擎：内置 `WebContentsView` 与外置 Chromium 浏览器共用本引擎。
 * 负责单飞协议域初始化、主框架导航快照作废、`@eN` 元素索引与脱敏诊断整合；
 * 拥有诊断事件订阅与导航监听，由 `dispose()` 统一释放并关闭传输层。
 */
import { randomUUID } from 'node:crypto'
import {
  attachCdpDiagnostics,
  defaultPassthroughScaler,
  sanitizeDiagnosticUrl,
  type CdpDiagnosticsBuffer,
} from './cdp-diagnostics.ts'
import { dispatchCdpKeyPress } from './cdp-dispatch.ts'
import {
  evaluatePageExpression,
  executeClickAction,
  executeScreenshotAction,
  executeScrollAction,
  executeSelectAction,
  executeTypeAction,
  executeWaitAction,
  type CdpActionContext,
  type IndexedSnapshotElement,
} from './cdp-page-actions.ts'
import {
  buildNumberedSnapshot,
  COLLECT_DOM_SNAPSHOT_SCRIPT,
  detectSensitiveHandoff,
  summarizeAxTreeNodes,
  type RawDomSnapshot,
} from './cdp-snapshot.ts'
import type {
  CdpPageEngine,
  CdpSnapshotResult,
  CdpTransport,
  CdpViewportSize,
  ImageScaler,
} from './cdp-transport.ts'

export type { CdpPageEngine } from './cdp-transport.ts'

const REQUIRED_CDP_DOMAINS = [
  'Page.enable',
  'Runtime.enable',
  'Network.enable',
  'Log.enable',
  'DOM.enable',
  'Accessibility.enable',
] as const

const DEFAULT_SNAPSHOT_MAX_BYTES = 32 * 1024
const AX_TREE_DEPTH = 6

/** 创建 CDP 页面引擎的可注入配置项。 */
export interface CreateCdpPageEngineOptions {
  transport: CdpTransport
  scaler?: ImageScaler
  capturePngOverride?: (options?: { fullPage?: boolean; signal?: AbortSignal }) => Promise<Buffer>
  getUrl?: () => string
  getTitle?: () => string
}

class UnifiedCdpPageEngine implements CdpPageEngine {
  private readonly transport: CdpTransport
  private readonly diagnosticsBuffer: CdpDiagnosticsBuffer
  private readonly scaler: ImageScaler
  private readonly capturePngOverride:
    ((options?: { fullPage?: boolean; signal?: AbortSignal }) => Promise<Buffer>) | undefined
  private readonly getUrl: (() => string) | undefined
  private readonly getTitle: (() => string) | undefined
  private readonly offNavigated: () => void
  private readonly refIndex = new Map<string, IndexedSnapshotElement>()
  private readonly actionContext: CdpActionContext

  private initialized = false
  private initInFlight: Promise<void> | null = null
  private snapshotId: string | null = null
  private lastUrl = ''
  private lastTitle = ''
  private viewport: CdpViewportSize = { width: 1280, height: 800 }

  constructor(options: CreateCdpPageEngineOptions) {
    this.transport = options.transport
    this.diagnosticsBuffer = attachCdpDiagnostics(options.transport)
    this.scaler = options.scaler ?? defaultPassthroughScaler
    this.capturePngOverride = options.capturePngOverride
    this.getUrl = options.getUrl
    this.getTitle = options.getTitle

    this.offNavigated = options.transport.onEvent('Page.frameNavigated', params => {
      const frame = params.frame as Record<string, unknown> | undefined
      if (frame && !frame.parentId) {
        this.invalidateSnapshot()
        if (typeof frame.url === 'string') this.lastUrl = frame.url
      }
    })

    this.actionContext = {
      transport: this.transport,
      scaler: this.scaler,
      ...(this.capturePngOverride ? { capturePngOverride: this.capturePngOverride } : {}),
      ensureReady: signal => this.init(signal),
      lookupElement: (ref, snapshotId) => this.resolveIndexedElement(ref, snapshotId),
      getViewport: () => this.viewport,
      getCurrentUrl: () => this.getUrl?.() || this.lastUrl,
      getCurrentTitle: () => this.getTitle?.() || this.lastTitle,
      getInFlightRequests: () => this.diagnosticsBuffer.getInFlightCount(),
    }
  }

  async init(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (!this.transport.isAlive()) throw new Error('浏览器 CDP 通道已断开')
    if (this.initialized) return
    if (!this.initInFlight) {
      this.initInFlight = this.enableDomains(signal).finally(() => {
        this.initInFlight = null
      })
    }
    await this.initInFlight
  }

  invalidateSnapshot(): void {
    this.snapshotId = null
    this.refIndex.clear()
  }

  async snapshot(options?: {
    maxBytes?: number
    signal?: AbortSignal
  }): Promise<CdpSnapshotResult> {
    await this.init(options?.signal)
    const raw = await evaluatePageExpression<RawDomSnapshot>(
      this.transport,
      COLLECT_DOM_SNAPSHOT_SCRIPT,
      options?.signal,
    )
    if (!raw || typeof raw !== 'object') {
      throw new Error('无法读取当前页面结构，页面可能正在加载或尚未打开网址')
    }
    const axLines = await this.collectAxLandmarks(options?.signal)
    const built = buildNumberedSnapshot(
      raw,
      axLines,
      options?.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES,
    )
    const nextSnapshotId = `snap_${randomUUID().slice(0, 12)}`
    const scrollX = raw.scroll?.x ?? 0
    const scrollY = raw.scroll?.y ?? 0

    this.snapshotId = nextSnapshotId
    this.lastUrl = raw.url || this.getUrl?.() || ''
    this.lastTitle = raw.title || this.getTitle?.() || ''
    this.viewport = raw.viewport
    this.refIndex.clear()
    for (const element of built.elements) {
      this.refIndex.set(element.ref, {
        element,
        pageCenter: { x: element.center.x + scrollX, y: element.center.y + scrollY },
      })
    }

    const handoff = detectSensitiveHandoff({
      url: this.lastUrl,
      title: this.lastTitle,
      bodySnippet: raw.bodySnippet,
      hasCaptcha: raw.signals?.hasCaptcha,
      hasPasswordInput: raw.signals?.hasPasswordInput,
    })
    return {
      snapshotId: nextSnapshotId,
      url: this.lastUrl,
      title: this.lastTitle,
      viewport: raw.viewport,
      elementsCount: built.elements.length,
      truncated: built.truncated,
      tree: built.tree,
      ...(handoff ? { handoff } : {}),
    }
  }

  screenshot(options?: { fullPage?: boolean; maxLongEdge?: number; signal?: AbortSignal }) {
    return executeScreenshotAction(this.actionContext, options)
  }

  click(options: Parameters<CdpPageEngine['click']>[0]) {
    return executeClickAction(this.actionContext, options)
  }

  type(options: Parameters<CdpPageEngine['type']>[0]) {
    return executeTypeAction(this.actionContext, options)
  }

  async pressKey(options: Parameters<CdpPageEngine['pressKey']>[0]) {
    await this.init(options.signal)
    await dispatchCdpKeyPress(this.transport, options.key, options.modifiers, options.signal)
    return { ok: true as const, key: options.key }
  }

  scroll(options: Parameters<CdpPageEngine['scroll']>[0]) {
    return executeScrollAction(this.actionContext, options)
  }

  select(options: Parameters<CdpPageEngine['select']>[0]) {
    return executeSelectAction(this.actionContext, options)
  }

  wait(options: Parameters<CdpPageEngine['wait']>[0]) {
    return executeWaitAction(this.actionContext, options)
  }

  diagnostics(options?: { consoleLimit?: number; networkLimit?: number; clear?: boolean }) {
    const snapshot = this.diagnosticsBuffer.read(options)
    return {
      console: snapshot.console,
      network: snapshot.network,
      url: sanitizeDiagnosticUrl(this.getUrl?.() || this.lastUrl),
    }
  }

  async dispose(): Promise<void> {
    this.offNavigated()
    this.diagnosticsBuffer.dispose()
    this.refIndex.clear()
    await this.transport.close().catch(() => {})
  }

  private async enableDomains(signal?: AbortSignal): Promise<void> {
    await Promise.all(
      REQUIRED_CDP_DOMAINS.map(method =>
        this.transport.sendCommand(method, {}, signal).catch(error => {
          // 非取消且通道仍存活时容忍个别可选协议域缺失，避免低版本或模拟传输初始化失败。
          if (signal?.aborted || !this.transport.isAlive()) throw error
        }),
      ),
    )
    signal?.throwIfAborted()
    if (!this.transport.isAlive()) throw new Error('浏览器 CDP 通道已断开')
    this.initialized = true
  }

  private async collectAxLandmarks(signal?: AbortSignal): Promise<string[]> {
    try {
      const tree = await this.transport.sendCommand<{ nodes?: unknown }>(
        'Accessibility.getFullAXTree',
        { depth: AX_TREE_DEPTH },
        signal,
      )
      return summarizeAxTreeNodes(tree?.nodes)
    } catch {
      return []
    }
  }

  private resolveIndexedElement(ref: string, snapshotId?: string): IndexedSnapshotElement {
    if (this.snapshotId === null) {
      throw new Error('STALE_SNAPSHOT：当前页面尚未建立快照或页面已导航，请先调用 browser_snapshot')
    }
    if (snapshotId && snapshotId !== this.snapshotId) {
      throw new Error(
        'STALE_SNAPSHOT：快照标识已过期，请重新调用 browser_snapshot 获取最新元素编号',
      )
    }
    const normalized = ref.startsWith('@') ? ref : `@${ref}`
    const match = this.refIndex.get(normalized)
    if (!match) {
      throw new Error(`ELEMENT_NOT_FOUND：当前快照中不存在元素 ${normalized}，请重新检查快照`)
    }
    return match
  }
}

/** 创建统一 CDP 页面操控引擎实例，并接管传入传输层的生命周期释放。 */
export function createCdpPageEngine(options: CreateCdpPageEngineOptions): CdpPageEngine {
  return new UnifiedCdpPageEngine(options)
}
