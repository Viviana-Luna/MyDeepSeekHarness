/**
 * 系统级 Computer Use 键鼠动作执行器：运行在 Electron 主进程，供 `computer-use-driver.ts` 调度。
 * 负责点击、拖拽、滚轮、文本键入与组合按键的三层确定性投递（macOS 优先 AX 后台直达，
 * 次选微激活+焦点复原 HID，前景直投 HID），并在动作前驱动紧凑模拟 AI 光标、在异常时释放修饰键；无独立常驻资源。
 */
import { readOptionalNumber, readOptionalString } from './cdp-dispatch.ts'
import {
  invokeNativeAxPress,
  invokeNativeAxSetText,
  invokeNativeKeyTap,
  invokeNativeMouseClick,
  invokeNativeMouseDrag,
  invokeNativeMouseScroll,
} from './computer-use-bridge.ts'
import { abortableSleep, pasteWithClipboardBackup } from './computer-use-capture.ts'
import {
  encodeModifierMask,
  resolvePlatformKey,
  type ComputerUseNativeAddon,
} from './computer-use-native.ts'
import {
  assertPointInsideRect,
  assertSystemKeyComboAllowed,
  compensateWindowMovement,
  isPointOccludedByAnotherWindow,
  mapCapturePointToSystem,
  type CaptureCoordinateMapping,
  type CapturedUiElementRef,
  type ComputerUseWindowInfo,
} from './computer-use-policy.ts'
import type {
  VirtualCursorActionEvent,
  VirtualCursorOverlayController,
} from './virtual-cursor-overlay.ts'

const MAX_TYPE_LENGTH = 8192
const CLICK_SETTLE_MS = 50
const AX_SETTLE_MS = 45
const DRAG_SETTLE_MS = 45
const SCROLL_SETTLE_MS = 40
const REF_FOCUS_SETTLE_MS = 35
const KEY_SETTLE_MS = 45

/** 动作执行所需的最小驱动上下文视图。 */
export interface ActionRuntimeContext {
  readonly headless: boolean
  readonly cursorOverlay: VirtualCursorOverlayController
  lastInjectedCursor: { x: number; y: number } | null
  lastVirtualPoint: { x: number; y: number } | null
  resolveMapping(captureId?: string): CaptureCoordinateMapping
  lookupRef(mapping: CaptureCoordinateMapping, rawRef: string): CapturedUiElementRef
}

function readStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string')
}

function parseButtonSpec(raw: unknown): {
  button: 'left' | 'right' | 'middle'
  buttonCode: number
} {
  if (raw === 'right') return { button: 'right', buttonCode: 1 }
  if (raw === 'middle') return { button: 'middle', buttonCode: 2 }
  return { button: 'left', buttonCode: 0 }
}

function formatClickBadge(button: 'left' | 'right' | 'middle', clickCount: number): string {
  if (button === 'right') return 'AI · 右键'
  if (button === 'middle') return 'AI · 中键'
  if (clickCount === 2) return 'AI · 双击'
  if (clickCount === 3) return 'AI · 三击'
  return 'AI · 点击'
}

async function showCursorIndicator(
  ctx: ActionRuntimeContext,
  event: VirtualCursorActionEvent,
  signal: AbortSignal,
): Promise<void> {
  ctx.lastVirtualPoint = { x: event.toX ?? event.x, y: event.toY ?? event.y }
  if (ctx.headless) return
  signal.throwIfAborted()
  await ctx.cursorOverlay.showAction(event)
}

async function pauseAfterInjection(
  ctx: ActionRuntimeContext,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  if (!ctx.headless) await abortableSleep(ms, signal)
}

