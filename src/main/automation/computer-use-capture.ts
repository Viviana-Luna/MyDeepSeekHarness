/**
 * 桌面 Computer Use 截屏管线、权限检查与剪贴板安全粘贴模块：运行在 Electron 主进程。
 * 负责多显示器枚举与匹配、三级回退截帧（原生独立窗口 → desktopCapturer 窗口 → 整屏裁剪）、
 * 辅助功能/防自锁断言、可取消等待以及带原始剪贴板备份还原的 UTF-8 粘贴；不持有持久资源。
 */
import { clipboard, desktopCapturer, screen, type Display } from 'electron'
import type { AutomationPermissionStatus, AutomationSettings } from '../../shared/automation.ts'
import {
  invokeNativeCaptureWindow,
  invokeNativeKeyTap,
  normalizeNativePointForPlatform,
  normalizeNativeRectForPlatform,
  normalizeNativeWindowsForPlatform,
  toNativePointForPlatform,
} from './computer-use-bridge.ts'
import { resolvePlatformKey, type ComputerUseNativeAddon } from './computer-use-native.ts'
import {
  intersectRect,
  isWindowBlocked,
  type ComputerUseDisplayInfo,
  type ComputerUseWindowInfo,
  type LogicalRect,
} from './computer-use-policy.ts'

export {
  normalizeNativePointForPlatform,
  normalizeNativeRectForPlatform,
  normalizeNativeWindowsForPlatform,
  toNativePointForPlatform,
}

const DEFAULT_CAPTURE_LONG_EDGE = 1280
const MIN_THUMBNAIL_WIDTH = 320
const MIN_THUMBNAIL_HEIGHT = 240
const MIN_VALID_WINDOW_EDGE = 8
const CLIPBOARD_SETTLE_MS = 25
const PASTE_COMMIT_MS = 80
const SUBMIT_ENTER_MS = 45

function detectSupportedPlatform(): AutomationPermissionStatus['platform'] {
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'win32') return 'win32'
  return 'other'
}

/** 汇总当前平台支持度、原生模块加载情况及 macOS/Windows 系统权限状态。 */
export function buildComputerPermissionStatus(
  addon: ComputerUseNativeAddon | null,
): AutomationPermissionStatus {
  const platform = detectSupportedPlatform()
  if (platform === 'other') {
    return {
      platform,
      supported: false,
      nativeLoaded: false,
      accessibility: false,
      screenRecording: false,
      note: '系统级桌面操控仅支持 macOS 与 Windows。',
    }
  }
  if (!addon) {
    return {
      platform,
      supported: true,
      nativeLoaded: false,
      accessibility: false,
      screenRecording: false,
      note: '未加载 lib/main/computer-use.node 原生模块，请重新构建应用。',
    }
  }
  const perms = addon.checkPermissions()
  let note: string | undefined
  if (platform === 'darwin' && (!perms.accessibility || !perms.screenRecording)) {
    note =
      '在 macOS「系统设置 → 隐私与安全性」授予辅助功能与屏幕录制权限后，通常需要重启 MyDSH 才能完全生效。'
  } else if (platform === 'win32' && perms.elevated === false) {
    note = '当前为标准用户权限运行，无法操控以管理员身份提权的窗口。'
  }
  return {
    platform,
    supported: true,
    nativeLoaded: true,
    accessibility: Boolean(perms.accessibility),
    screenRecording: Boolean(perms.screenRecording),
    ...(perms.elevated === undefined ? {} : { elevated: Boolean(perms.elevated) }),
    ...(note ? { note } : {}),
  }
}

function mapElectronDisplay(display: Display, primaryId: number): ComputerUseDisplayInfo {
  return {
    id: display.id,
    label: display.label || `显示器 ${display.id}`,
    bounds: {
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
    },
    scaleFactor: display.scaleFactor || 1,
    primary: display.id === primaryId,
  }
}

/** 枚举当前操作系统全部逻辑显示器及其缩放比例。 */
export function listSystemDisplays(): ComputerUseDisplayInfo[] {
  const primaryId = screen.getPrimaryDisplay().id
  return screen.getAllDisplays().map(item => mapElectronDisplay(item, primaryId))
}

