/**
 * 系统级 Computer Use 安全策略与跨屏坐标换算模块：
 * 运行在 Electron 主进程（纯计算无副作用，不依赖 Electron 或原生句柄，便于纯 Node 单测），
 * 负责 Retina/DPI/负坐标副屏双向映射、单窗口边界守卫、防自锁与敏感应用黑名单、
 * 窗口遮挡与位移补偿、无障碍 `@uN` 控件投影以及系统高危组合键拦截；不持有运行期资源。
 */

/** 逻辑点坐标系下的矩形区域（原点位于主屏左上角，允许副屏负坐标）。 */
export interface LogicalRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** 逻辑显示器拓扑信息。 */
export interface ComputerUseDisplayInfo {
  readonly id: number
  readonly label: string
  readonly bounds: LogicalRect
  readonly scaleFactor: number
  readonly primary: boolean
}

/** 原生可见桌面窗口描述。 */
export interface ComputerUseWindowInfo {
  readonly windowId: number
  readonly pid: number
  readonly appName: string
  readonly bundleId: string
  readonly title: string
  readonly bounds: LogicalRect
  readonly layer: number
  readonly isFrontmost: boolean
}

/** 绑定到某次截图的无障碍可交互控件索引项（`@uN`）。 */
export interface CapturedUiElementRef {
  readonly ref: string
  readonly role: string
  readonly title: string
  readonly value: string
  readonly editable: boolean
  readonly pressable: boolean
  readonly bounds: LogicalRect
  readonly systemCenter: { readonly x: number; readonly y: number }
  readonly imageCenter: { readonly x: number; readonly y: number }
}

/** 单次桌面截帧建立的截图与系统逻辑坐标双向映射上下文。 */
export interface CaptureCoordinateMapping {
  readonly captureId: string
  readonly displayId: number
  readonly scope: 'window' | 'display'
  readonly logicalOrigin: { readonly x: number; readonly y: number }
  readonly logicalSize: { readonly width: number; readonly height: number }
  readonly imageSize: { readonly width: number; readonly height: number }
  readonly scaleX: number
  readonly scaleY: number
  readonly windowClipBounds?: LogicalRect
  readonly capturedWindowBounds?: LogicalRect
  readonly windowId?: number
  readonly windowPid?: number
  readonly windowAppName?: string
  readonly elements?: readonly CapturedUiElementRef[]
  readonly createdAt: number
}

/** 二维点坐标（内部辅助别名）。 */
interface Point2D {
  readonly x: number
  readonly y: number
}

/** 系统高危组合键拦截规则条目。 */
interface ForbiddenComboRule {
  readonly matches: (mods: ReadonlySet<string>, mainKey: string) => boolean
  readonly message: string
}

const SELF_PROCESS_IDENTIFIERS: readonly string[] = ['mydsh', 'mydeepseekharness']
const MIN_INTERSECTION_PX = 8
const DEFAULT_MOUSE_OVERRIDE_THRESHOLD = 160
const DEFAULT_MAX_UI_REFS = 60
const SUMMARY_TITLE_MAX_LEN = 80
const SUMMARY_VALUE_MAX_LEN = 60

const MODIFIER_ALIASES: ReadonlyMap<string, string> = new Map([
  ['cmd', 'meta'],
  ['command', 'meta'],
  ['super', 'meta'],
  ['win', 'meta'],
  ['ctrl', 'control'],
  ['option', 'alt'],
])

const ESCAPE_KEYS = new Set(['escape', 'esc'])
const DELETE_KEYS = new Set(['delete', 'del', 'backspace'])