async function tryMacAxClick(
  ctx: ActionRuntimeContext,
  input: {
    addon: ComputerUseNativeAddon
    point: { x: number; y: number }
    targetWindow?: ComputerUseWindowInfo
    signal: AbortSignal
  },
) {
  const { addon, point, targetWindow, signal } = input
  if (process.platform !== 'darwin' || !targetWindow) return null
  const pressed = await invokeNativeAxPress(addon, targetWindow.pid, point.x, point.y)
  if (!pressed) return null
  await pauseAfterInjection(ctx, AX_SETTLE_MS, signal)
  return {
    ok: true,
    systemX: point.x,
    systemY: point.y,
    background: true,
    deliveryMethod: 'ax-background',
    targetApp: targetWindow.appName,
  }
}

/**
 * 执行鼠标点击：macOS 单击左键且无修饰键时优先走纯后台 AXPress，
 * 失败或不适用时降级为真实 HID 点击（自带 TOCTOU 防自锁校验与可选微激活焦点复原）。
 * @throws 原生防自锁门禁拦截点击时抛出 `SELF_LOCK_GUARD` 错误。
 */
export async function executeClickAction(
  ctx: ActionRuntimeContext,
  input: {
    addon: ComputerUseNativeAddon
    point: { x: number; y: number }
    payload: Record<string, unknown>
    targetWindow?: ComputerUseWindowInfo
    background: boolean
    signal: AbortSignal
  },
) {
  const { addon, point, payload, targetWindow, background, signal } = input
  const { button, buttonCode } = parseButtonSpec(payload.button)
  const clickCount = Math.max(
    1,
    Math.min(3, Math.round(readOptionalNumber(payload, 'clickCount') ?? 1)),
  )
  const mods = readStringArray(payload.modifiers)
  const modifierMask = mods.length > 0 ? encodeModifierMask(mods) : 0

  await showCursorIndicator(
    ctx,
    {
      kind: 'click',
      x: point.x,
      y: point.y,
      button,
      clickCount,
      label: formatClickBadge(button, clickCount),
      ...(targetWindow ? { targetBounds: targetWindow.bounds } : {}),
    },
    signal,
  )

  // macOS 纯左键单击优先尝试 AXPress，避免无谓的窗口焦点切换与光标跳动。
  if (button === 'left' && clickCount === 1 && modifierMask === 0) {
    const axOutcome = await tryMacAxClick(ctx, {
      addon,
      point,
      ...(targetWindow ? { targetWindow } : {}),
      signal,
    })
    if (axOutcome) return axOutcome
  }

  let clicked = false
  try {
    clicked = await invokeNativeMouseClick(addon, {
      x: point.x,
      y: point.y,
      buttonCode,
      clickCount,
      modifierMask,
      targetPid: targetWindow?.pid ?? 0,
      targetWindowId: targetWindow?.windowId ?? 0,
      restoreFocus: background,
    })
    if (clicked && !background) ctx.lastInjectedCursor = point
  } finally {
    if (modifierMask !== 0) addon.releaseAllModifiers()
  }

  if (!clicked) {
    throw new Error(
      'SELF_LOCK_GUARD：目标窗口未能置于最前或坐标仍位于 MyDSH 窗口之上，已拦截防自锁点击',
    )
  }
  await pauseAfterInjection(ctx, CLICK_SETTLE_MS, signal)
  return {
    ok: true,
    systemX: point.x,
    systemY: point.y,
    background,
    deliveryMethod: background ? 'hid-micro-activate' : 'hid-direct',
    ...(targetWindow ? { targetApp: targetWindow.appName } : {}),
  }
}

/**
 * 执行平滑鼠标拖拽：自动按实时窗口位移补偿终点坐标，并复核单窗口边界及终点窗口安全性。
 * @throws 终点越界、命中屏蔽窗口或原生防自锁拦截时抛出错误。
 */