/**
 * 按显式 `displayId`、目标窗口中心所在屏、主屏的优先级挑选目标显示器。
 * @throws 系统没有任何可用显示器时抛出错误。
 */
export function pickTargetDisplay(
  displays: readonly ComputerUseDisplayInfo[],
  displayId: number | undefined,
  windowRect?: LogicalRect,
): ComputerUseDisplayInfo {
  if (displayId !== undefined) {
    const byId = displays.find(item => item.id === displayId)
    if (byId) return byId
  }
  if (windowRect) {
    const cx = windowRect.x + windowRect.width / 2
    const cy = windowRect.y + windowRect.height / 2
    const owner = displays.find(
      item =>
        cx >= item.bounds.x &&
        cx <= item.bounds.x + item.bounds.width &&
        cy >= item.bounds.y &&
        cy <= item.bounds.y + item.bounds.height,
    )
    if (owner) return owner
  }
  const fallback = displays.find(item => item.primary) ?? displays[0]
  if (!fallback) throw new Error('未检测到可用显示器')
  return fallback
}

function calcThumbnailTargetSize(
  bounds: { width: number; height: number },
  scaleFactor: number,
  maxLongEdge?: number,
): { width: number; height: number } {
  const clampedScale = Math.min(2, Math.max(1, scaleFactor))
  let width = Math.max(MIN_THUMBNAIL_WIDTH, Math.round(bounds.width * clampedScale))
  let height = Math.max(MIN_THUMBNAIL_HEIGHT, Math.round(bounds.height * clampedScale))
  if (maxLongEdge !== undefined && Number.isFinite(maxLongEdge) && maxLongEdge > 0) {
    const cap = Math.max(320, Math.min(2048, Math.round(maxLongEdge)))
    const longest = Math.max(width, height)
    if (longest > cap) {
      const ratio = cap / longest
      width = Math.max(1, Math.round(width * ratio))
      height = Math.max(1, Math.round(height * ratio))
    }
  }
  return { width, height }
}

/** 尝试经由 Electron `desktopCapturer` 独立窗口源抓帧，避免被前方 MyDSH 窗口遮挡。 */
export async function captureIndependentWindowThumbnail(
  targetWindow: ComputerUseWindowInfo,
  scaleFactor: number,
  signal: AbortSignal,
  maxLongEdge?: number,
): Promise<Electron.NativeImage | null> {
  if (targetWindow.windowId <= 0) return null
  try {
    const sources = await desktopCapturer.getSources({
      types: ['window'],
      thumbnailSize: calcThumbnailTargetSize(targetWindow.bounds, scaleFactor, maxLongEdge),
    })
    signal.throwIfAborted()
    const idPrefix = `window:${targetWindow.windowId}:`
    const found = sources.find(item => item.id.startsWith(idPrefix))
    if (!found || found.thumbnail.isEmpty()) return null
    return found.thumbnail
  } catch (error) {
    if (signal.aborted) throw error
    return null
  }
}

/**
 * 截取指定逻辑显示器的完整画面；当无需后续裁剪子窗口时直接按 `maxLongEdge` 要求底层缩放。
 * @throws 系统未能返回有效画面时抛出 `SCREEN_CAPTURE_EMPTY` 错误。
 */
export async function captureDisplayThumbnail(
  display: ComputerUseDisplayInfo,
  signal: AbortSignal,
  maxLongEdge?: number,
): Promise<Electron.NativeImage> {
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: calcThumbnailTargetSize(display.bounds, display.scaleFactor, maxLongEdge),
  })
  signal.throwIfAborted()
  const exact = sources.find(item => item.display_id === String(display.id))
  const chosen = exact ?? (sources.length === 1 ? sources[0] : undefined)
  if (!chosen || chosen.thumbnail.isEmpty()) {
    throw new Error('SCREEN_CAPTURE_EMPTY：系统未能返回所选显示器画面，请确认屏幕录制权限已生效')
  }
  return chosen.thumbnail
}

/**
 * 从整屏截图中按窗口与显示器的可见交集裁剪窗口画面（独立窗口通道不可用时的回退路径）。
 * @throws 窗口与显示器无有效交集时抛出错误。
 */
