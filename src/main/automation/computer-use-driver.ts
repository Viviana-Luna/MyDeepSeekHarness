/**
 * 主进程系统级 Computer Use 驱动：运行在 Electron 主进程，经由 `automation-system.ts` 响应后台 Runtime 调用。
 * 统筹权限探测、串行任务调度、屏幕/去阴影窗口并行截帧与无障碍 `@uN` 控件映射、鼠标漂移防抢夺以及急停输入释放；
 * 拥有模拟 AI 光标覆盖层与历史截帧映射缓存，退出时由 `dispose()` 统一清理并释放修饰键。
 */
import { randomUUID } from 'node:crypto'
import type { AutomationPermissionStatus, AutomationSettings } from '../../shared/automation.ts'
import { readOptionalNumber, readOptionalString } from './cdp-dispatch.ts'
import {
  executeClickAction,
  executeDragAction,
  executeKeyAction,
  executeScrollAction,
  executeTypeAction,
  type ActionRuntimeContext,
} from './computer-use-actions.ts'
import { invokeNativeUiTree } from './computer-use-bridge.ts'
import {
  assertAccessibilityReady,
  assertWindowAllowed,
  buildComputerPermissionStatus,
  captureTargetImage,
  listSystemDisplays,
  normalizeNativePointForPlatform,
  pickTargetDisplay,
} from './computer-use-capture.ts'
import {
  loadComputerUseNativeAddon,
  openSystemPermissionSettings,
  type ComputerUseNativeAddon,
} from './computer-use-native.ts'
import {
  buildCaptureMapping,
  buildUiElementRefs,
  detectUserMouseOverride,
  findWindowAtPoint,
  formatUiElementSummary,
  isPointOccludedByAnotherWindow,
  isWindowBlocked,
  type CaptureCoordinateMapping,
  type CapturedUiElementRef,
  type ComputerUseWindowInfo,
} from './computer-use-policy.ts'
import {
  AbortableSerialQueue,
  CaptureRegistry,
  listNormalizedWindows,
  resolveExplicitTargetWindow,
  resolveKeyboardTarget,
  resolvePointerTarget,
  resolveRawPointerCoordinates,
  shouldUseMacBackground,
} from './computer-use-targets.ts'
import { scaleImageWithNativeImage, scaleNativeImage } from './image-scaler.ts'
import {
  createVirtualCursorOverlay,
  type VirtualCursorOverlayController,
} from './virtual-cursor-overlay.ts'

const MAX_REPORTED_WINDOWS = 40

/** 桌面 Computer Use 主进程驱动公开契约。 */
export interface ComputerUseDriver {
  checkPermissions(): Promise<AutomationPermissionStatus>
  openPermissionSettings(kind: 'accessibility' | 'screen-recording'): Promise<boolean>
  releaseInputs(): void
  call(
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown>
  dispose(): Promise<void>
}

function scaleCapturedOutput(
  captured: Awaited<ReturnType<typeof captureTargetImage>>,
  maxLongEdge: number,
): ReturnType<typeof scaleImageWithNativeImage> {
  if (captured.rawPng && captured.rawPng.byteLength > 0) {
    return scaleImageWithNativeImage(captured.rawPng, maxLongEdge)
  }
  if (captured.image && !captured.image.isEmpty()) {
    return scaleNativeImage(captured.image, maxLongEdge)
  }
  throw new Error('SCREEN_CAPTURE_EMPTY：截图缓冲为空，请重试')
}

function formatScreenshotPayload(input: {
  captureId: string
  displayId: number
  captureMethod: string
  scaled: ReturnType<typeof scaleImageWithNativeImage>
  mapping: CaptureCoordinateMapping
  elements: readonly CapturedUiElementRef[]
  targetWindow?: ComputerUseWindowInfo
}) {
  const { captureId, displayId, captureMethod, scaled, mapping, elements, targetWindow } = input
  return {
    captureId,
    base64: scaled.buffer.toString('base64'),
    mediaType: scaled.mediaType,
    width: scaled.width,
    height: scaled.height,
    bytes: scaled.buffer.byteLength,
    displayId,
    scope: mapping.scope,
    captureMethod,
    logicalOrigin: mapping.logicalOrigin,
    logicalSize: mapping.logicalSize,
    elementsCount: elements.length,
    ...(elements.length > 0 ? { elementsSummary: formatUiElementSummary(elements) } : {}),
    ...(targetWindow
      ? {
          window: {
            windowId: targetWindow.windowId,
            pid: targetWindow.pid,
            appName: targetWindow.appName,
            title: targetWindow.title,
          },
        }
      : {}),
  }
}

class DesktopComputerUseDriver implements ComputerUseDriver {
  private readonly addon: ComputerUseNativeAddon | null
  private readonly selfPid: number
  private readonly headless: boolean
  private readonly cursorOverlay: VirtualCursorOverlayController
  private readonly captures = new CaptureRegistry()
  private readonly queue = new AbortableSerialQueue()
  private readonly actionCtx: ActionRuntimeContext
  private activeTargetWindow: ComputerUseWindowInfo | null = null
  private disposed = false