const FORBIDDEN_KEY_RULES: readonly ForbiddenComboRule[] = [
  {
    matches: (mods, key) => mods.has('control') && mods.has('alt') && DELETE_KEYS.has(key),
    message: 'SECURITY_BLOCK：禁止发送系统安全组合键 Ctrl+Alt+Delete',
  },
  {
    matches: (mods, key) => mods.has('meta') && mods.has('alt') && ESCAPE_KEYS.has(key),
    message: 'SECURITY_BLOCK：禁止发送 macOS 强制退出组合键 Command+Option+Escape',
  },
  {
    matches: (mods, key) => mods.has('meta') && mods.has('control') && key === 'q',
    message: 'SECURITY_BLOCK：禁止发送系统锁屏快捷键 Command+Control+Q',
  },
  {
    matches: (mods, key) =>
      mods.has('meta') &&
      !mods.has('shift') &&
      !mods.has('alt') &&
      !mods.has('control') &&
      key === 'l',
    message: 'SECURITY_BLOCK：禁止发送系统锁屏或地址栏高危快捷键 Meta+L',
  },
  {
    matches: (mods, key) =>
      (mods.has('meta') || mods.has('control')) &&
      mods.has('shift') &&
      (ESCAPE_KEYS.has(key) || key === 'f12'),
    message: 'SECURITY_BLOCK：禁止模拟急停快捷键或任务管理器组合键',
  },
  {
    matches: (mods, key) => mods.has('control') && mods.has('alt') && key === 'power',
    message: 'SECURITY_BLOCK：禁止发送系统电源控制组合键',
  },
]

function pointInsideRectInclusive(rect: LogicalRect, x: number, y: number): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height
}

function clampToIntegerRange(value: number, low: number, high: number): number {
  if (low > high) return value
  return Math.max(low, Math.min(high, value))
}

function normalizeAxRole(rawRole: string): string {
  const stripped = rawRole.replace(/^AX/u, '').toLowerCase()
  return stripped || 'control'
}

/**
 * 判断目标窗口是否属于 MyDSH 自身进程或命中用户配置的敏感应用黑名单。
 * 用于截帧过滤、窗口聚焦与键鼠注入前的防自锁及凭据保护校验。
 */
export function isWindowBlocked(input: {
  window: Pick<ComputerUseWindowInfo, 'pid' | 'appName' | 'bundleId' | 'title'>
  blockedApps: readonly string[]
  selfPid: number
}): { blocked: boolean; reason?: string } {
  const { window: win, blockedApps, selfPid } = input
  if (win.pid === selfPid) {
    return { blocked: true, reason: '防自锁保护：禁止桌面操控点击或输入 MyDSH 自身窗口' }
  }

  const lowerApp = win.appName.toLowerCase()
  const lowerBundle = win.bundleId.toLowerCase()
  for (const selfToken of SELF_PROCESS_IDENTIFIERS) {
    if (lowerApp === selfToken || lowerBundle.includes(selfToken)) {
      return { blocked: true, reason: '防自锁保护：禁止桌面操控访问 MyDSH 自身应用窗口' }
    }
  }

  const combinedMeta = `${lowerApp} ${lowerBundle} ${win.title.toLowerCase()}`
  for (const rule of blockedApps) {
    const pattern = rule.trim().toLowerCase()
    if (pattern && combinedMeta.includes(pattern)) {
      return {
        blocked: true,
        reason: `SECURITY_BLOCK：目标窗口命中受保护敏感应用黑名单（${rule}），已禁止自动操控`,
      }
    }
  }
  return { blocked: false }
}

/**
 * 根据显示器逻辑区域、可选窗口裁剪边界及最终缩放图尺寸构建坐标映射上下文。
 * @throws 当截图尺寸或逻辑区域宽高小于 1 时抛出错误。
 */
export function buildCaptureMapping(input: {
  captureId: string
  displayId: number
  scope: 'window' | 'display'
  displayBounds: LogicalRect
  windowClipBounds?: LogicalRect
  capturedWindowBounds?: LogicalRect
  windowId?: number
  windowPid?: number
  windowAppName?: string
  imageWidth: number
  imageHeight: number
}): CaptureCoordinateMapping {
  if (input.imageWidth < 1 || input.imageHeight < 1) {
    throw new Error('截图尺寸无效，无法建立坐标映射')
  }
  const region = input.windowClipBounds ?? input.displayBounds
  if (region.width < 1 || region.height < 1) {
    throw new Error('目标显示区域逻辑尺寸无效')
  }

  return {
    captureId: input.captureId,
    displayId: input.displayId,
    scope: input.scope,
    logicalOrigin: { x: region.x, y: region.y },
    logicalSize: { width: region.width, height: region.height },
    imageSize: { width: input.imageWidth, height: input.imageHeight },
    scaleX: region.width / input.imageWidth,
    scaleY: region.height / input.imageHeight,
    ...(input.windowClipBounds ? { windowClipBounds: input.windowClipBounds } : {}),
    ...(input.capturedWindowBounds ? { capturedWindowBounds: input.capturedWindowBounds } : {}),
    ...(input.windowId !== undefined ? { windowId: input.windowId } : {}),
    ...(input.windowPid !== undefined ? { windowPid: input.windowPid } : {}),
    ...(input.windowAppName ? { windowAppName: input.windowAppName } : {}),
    createdAt: Date.now(),
  }
}