export async function executeDragAction(
  ctx: ActionRuntimeContext,
  input: {
    addon: ComputerUseNativeAddon
    mapping: CaptureCoordinateMapping
    point: { x: number; y: number }
    payload: Record<string, unknown>
    targetWindow?: ComputerUseWindowInfo
    background: boolean
    validateEndPoint(point: { x: number; y: number }): void
    signal: AbortSignal
  },
) {
  const { addon, mapping, point, payload, targetWindow, background, validateEndPoint, signal } =
    input
  const rawEnd = mapCapturePointToSystem(
    mapping,
    Number(payload.toX ?? Number.NaN),
    Number(payload.toY ?? Number.NaN),
  )
  const endPoint = compensateWindowMovement(
    rawEnd,
    mapping.capturedWindowBounds ?? mapping.windowClipBounds,
    targetWindow?.bounds,
  )
  if (mapping.scope === 'window' && targetWindow) {
    assertPointInsideRect(endPoint, targetWindow.bounds)
  }
  validateEndPoint(endPoint)

  const steps = Math.max(2, Math.min(30, Math.round(readOptionalNumber(payload, 'steps') ?? 12)))
  await showCursorIndicator(
    ctx,
    {
      kind: 'drag',
      x: point.x,
      y: point.y,
      toX: endPoint.x,
      toY: endPoint.y,
      label: 'AI · 拖拽',
      ...(targetWindow ? { targetBounds: targetWindow.bounds } : {}),
    },
    signal,
  )

  const dragged = await invokeNativeMouseDrag(addon, {
    fromX: point.x,
    fromY: point.y,
    toX: endPoint.x,
    toY: endPoint.y,
    steps,
    targetPid: targetWindow?.pid ?? 0,
    targetWindowId: targetWindow?.windowId ?? 0,
    restoreFocus: background,
  })
  if (!dragged) {
    throw new Error(
      'SELF_LOCK_GUARD：目标窗口未能置于最前或拖拽起点位于 MyDSH 窗口之上，已拦截防自锁拖拽',
    )
  }
  if (!background) ctx.lastInjectedCursor = endPoint
  await pauseAfterInjection(ctx, DRAG_SETTLE_MS, signal)
  return {
    ok: true,
    from: point,
    to: endPoint,
    background,
    deliveryMethod: background ? 'hid-micro-activate' : 'hid-direct',
  }
}

/**
 * 执行鼠标滚轮滚动：目标点未被遮挡时直接零焦点投递，被其他窗口遮挡时微激活滚动并复原焦点。
 * @throws 坐标位于 MyDSH 窗口之上被原生防自锁拦截时抛出 `SELF_LOCK_GUARD` 错误。
 */
export async function executeScrollAction(
  ctx: ActionRuntimeContext,
  input: {
    addon: ComputerUseNativeAddon
    windows: readonly ComputerUseWindowInfo[]
    point: { x: number; y: number }
    payload: Record<string, unknown>
    targetWindow?: ComputerUseWindowInfo
    background: boolean
    signal: AbortSignal
  },
) {
  const { addon, windows, point, payload, targetWindow, background, signal } = input
  const deltaX = Math.round(readOptionalNumber(payload, 'deltaX') ?? 0)
  const deltaY = Math.round(readOptionalNumber(payload, 'deltaY') ?? 240)

  await showCursorIndicator(
    ctx,
    {
      kind: 'scroll',
      x: point.x,
      y: point.y,
      deltaX,
      deltaY,
      label: 'AI · 滚动',
      ...(targetWindow ? { targetBounds: targetWindow.bounds } : {}),
    },
    signal,
  )

  const occluded =
    targetWindow !== undefined &&
    isPointOccludedByAnotherWindow(windows, targetWindow.windowId, point.x, point.y)
  const scrolled = await invokeNativeMouseScroll(addon, {
    x: point.x,
    y: point.y,
    deltaX,
    deltaY,
    targetPid: targetWindow?.pid ?? 0,
    targetWindowId: targetWindow?.windowId ?? 0,
    occluded,
  })
  if (!scrolled) {
    throw new Error('SELF_LOCK_GUARD：目标坐标仍位于 MyDSH 窗口之上，已拦截防自锁滚动')
  }
  if (!background && !occluded) ctx.lastInjectedCursor = point
  await pauseAfterInjection(ctx, SCROLL_SETTLE_MS, signal)
  return {
    ok: true,
    systemX: point.x,
    systemY: point.y,
    deltaX,
    deltaY,
    background,
    deliveryMethod: occluded ? 'hid-micro-activate' : 'hid-direct',
  }
}