  constructor(options?: {
    addon?: ComputerUseNativeAddon | null
    selfPid?: number
    headless?: boolean
    cursorOverlay?: VirtualCursorOverlayController
  }) {
    this.headless = options?.headless ?? options?.addon !== undefined
    this.addon = options?.addon === undefined ? loadComputerUseNativeAddon() : options.addon
    this.selfPid = options?.selfPid ?? process.pid
    this.cursorOverlay =
      options?.cursorOverlay ?? createVirtualCursorOverlay({ headless: this.headless })
    this.actionCtx = {
      headless: this.headless,
      cursorOverlay: this.cursorOverlay,
      lastInjectedCursor: null,
      lastVirtualPoint: null,
      resolveMapping: captureId => this.captures.resolve(captureId),
      lookupRef: (mapping, rawRef) => this.captures.lookupRef(mapping, rawRef),
    }
  }

  checkPermissions = async (): Promise<AutomationPermissionStatus> =>
    buildComputerPermissionStatus(this.addon)

  openPermissionSettings = (kind: 'accessibility' | 'screen-recording'): Promise<boolean> =>
    openSystemPermissionSettings(kind)

  releaseInputs = (): void => {
    this.cursorOverlay.hide()
    this.safeReleaseModifiers()
  }

  call = async (
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown> => {
    if (this.disposed) throw new Error('桌面操控驱动已释放')
    signal.throwIfAborted()
    // 状态查询绕过动作串行队列，避免被正在执行的截帧或输入操作阻塞。
    if (action === 'status') return this.handleStatus(settings)
    return this.queue.run(
      signal,
      () => this.disposed,
      () => this.dispatchSerializedAction(action, payload, signal, settings),
    )
  }

  dispose = async (): Promise<void> => {
    this.disposed = true
    this.captures.clear()
    this.activeTargetWindow = null
    this.actionCtx.lastInjectedCursor = null
    this.actionCtx.lastVirtualPoint = null
    this.cursorOverlay.dispose()
    this.safeReleaseModifiers()
  }

  private safeReleaseModifiers(): void {
    try {
      this.addon?.releaseAllModifiers()
    } catch {
      // 急停或退出清理期间忽略原生修饰键释放异常。
    }
  }

  private dispatchSerializedAction(
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown> {
    if (action === 'screenshot') return this.handleScreenshot(payload, signal, settings)
    if (action === 'focus_window') return Promise.resolve(this.handleFocusWindow(payload, settings))
    if (action === 'click' || action === 'drag' || action === 'scroll') {
      return this.handlePointerAction({ action, payload, signal, settings })
    }
    if (action === 'type' || action === 'key') {
      return this.handleKeyboardAction({ action, payload, signal, settings })
    }
    throw new Error(`不支持的桌面操控动作：${action}`)
  }

  private handleStatus(settings: AutomationSettings) {
    const permissions = buildComputerPermissionStatus(this.addon)
    const displays = listSystemDisplays()
    const visibleWindows = listNormalizedWindows(this.addon)
      .filter(
        win =>
          !isWindowBlocked({
            window: win,
            blockedApps: settings.computerUse.blockedApps,
            selfPid: this.selfPid,
          }).blocked,
      )
      .slice(0, MAX_REPORTED_WINDOWS)
    return {
      permissions,
      backgroundControlSupported: process.platform === 'darwin',
      uiTreeSupported: process.platform === 'darwin' && typeof this.addon?.getUiTree === 'function',
      scope: settings.computerUse.scope,
      confirmEveryAction: settings.computerUse.confirmEveryAction,
      maxImageLongEdge: settings.computerUse.maxImageLongEdge,
      displays,
      windows: visibleWindows,
    }
  }

  private handleFocusWindow(payload: Record<string, unknown>, settings: AutomationSettings) {
    const addon = assertAccessibilityReady(this.addon)
    const target = resolveExplicitTargetWindow({
      addon,
      payload,
      settings,
      selfPid: this.selfPid,
    })
    if (!target) throw new Error('切换焦点需要提供有效的 windowId 或 pid')
    const ok = addon.focusWindow(target.pid, target.windowId)
    this.activeTargetWindow = target
    this.actionCtx.lastInjectedCursor = null
    return { ok, window: target }
  }

  private async handleScreenshot(
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ) {
    signal.throwIfAborted()
    const perms = buildComputerPermissionStatus(this.addon)
    if (process.platform === 'darwin' && perms.nativeLoaded && !perms.screenRecording) {
      throw new Error(
        'PERMISSION_DENIED：缺少 macOS「屏幕录制」权限，请在「设置 → 浏览器与桌面操控」打开系统设置授权并重启 MyDSH',
      )
    }
    const targetWindow = resolveExplicitTargetWindow({
      addon: this.addon,
      payload,
      settings,
      selfPid: this.selfPid,
    })
    if (!targetWindow && settings.computerUse.scope === 'window') {
      throw new Error('当前桌面操控范围为「仅单窗口」，请先指定目标 window_id 或 pid 后再截图')
    }
    const display = pickTargetDisplay(
      listSystemDisplays(),
      readOptionalNumber(payload, 'displayId'),
      targetWindow?.bounds,
    )

    this.cursorOverlay.setCaptureHidden(true)
    let captured: Awaited<ReturnType<typeof captureTargetImage>>
    let rawNodes: Awaited<ReturnType<typeof invokeNativeUiTree>>
    try {
      // 截帧与无障碍控件遍历在原生异步线程并行执行，降低单步延迟并避免阻塞 Electron 主线程。
      ;[captured, rawNodes] = await Promise.all([
        captureTargetImage({
          addon: this.addon,
          display,
          ...(targetWindow ? { targetWindow } : {}),
          maxLongEdge: settings.computerUse.maxImageLongEdge,
          signal,
        }),
        invokeNativeUiTree(this.addon, targetWindow),
      ])
    } finally {
      this.cursorOverlay.setCaptureHidden(false)
    }
    signal.throwIfAborted()

    const scaled = scaleCapturedOutput(captured, settings.computerUse.maxImageLongEdge)
    const captureId = `cap_${randomUUID().slice(0, 12)}`
    const baseMapping = buildCaptureMapping({
      captureId,
      displayId: display.id,
      scope: captured.windowClip ? 'window' : 'display',
      displayBounds: display.bounds,
      ...(captured.windowClip ? { windowClipBounds: captured.windowClip } : {}),
      ...(targetWindow
        ? {
            capturedWindowBounds: targetWindow.bounds,
            windowId: targetWindow.windowId,
            windowPid: targetWindow.pid,
            windowAppName: targetWindow.appName,
          }
        : {}),
      imageWidth: scaled.width,
      imageHeight: scaled.height,
    })
    const elements = rawNodes.length > 0 ? buildUiElementRefs(rawNodes, baseMapping) : []
    const mapping: CaptureCoordinateMapping =
      elements.length > 0 ? { ...baseMapping, elements } : baseMapping
    this.captures.record(mapping)
    if (targetWindow) this.activeTargetWindow = targetWindow

    return formatScreenshotPayload({
      captureId,
      displayId: display.id,
      captureMethod: captured.captureMethod,
      scaled,
      mapping,
      elements,
      ...(targetWindow ? { targetWindow } : {}),
    })
  }

  private async handlePointerAction(input: {
    action: 'click' | 'drag' | 'scroll'
    payload: Record<string, unknown>
    signal: AbortSignal
    settings: AutomationSettings
  }) {
    const { action, payload, signal, settings } = input
    const addon = assertAccessibilityReady(this.addon)
    const mapping = this.captures.resolve(readOptionalString(payload, 'captureId'))
    const rawPoint = resolveRawPointerCoordinates({
      action,
      mapping,
      payload,
      lookupRef: (map, ref) => this.captures.lookupRef(map, ref),
    })
    const { windows, targetWindow, point } = resolvePointerTarget({
      addon,
      mapping,
      rawPoint,
      settings,
      selfPid: this.selfPid,
    })
    const occluded =
      targetWindow !== undefined &&
      isPointOccludedByAnotherWindow(windows, targetWindow.windowId, point.x, point.y)
    const background = shouldUseMacBackground(targetWindow, occluded)

    if (!background && payload.ignoreMouseDrift !== true) {
      const liveCursor = normalizeNativePointForPlatform(addon.getCursorPosition())
      if (detectUserMouseOverride(this.actionCtx.lastInjectedCursor, liveCursor)) {
        this.actionCtx.lastInjectedCursor = null
        return {
          ok: false,
          userOverrideDetected: true,
          reason: '检测到您刚刚手动移动了鼠标，已自动暂停本次桌面点击以防抢夺控制权。',
        }
      }
    }

    let outcome: unknown
    if (action === 'click') {
      outcome = await executeClickAction(this.actionCtx, {
        addon,
        point,
        payload,
        ...(targetWindow ? { targetWindow } : {}),
        background,
        signal,
      })
    } else if (action === 'drag') {
      outcome = await executeDragAction(this.actionCtx, {
        addon,
        mapping,
        point,
        payload,
        ...(targetWindow ? { targetWindow } : {}),
        background,
        validateEndPoint: endPt => {
          const hit = findWindowAtPoint(windows, endPt.x, endPt.y)
          if (hit) assertWindowAllowed(hit, settings, this.selfPid)
        },
        signal,
      })
    } else {
      outcome = await executeScrollAction(this.actionCtx, {
        addon,
        windows,
        point,
        payload,
        ...(targetWindow ? { targetWindow } : {}),
        background,
        signal,
      })
    }
    // 仅在动作完全通过校验并执行成功后更新活动目标，避免被拦截操作污染后续键盘路由。
    if (targetWindow) this.activeTargetWindow = targetWindow
    return outcome
  }

  private async handleKeyboardAction(input: {
    action: 'type' | 'key'
    payload: Record<string, unknown>
    signal: AbortSignal
    settings: AutomationSettings
  }) {
    const { action, payload, signal, settings } = input
    const addon = assertAccessibilityReady(this.addon)
    const targetWindow = resolveKeyboardTarget({
      addon,
      payload,
      settings,
      selfPid: this.selfPid,
      activeTarget: this.activeTargetWindow,
      latestCapture: this.captures.latest(),
    })
    const background = shouldUseMacBackground(targetWindow)
    const hintPoint =
      this.actionCtx.lastVirtualPoint ??
      (targetWindow
        ? {
            x: Math.round(targetWindow.bounds.x + targetWindow.bounds.width / 2),
            y: Math.round(targetWindow.bounds.y + targetWindow.bounds.height / 2),
          }
        : null)
    const params = {
      addon,
      payload,
      ...(targetWindow ? { targetWindow } : {}),
      background,
      hintPoint,
      signal,
    }
    return action === 'type'
      ? executeTypeAction(this.actionCtx, params)
      : executeKeyAction(this.actionCtx, params)
  }
}

/**
 * 创建系统级 Computer Use 主进程驱动实例。
 * 注入自定义 `addon` 且未显式指定 `headless` 时默认开启 headless（适配纯 Node 单元测试）；
 * 调用方在应用退出时必须调用 `dispose()` 释放虚拟光标窗口与修饰键状态。
 */
export function createComputerUseDriver(options?: {
  addon?: ComputerUseNativeAddon | null
  selfPid?: number
  headless?: boolean
  cursorOverlay?: VirtualCursorOverlayController
}): ComputerUseDriver {
  return new DesktopComputerUseDriver(options)
}
