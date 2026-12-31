/**
 * 统一 CDP 传输层与页面引擎共享契约：供内置浏览器驱动与外置浏览器驱动共用同一套类型边界。
 * 纯类型定义模块，不依赖 Electron 或网络实现，不持有运行期资源。
 */

/** 统一 Chrome DevTools Protocol 传输通道抽象。 */
export interface CdpTransport {
  sendCommand<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T>
  onEvent(method: string, listener: (params: Record<string, unknown>) => void): () => void
  close(): Promise<void>
  isAlive(): boolean
}

/** 遇到验证码挑战、支付结算或密码认证等敏感页面时返回的人工接管信号。 */
export interface CdpHandoffInfo {
  readonly required: true
  readonly category: 'captcha' | 'payment' | 'auth'
  readonly reason: string
  readonly url: string
}

/** 二维平面坐标点（CSS 逻辑像素）。 */
export interface CdpPoint {
  readonly x: number
  readonly y: number
}

/** 矩形包围盒（CSS 逻辑像素）。 */
export interface CdpRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** 页面视口逻辑尺寸。 */
export interface CdpViewportSize {
  readonly width: number
  readonly height: number
}

/** 结构化快照中的单个可见交互元素描述。 */
export interface CdpSnapshotElement {
  readonly ref: string
  readonly role: string
  readonly tag: string
  readonly name: string
  readonly value?: string
  readonly placeholder?: string
  readonly href?: string
  readonly inputType?: string
  readonly disabled?: boolean
  readonly checked?: boolean
  readonly inViewport: boolean
  readonly rect: CdpRect
  readonly center: CdpPoint
  readonly axNodeId?: string
  readonly selectorHint?: string
}

/** 页面结构化快照输出，包含 `@eN` 元素树、视口信息与可选敏感接管提示。 */
export interface CdpSnapshotResult {
  readonly snapshotId: string
  readonly url: string
  readonly title: string
  readonly viewport: CdpViewportSize
  readonly elementsCount: number
  readonly truncated: boolean
  readonly tree: string
  readonly handoff?: CdpHandoffInfo
}

/** 主进程完成尺寸与体积约束后的页面截图载荷。 */
export interface CdpScreenshotResult {
  readonly base64: string
  readonly mediaType: 'image/png' | 'image/jpeg'
  readonly width: number
  readonly height: number
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly bytes: number
  readonly url: string
  readonly title: string
}

/** 脱敏后的单条页面 Console 诊断日志。 */
export interface CdpDiagnosticConsoleEntry {
  readonly level: string
  readonly text: string
  readonly timestamp: number
  readonly url?: string
}

/** 脱敏后的单条页面网络请求诊断记录（不包含 Cookie 或授权头）。 */
export interface CdpDiagnosticNetworkEntry {
  readonly requestId: string
  readonly method: string
  readonly url: string
  readonly resourceType?: string
  readonly status?: number
  readonly ok?: boolean
  readonly errorText?: string
  readonly timestamp: number
}

/** 截图缩放回调输出结构。 */
export interface ScaledImageOutput {
  buffer: Buffer
  mediaType: 'image/png' | 'image/jpeg'
  width: number
  height: number
}

/** 图像缩放回调签名，主进程注入 Electron `nativeImage` 实现，纯 Node 单测可替换为轻量实现。 */
export type ImageScaler = (input: Buffer, maxLongEdge: number) => ScaledImageOutput

/** 页面点击参数。 */
export interface CdpClickOptions {
  ref?: string
  snapshotId?: string
  x?: number
  y?: number
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
  signal?: AbortSignal
}

/** 页面文本输入参数。 */
export interface CdpTypeOptions {
  ref?: string
  snapshotId?: string
  text: string
  clear?: boolean
  submit?: boolean
  signal?: AbortSignal
}

/** 页面组合按键参数。 */
export interface CdpPressKeyOptions {
  key: string
  modifiers?: string[]
  signal?: AbortSignal
}

/** 页面滚轮滚动参数。 */
export interface CdpScrollOptions {
  deltaX?: number
  deltaY?: number
  x?: number
  y?: number
  ref?: string
  snapshotId?: string
  signal?: AbortSignal
}

/** 下拉选择框选项切换参数。 */
export interface CdpSelectOptions {
  ref: string
  snapshotId?: string
  value?: string
  label?: string
  signal?: AbortSignal
}

/** 页面条件等待参数。 */
export interface CdpWaitOptions {
  timeoutMs?: number
  text?: string
  selector?: string
  networkIdle?: boolean
  signal?: AbortSignal
}

/** 统一 CDP 页面操控引擎公开接口，由内置与外置浏览器驱动共同消费。 */
export interface CdpPageEngine {
  init(signal?: AbortSignal): Promise<void>
  invalidateSnapshot(): void
  snapshot(options?: { maxBytes?: number; signal?: AbortSignal }): Promise<CdpSnapshotResult>
  screenshot(options?: {
    fullPage?: boolean
    maxLongEdge?: number
    signal?: AbortSignal
  }): Promise<CdpScreenshotResult>
  click(options: CdpClickOptions): Promise<{
    ok: boolean
    x: number
    y: number
    handoff?: CdpHandoffInfo
  }>
  type(options: CdpTypeOptions): Promise<{
    ok: boolean
    typedLength: number
    handoff?: CdpHandoffInfo
  }>
  pressKey(options: CdpPressKeyOptions): Promise<{ ok: true; key: string }>
  scroll(options: CdpScrollOptions): Promise<{ ok: true }>
  select(
    options: CdpSelectOptions,
  ): Promise<{ ok: true; selectedValue: string; selectedLabel: string }>
  wait(options: CdpWaitOptions): Promise<{ ok: true; waitedMs: number; condition: string }>
  diagnostics(options?: { consoleLimit?: number; networkLimit?: number; clear?: boolean }): {
    console: CdpDiagnosticConsoleEntry[]
    network: CdpDiagnosticNetworkEntry[]
    url: string
  }
  dispose(): Promise<void>
}