function resolveOptionalInputRefPoint(
  ctx: ActionRuntimeContext,
  payload: Record<string, unknown>,
  targetWindow?: ComputerUseWindowInfo,
): { x: number; y: number } | null {
  const rawRef = readOptionalString(payload, 'ref')
  if (!rawRef) return null
  const mapping = ctx.resolveMapping(readOptionalString(payload, 'captureId'))
  const matched = ctx.lookupRef(mapping, rawRef)
  const point = compensateWindowMovement(
    matched.systemCenter,
    mapping.capturedWindowBounds ?? mapping.windowClipBounds,
    targetWindow?.bounds,
  )
  if (mapping.scope === 'window' && targetWindow) {
    assertPointInsideRect(point, targetWindow.bounds)
  }
  return point
}

async function tryMacAxReplaceText(
  ctx: ActionRuntimeContext,
  input: {
    addon: ComputerUseNativeAddon
    text: string
    submit: boolean
    targetWindow?: ComputerUseWindowInfo
    refPoint: { x: number; y: number } | null
    background: boolean
    signal: AbortSignal
  },
) {
  const { addon, text, submit, targetWindow, refPoint, background, signal } = input
  if (process.platform !== 'darwin' || !targetWindow) return null
  // 无显式控件坐标时传 NaN 而非 -1，避免误判左侧/上方负坐标副屏。
  const applied = await invokeNativeAxSetText(addon, {
    pid: targetWindow.pid,
    x: refPoint ? refPoint.x : Number.NaN,
    y: refPoint ? refPoint.y : Number.NaN,
    text,
  })
  if (!applied) return null
  signal.throwIfAborted()
  if (submit) {
    const enterOk = await invokeNativeKeyTap(addon, {
      keyCode: resolvePlatformKey('Enter').keyCode,
      modifierMask: 0,
      targetPid: targetWindow.pid,
      restoreFocus: background,
    })
    if (!enterOk) {
      throw new Error('SELF_LOCK_GUARD：目标窗口未能取得前台焦点，已拦截提交回车')
    }
  }
  await pauseAfterInjection(ctx, AX_SETTLE_MS, signal)
  return { ok: true, typedLength: text.length, background: true, deliveryMethod: 'ax-background' }
}

/**
 * 执行 UTF-8 文本输入：仅在 `clear: true` 时优先走 macOS AXValue 全量替换，
 * 其余情况按需点击 `@uN` 输入框聚焦后通过带剪贴板备份的安全粘贴完成写入。
 * @throws 文本为空、超长或原生防自锁拦截聚焦/粘贴时抛出错误。
 */