export function cropWindowFromThumbnail(
  thumbnail: Electron.NativeImage,
  displayBounds: LogicalRect,
  windowBounds: LogicalRect,
): { image: Electron.NativeImage; clip: LogicalRect } {
  const clip = intersectRect(displayBounds, windowBounds)
  if (!clip) throw new Error('目标窗口不在所选显示器可见范围内')
  const raw = thumbnail.getSize()
  const ratioX = raw.width / displayBounds.width
  const ratioY = raw.height / displayBounds.height
  const cropX = Math.max(
    0,
    Math.min(raw.width - 1, Math.floor((clip.x - displayBounds.x) * ratioX)),
  )
  const cropY = Math.max(
    0,
    Math.min(raw.height - 1, Math.floor((clip.y - displayBounds.y) * ratioY)),
  )
  const cropWidth = Math.max(1, Math.min(raw.width - cropX, Math.ceil(clip.width * ratioX)))
  const cropHeight = Math.max(1, Math.min(raw.height - cropY, Math.ceil(clip.height * ratioY)))
  return {
    image: thumbnail.crop({ x: cropX, y: cropY, width: cropWidth, height: cropHeight }),
    clip,
  }
}

/**
 * 执行三级回退截帧：有目标窗口时优先原生独立窗口（macOS ScreenCaptureKit / Windows PrintWindow+WIC），
 * 次选 Electron 独立窗口通道，最终回退至整屏捕获并裁剪。
 */
export async function captureTargetImage(input: {
  addon: ComputerUseNativeAddon | null
  display: ComputerUseDisplayInfo
  targetWindow?: ComputerUseWindowInfo
  maxLongEdge?: number
  signal: AbortSignal
}): Promise<{
  image?: Electron.NativeImage
  rawPng?: Buffer
  windowClip?: LogicalRect
  captureMethod: string
}> {
  const { addon, display, targetWindow, maxLongEdge = DEFAULT_CAPTURE_LONG_EDGE, signal } = input
  if (targetWindow) {
    const nativeResult = await invokeNativeCaptureWindow(addon, targetWindow.windowId, maxLongEdge)
    signal.throwIfAborted()
    if (nativeResult && nativeResult.png.byteLength > 0) {
      const normalized = normalizeNativeRectForPlatform(nativeResult.bounds)
      if (normalized.width >= MIN_VALID_WINDOW_EDGE && normalized.height >= MIN_VALID_WINDOW_EDGE) {
        return {
          rawPng: nativeResult.png,
          windowClip: normalized,
          captureMethod: process.platform === 'win32' ? 'win32-printwindow' : 'screencapturekit',
        }
      }
    }
    const independent = await captureIndependentWindowThumbnail(
      targetWindow,
      display.scaleFactor,
      signal,
      maxLongEdge,
    )
    if (independent) {
      return {
        image: independent,
        windowClip: targetWindow.bounds,
        captureMethod: 'desktop-capturer-window',
      }
    }
  }
  const screenImg = await captureDisplayThumbnail(
    display,
    signal,
    targetWindow ? undefined : maxLongEdge,
  )
  if (!targetWindow) {
    return { image: screenImg, captureMethod: 'desktop-capturer-screen' }
  }
  const cropped = cropWindowFromThumbnail(screenImg, display.bounds, targetWindow.bounds)
  return { image: cropped.image, windowClip: cropped.clip, captureMethod: 'screen-crop' }
}

/**
 * 断言原生模块已加载且 macOS 辅助功能权限已授予。
 * @throws 模块缺失或权限未授予时抛出 `NATIVE_UNAVAILABLE` / `PERMISSION_DENIED`。
 */
export function assertAccessibilityReady(
  addon: ComputerUseNativeAddon | null,
): ComputerUseNativeAddon {
  if (!addon) {
    throw new Error('NATIVE_UNAVAILABLE：桌面操控原生模块未加载，当前环境不支持键鼠控制')
  }
  const perms = addon.checkPermissions()
  if (process.platform === 'darwin' && !perms.accessibility) {
    throw new Error(
      'PERMISSION_DENIED：缺少 macOS「辅助功能」权限，请在「设置 → 浏览器与桌面操控」打开系统设置授权并重启 MyDSH',
    )
  }
  return addon
}