/** 按 Z 序自顶向下查找覆盖全局逻辑点 `(x, y)` 的最前可见窗口。 */
export function findWindowAtPoint(
  windows: readonly ComputerUseWindowInfo[],
  x: number,
  y: number,
): ComputerUseWindowInfo | undefined {
  return windows.find(win => pointInsideRectInclusive(win.bounds, x, y))
}

/** 判断目标窗口在逻辑坐标 `(x, y)` 处是否正被位于其上方的其他窗口遮挡。 */
export function isPointOccludedByAnotherWindow(
  windows: readonly ComputerUseWindowInfo[],
  targetWindowId: number,
  x: number,
  y: number,
): boolean {
  const topmost = findWindowAtPoint(windows, x, y)
  return topmost !== undefined && topmost.windowId !== targetWindowId
}

/** 目标窗口在截帧后发生整体移动时，按实时原点偏移量平移目标逻辑坐标。 */
export function compensateWindowMovement(
  point: Point2D,
  capturedBounds: LogicalRect | undefined,
  liveBounds: LogicalRect | undefined,
): { x: number; y: number } {
  if (!capturedBounds || !liveBounds) {
    return { x: point.x, y: point.y }
  }
  const offsetX = Math.round(liveBounds.x - capturedBounds.x)
  const offsetY = Math.round(liveBounds.y - capturedBounds.y)
  return { x: point.x + offsetX, y: point.y + offsetY }
}

/**
 * 将原生无障碍树节点投影到截图坐标系并顺序分配 `@u1..@uN` 引用编号，自动剔除截帧区外节点。
 */
export function buildUiElementRefs(
  nodes: readonly {
    role: string
    title: string
    value: string
    editable: boolean
    pressable: boolean
    bounds: LogicalRect
  }[],
  mapping: CaptureCoordinateMapping,
  maxItems = DEFAULT_MAX_UI_REFS,
): CapturedUiElementRef[] {
  const region: LogicalRect = {
    x: mapping.logicalOrigin.x,
    y: mapping.logicalOrigin.y,
    width: mapping.logicalSize.width,
    height: mapping.logicalSize.height,
  }
  const projected: CapturedUiElementRef[] = []

  for (const node of nodes) {
    if (projected.length >= maxItems) break
    const centerX = Math.round(node.bounds.x + node.bounds.width / 2)
    const centerY = Math.round(node.bounds.y + node.bounds.height / 2)
    if (!pointInsideRectInclusive(region, centerX, centerY)) continue

    projected.push({
      ref: `@u${projected.length + 1}`,
      role: normalizeAxRole(node.role),
      title: node.title,
      value: node.value,
      editable: node.editable,
      pressable: node.pressable,
      bounds: node.bounds,
      systemCenter: { x: centerX, y: centerY },
      imageCenter: {
        x: Math.round((centerX - mapping.logicalOrigin.x) / mapping.scaleX),
        y: Math.round((centerY - mapping.logicalOrigin.y) / mapping.scaleY),
      },
    })
  }
  return projected
}

/**
 * 断言全局逻辑坐标仍处于目标矩形边界内，防止窗口缩小或移动后越界点击下方窗口。
 * @throws 超出边界时抛出 `WINDOW_SCOPE_VIOLATION` 错误。
 */
export function assertPointInsideRect(point: Point2D, rect: LogicalRect): void {
  const left = Math.floor(rect.x)
  const right = Math.ceil(rect.x + rect.width)
  const top = Math.floor(rect.y)
  const bottom = Math.ceil(rect.y + rect.height)
  if (point.x < left || point.x > right || point.y < top || point.y > bottom) {
    throw new Error('WINDOW_SCOPE_VIOLATION：目标坐标超出已授权窗口实时边界，已拦截操作')
  }
}