export async function executeTypeAction(
  ctx: ActionRuntimeContext,
  input: {
    addon: ComputerUseNativeAddon
    payload: Record<string, unknown>
    targetWindow?: ComputerUseWindowInfo
    background: boolean
    hintPoint: { x: number; y: number } | null
    signal: AbortSignal
  },
) {
  const { addon, payload, targetWindow, background, hintPoint, signal } = input
  const text = typeof payload.text === 'string' ? payload.text : ''
  if (!text) throw new Error('输入文本不能为空')
  if (text.length > MAX_TYPE_LENGTH) {
    throw new Error(`单次桌面输入文本长度不能超过 ${MAX_TYPE_LENGTH} 字符`)
  }

  const refPoint = resolveOptionalInputRefPoint(ctx, payload, targetWindow)
  const indicatorPoint = refPoint ?? hintPoint
  if (indicatorPoint) {
    await showCursorIndicator(
      ctx,
      {
        kind: 'key',
        x: indicatorPoint.x,
        y: indicatorPoint.y,
        label: 'AI · 输入文本',
        ...(targetWindow ? { targetBounds: targetWindow.bounds } : {}),
      },
      signal,
    )
  }

  // 仅明确要求清空替换时才使用 AXValue 直写，防止直接覆写用户原有文本。
  if (payload.clear === true) {
    const axOutcome = await tryMacAxReplaceText(ctx, {
      addon,
      text,
      submit: payload.submit === true,
      ...(targetWindow ? { targetWindow } : {}),
      refPoint,
      background,
      signal,
    })
    if (axOutcome) return axOutcome
  }

  const targetPid = targetWindow?.pid ?? 0
  if (refPoint) {
    const focused = await invokeNativeMouseClick(addon, {
      x: refPoint.x,
      y: refPoint.y,
      buttonCode: 0,
      clickCount: 1,
      modifierMask: 0,
      targetPid,
      targetWindowId: targetWindow?.windowId ?? 0,
      restoreFocus: false,
    })
    if (!focused) {
      throw new Error('SELF_LOCK_GUARD：未能聚焦目标输入框（坐标仍位于 MyDSH 之上），已取消输入')
    }
    if (!background) ctx.lastInjectedCursor = refPoint
    await pauseAfterInjection(ctx, REF_FOCUS_SETTLE_MS, signal)
  }

  await pasteWithClipboardBackup({
    addon,
    text,
    clear: payload.clear === true,
    submit: payload.submit === true,
    targetPid,
    restoreFocus: background,
    signal,
  })
  return {
    ok: true,
    typedLength: text.length,
    background,
    deliveryMethod: background ? 'hid-micro-activate' : 'hid-direct',
  }
}

/**
 * 执行单键或组合键投递：先执行高危组合键安全校验与平台键码解析，异常时强制释放修饰键。
 * @throws 命中安全黑名单、不支持按键名或原生防自锁拒绝时抛出错误。
 */
export async function executeKeyAction(
  ctx: ActionRuntimeContext,
  input: {
    addon: ComputerUseNativeAddon
    payload: Record<string, unknown>
    targetWindow?: ComputerUseWindowInfo
    background: boolean
    hintPoint: { x: number; y: number } | null
    signal: AbortSignal
  },
) {
  const { addon, payload, targetWindow, background, hintPoint, signal } = input
  const rawKey = typeof payload.key === 'string' ? payload.key : ''
  const modifiers = readStringArray(payload.modifiers)
  assertSystemKeyComboAllowed(rawKey, modifiers)
  const { keyCode, modifierMask } = resolvePlatformKey(rawKey, modifiers)

  if (hintPoint) {
    await showCursorIndicator(
      ctx,
      {
        kind: 'key',
        x: hintPoint.x,
        y: hintPoint.y,
        label: `AI · 按键 ${rawKey.slice(0, 20)}`,
        ...(targetWindow ? { targetBounds: targetWindow.bounds } : {}),
      },
      signal,
    )
  }

  let delivered = false
  try {
    delivered = await invokeNativeKeyTap(addon, {
      keyCode,
      modifierMask,
      targetPid: targetWindow?.pid ?? 0,
      restoreFocus: background,
    })
  } finally {
    if (modifierMask !== 0) addon.releaseAllModifiers()
  }
  if (!delivered) {
    throw new Error('SELF_LOCK_GUARD：目标窗口未能取得前台焦点（当前仍为 MyDSH），已拦截防自锁按键')
  }
  await pauseAfterInjection(ctx, KEY_SETTLE_MS, signal)
  return {
    ok: true,
    key: rawKey,
    background,
    deliveryMethod: background ? 'hid-micro-activate' : 'hid-direct',
  }
}