/**
 * 断言目标窗口既非 MyDSH 自身也未命中敏感应用黑名单。
 * @throws 命中拦截策略时抛出防自锁或 `SECURITY_BLOCK` 错误。
 */
export function assertWindowAllowed(
  window: ComputerUseWindowInfo,
  settings: AutomationSettings,
  selfPid: number,
): void {
  const verdict = isWindowBlocked({
    window,
    blockedApps: settings.computerUse.blockedApps,
    selfPid,
  })
  if (verdict.blocked) {
    throw new Error(verdict.reason ?? 'SECURITY_BLOCK：目标窗口受保护，禁止操控')
  }
}

/** 支持 `AbortSignal` 立即中断的异步延迟工具，取消时清理定时器避免泄漏。 */
export async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('桌面操作已取消'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function sendCheckedKeyStep(
  addon: ComputerUseNativeAddon,
  step: {
    keyExpr: string
    targetPid: number
    restoreFocus: boolean
    pauseMs: number
    label: string
    signal: AbortSignal
  },
): Promise<void> {
  const { keyCode, modifierMask } = resolvePlatformKey(step.keyExpr)
  const delivered = await invokeNativeKeyTap(addon, {
    keyCode,
    modifierMask,
    targetPid: step.targetPid,
    restoreFocus: step.restoreFocus,
  })
  if (!delivered) {
    throw new Error(`SELF_LOCK_GUARD：目标窗口未能取得前台焦点，已拦截${step.label}`)
  }
  await abortableSleep(step.pauseMs, step.signal)
}

function finalizeClipboardPaste(
  addon: ComputerUseNativeAddon,
  savedClipboard: string,
  dirty: boolean,
): void {
  try {
    addon.releaseAllModifiers()
  } catch {
    // 清理修饰键异常不阻塞还原用户剪贴板。
  }
  if (!dirty) return
  try {
    clipboard.writeText(savedClipboard)
  } catch {
    // 剪贴板还原失败不覆盖原始操作结果或异常。
  }
}

/**
 * 临时备份用户剪贴板、写入待输入 UTF-8 文本并执行粘贴（可选先全选清空及末尾回车提交），
 * 最终在 `finally` 中释放修饰键并恢复用户原剪贴板内容。
 * @throws 任一步按键被原生防自锁门禁拒绝或信号取消时抛出错误。
 */
export async function pasteWithClipboardBackup(input: {
  addon: ComputerUseNativeAddon
  text: string
  clear?: boolean
  submit?: boolean
  targetPid?: number
  restoreFocus?: boolean
  signal: AbortSignal
}): Promise<void> {
  const {
    addon,
    text,
    clear = false,
    submit = false,
    targetPid = 0,
    restoreFocus = false,
    signal,
  } = input
  signal.throwIfAborted()
  const originalClipboard = clipboard.readText()
  const primaryMod = process.platform === 'darwin' ? 'Command' : 'Control'
  let wroteClipboard = false

  try {
    clipboard.writeText(text)
    wroteClipboard = true
    await abortableSleep(CLIPBOARD_SETTLE_MS, signal)

    if (clear) {
      await sendCheckedKeyStep(addon, {
        keyExpr: `${primaryMod}+A`,
        targetPid,
        restoreFocus: false,
        pauseMs: CLIPBOARD_SETTLE_MS,
        label: '全选清空操作',
        signal,
      })
      await sendCheckedKeyStep(addon, {
        keyExpr: 'Backspace',
        targetPid,
        restoreFocus: false,
        pauseMs: CLIPBOARD_SETTLE_MS,
        label: '清空按键',
        signal,
      })
    }

    await sendCheckedKeyStep(addon, {
      keyExpr: `${primaryMod}+V`,
      targetPid,
      restoreFocus: submit ? false : restoreFocus,
      pauseMs: PASTE_COMMIT_MS,
      label: '粘贴（当前仍为 MyDSH）',
      signal,
    })

    if (submit) {
      await sendCheckedKeyStep(addon, {
        keyExpr: 'Enter',
        targetPid,
        restoreFocus,
        pauseMs: SUBMIT_ENTER_MS,
        label: '提交回车',
        signal,
      })
    }
  } finally {
    finalizeClipboardPaste(addon, originalClipboard, wroteClipboard)
  }
}