/** 将 `@uN` 控件索引序列化为紧凑多行文本，并对标题和输入值做长度截断以控制模型上下文体积。 */
export function formatUiElementSummary(refs: readonly CapturedUiElementRef[]): string {
  return refs
    .map(item => {
      const safeTitle = item.title.slice(0, SUMMARY_TITLE_MAX_LEN)
      const safeValue = item.value.slice(0, SUMMARY_VALUE_MAX_LEN)
      const titlePart = safeTitle ? ` ${JSON.stringify(safeTitle)}` : ''
      const valuePart = item.editable && safeValue ? ` value=${JSON.stringify(safeValue)}` : ''
      return `${item.ref} [${item.role}]${titlePart}${valuePart} (${item.imageCenter.x}, ${item.imageCenter.y})`
    })
    .join('\n')
}

/**
 * 将截图内的模型坐标 `(imageX, imageY)` 逆映射为系统全局逻辑坐标，并在单窗口作用域下严守边界。
 * @throws 坐标非有限数、超出截图像素范围或越出授权窗口裁剪区时抛出对应错误。
 */
export function mapCapturePointToSystem(
  mapping: CaptureCoordinateMapping,
  imageX: number,
  imageY: number,
): { x: number; y: number } {
  if (!Number.isFinite(imageX) || !Number.isFinite(imageY)) {
    throw new Error('桌面操作坐标必须是有限数字')
  }
  const { width: imgW, height: imgH } = mapping.imageSize
  if (imageX < 0 || imageY < 0 || imageX > imgW || imageY > imgH) {
    throw new Error(
      `COORDINATE_OUT_OF_RANGE：坐标 (${imageX}, ${imageY}) 超出截图尺寸 ${imgW}x${imgH}`,
    )
  }

  let systemX = Math.round(mapping.logicalOrigin.x + imageX * mapping.scaleX)
  let systemY = Math.round(mapping.logicalOrigin.y + imageY * mapping.scaleY)
  if (mapping.scope === 'window' && mapping.windowClipBounds) {
    const clip = mapping.windowClipBounds
    // 原生窗口坐标可能带小数，先向内钳制到合法整数边界，避免贴边坐标因四舍五入误报越界。
    systemX = clampToIntegerRange(systemX, Math.ceil(clip.x), Math.floor(clip.x + clip.width))
    systemY = clampToIntegerRange(systemY, Math.ceil(clip.y), Math.floor(clip.y + clip.height))
    assertPointInsideRect({ x: systemX, y: systemY }, clip)
  }
  return { x: systemX, y: systemY }
}

/** 计算两个逻辑矩形的可见交集；交集宽高任一小于 8 逻辑点时视为无有效交集并返回 `null`。 */
export function intersectRect(a: LogicalRect, b: LogicalRect): LogicalRect | null {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (right - left < MIN_INTERSECTION_PX || bottom - top < MIN_INTERSECTION_PX) {
    return null
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** 检测用户是否在连续 AI 注入操作之间手动移动了鼠标（默认欧氏距离阈值 160 逻辑点）。 */
export function detectUserMouseOverride(
  lastInjected: { x: number; y: number } | null,
  current: { x: number; y: number },
  threshold = DEFAULT_MOUSE_OVERRIDE_THRESHOLD,
): boolean {
  if (!lastInjected) return false
  return Math.hypot(current.x - lastInjected.x, current.y - lastInjected.y) > threshold
}

/**
 * 校验按键或组合键表达式是否安全，禁止模拟系统锁屏、强制退出、任务管理器、电源控制及急停热键。
 * @throws 空按键名或命中高危安全黑名单时抛出 `SECURITY_BLOCK` 错误。
 */
export function assertSystemKeyComboAllowed(
  rawKey: string,
  extraModifiers: readonly string[] = [],
): void {
  const segments = [...extraModifiers, ...rawKey.split('+')]
    .map(part => part.trim().toLowerCase())
    .filter(Boolean)
  if (segments.length === 0) {
    throw new Error('按键名称不能为空')
  }

  const mainKey = segments.at(-1) ?? ''
  const normalizedMods = new Set<string>()
  for (const rawMod of segments.slice(0, -1)) {
    normalizedMods.add(MODIFIER_ALIASES.get(rawMod) ?? rawMod)
  }

  for (const rule of FORBIDDEN_KEY_RULES) {
    if (rule.matches(normalizedMods, mainKey)) {
      throw new Error(rule.message)
    }
  }
}
