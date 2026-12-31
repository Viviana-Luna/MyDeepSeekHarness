/**
 * 桌面 Computer Use 截帧历史存储、串行调度队列与目标窗口路由辅助：
 * 运行在 Electron 主进程，供 `computer-use-driver.ts` 管理最近 16 帧坐标映射、
 * `@uN` 控件反查、可取消串行队列以及指针/键盘动作的实时目标窗口解析；由驱动 `dispose()` 清空缓存。
 */
import type { AutomationSettings } from '../../shared/automation.ts'
import { readOptionalNumber, readOptionalString } from './cdp-dispatch.ts'
import { assertWindowAllowed, normalizeNativeWindowsForPlatform } from './computer-use-capture.ts'
import type { ComputerUseNativeAddon } from './computer-use-native.ts'
import {
  assertPointInsideRect,
  compensateWindowMovement,
  findWindowAtPoint,
  mapCapturePointToSystem,
  type CaptureCoordinateMapping,
  type CapturedUiElementRef,
  type ComputerUseWindowInfo,
} from './computer-use-policy.ts'

const MAX_CAPTURE_ENTRIES = 16

/** 固定容量 LRU 截帧坐标映射表，负责保存、检索历史截图映射与 `@uN` 控件引用。 */
export class CaptureRegistry {
  private readonly entries = new Map<string, CaptureCoordinateMapping>()

  /** 记录新的截帧映射并在超过容量上限时淘汰最早条目。 */
  record(mapping: CaptureCoordinateMapping): void {
    this.entries.set(mapping.captureId, mapping)
    while (this.entries.size > MAX_CAPTURE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }

  /** 返回最近一次截帧的坐标映射；尚无截图记录时返回 `undefined`。 */
  latest(): CaptureCoordinateMapping | undefined {
    let last: CaptureCoordinateMapping | undefined
    for (const item of this.entries.values()) last = item
    return last
  }

  /**
   * 按指定 `captureId` 检索映射，缺省返回最近一次截帧。
   * @throws 未找到匹配截图或尚未截帧时抛出 `STALE_CAPTURE` 错误。
   */
  resolve(captureId?: string): CaptureCoordinateMapping {
    if (captureId) {
      const found = this.entries.get(captureId)
      if (!found) {
        throw new Error('STALE_CAPTURE：找不到对应的截图映射标识，请先重新调用 computer_screenshot')
      }
      return found
    }
    const recent = this.latest()
    if (!recent) {
      throw new Error('STALE_CAPTURE：尚未截取桌面画面，请先调用 computer_screenshot')
    }
    return recent
  }

  /**
   * 在指定截帧映射中按 `@uN`（兼容省略 `@`）查找无障碍控件引用。
   * @throws 控件编号不存在时抛出 `ELEMENT_NOT_FOUND` 错误。
   */
  lookupRef(mapping: CaptureCoordinateMapping, rawRef: string): CapturedUiElementRef {
    const normalized = rawRef.startsWith('@') ? rawRef : `@${rawRef}`
    const matched = mapping.elements?.find(item => item.ref === normalized)
    if (!matched) {
      throw new Error(
        `ELEMENT_NOT_FOUND：当前截图不存在控件编号 ${normalized}，请重新调用 computer_screenshot 或改用坐标`,
      )
    }
    return matched
  }

  /** 清空全部截帧映射缓存。 */
  clear(): void {
    this.entries.clear()
  }
}

/** 支持排队期即时 `AbortSignal` 取消的串行异步任务执行器。 */
export class AbortableSerialQueue {
  private tail: Promise<void> = Promise.resolve()

  /** 将任务追加到串行队列尾部；排队期间若 `signal` 中止则立即拒绝而不阻塞后续队列。 */
  async run<T>(signal: AbortSignal, isDisposed: () => boolean, task: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const predecessor = this.tail
    let releaseSlot!: () => void
    this.tail = new Promise<void>(resolve => {
      releaseSlot = resolve
    })

    try {
      await waitForPredecessorOrAbort(predecessor, signal)
      if (isDisposed()) throw new Error('桌面操控驱动已释放')
      signal.throwIfAborted()
      return await task()
    } finally {
      releaseSlot()
    }
  }
}

function waitForPredecessorOrAbort(predecessor: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('桌面操作已取消'))
      return
    }
    const onAbort = () => reject(signal.reason ?? new Error('桌面操作已取消'))
    signal.addEventListener('abort', onAbort, { once: true })
    void predecessor.finally(() => {
      signal.removeEventListener('abort', onAbort)
      if (!signal.aborted) resolve()
    })
  })
}

/** 枚举当前桌面可见窗口并按平台规则归一化为逻辑坐标。 */
export function listNormalizedWindows(
  addon: ComputerUseNativeAddon | null,
): ComputerUseWindowInfo[] {
  if (!addon) return []
  return normalizeNativeWindowsForPlatform(addon.listWindows())
}

/** 优先按精确 `windowId`、次按 `pid` 在窗口列表中定位实时窗口。 */
export function findWindowByIdOrPid(
  windows: readonly ComputerUseWindowInfo[],
  windowId?: number,
  pid?: number,
): ComputerUseWindowInfo | undefined {
  if (windowId !== undefined) {
    const byWindow = windows.find(win => win.windowId === windowId)
    if (byWindow) return byWindow
  }
  if (pid !== undefined) {
    return windows.find(win => win.pid === pid)
  }
  return undefined
}

/**
 * 根据调用载荷中的 `windowId`/`pid` 解析显式目标窗口并执行安全守卫校验。
 * @throws 指定窗口不存在或命中防自锁/黑名单策略时抛出错误。
 */
export function resolveExplicitTargetWindow(input: {
  addon: ComputerUseNativeAddon | null
  payload: Record<string, unknown>
  settings: AutomationSettings
  selfPid: number
}): ComputerUseWindowInfo | undefined {
  if (!input.addon) return undefined
  const reqWindowId = readOptionalNumber(input.payload, 'windowId')
  const reqPid = readOptionalNumber(input.payload, 'pid')
  if (reqWindowId === undefined && reqPid === undefined) return undefined
  const live = findWindowByIdOrPid(listNormalizedWindows(input.addon), reqWindowId, reqPid)
  if (!live) throw new Error('未找到指定的桌面窗口，可能已关闭或最小化')
  assertWindowAllowed(live, input.settings, input.selfPid)
  return live
}

/** 将点击/拖拽/滚轮载荷中的 `@uN` 控件引用或截图坐标换算为截帧时刻的原始全局逻辑坐标。 */
export function resolveRawPointerCoordinates(input: {
  action: 'click' | 'drag' | 'scroll'
  mapping: CaptureCoordinateMapping
  payload: Record<string, unknown>
  lookupRef: (mapping: CaptureCoordinateMapping, rawRef: string) => CapturedUiElementRef
}): { x: number; y: number } {
  const { action, mapping, payload, lookupRef } = input
  if (action === 'click') {
    const rawRef = readOptionalString(payload, 'ref')
    if (rawRef) {
      const element = lookupRef(mapping, rawRef)
      return { x: element.systemCenter.x, y: element.systemCenter.y }
    }
  }
  if (action === 'drag') {
    return mapCapturePointToSystem(
      mapping,
      Number(payload.fromX ?? Number.NaN),
      Number(payload.fromY ?? Number.NaN),
    )
  }
  return mapCapturePointToSystem(
    mapping,
    Number(payload.x ?? Number.NaN),
    Number(payload.y ?? Number.NaN),
  )
}

/**
 * 结合实时窗口 Z 序列表解析指针动作的归属窗口与位移补偿后的目标坐标，并复核安全策略与单窗口边界。
 * @throws 绑定的目标窗口已消失、坐标越出单窗口边界或命中敏感/自锁窗口时抛出错误。
 */
export function resolvePointerTarget(input: {
  addon: ComputerUseNativeAddon | null
  mapping: CaptureCoordinateMapping
  rawPoint: { x: number; y: number }
  settings: AutomationSettings
  selfPid: number
}): {
  windows: ComputerUseWindowInfo[]
  targetWindow?: ComputerUseWindowInfo
  point: { x: number; y: number }
} {
  const { addon, mapping, rawPoint, settings, selfPid } = input
  const windows = listNormalizedWindows(addon)
  if (mapping.windowId !== undefined || mapping.windowPid !== undefined) {
    const live = findWindowByIdOrPid(windows, mapping.windowId, mapping.windowPid)
    if (!live) {
      throw new Error('目标窗口已关闭或不可见，请重新调用 computer_status 确认窗口状态')
    }
    assertWindowAllowed(live, settings, selfPid)
    const adjusted = compensateWindowMovement(
      rawPoint,
      mapping.capturedWindowBounds ?? mapping.windowClipBounds,
      live.bounds,
    )
    if (mapping.scope === 'window') assertPointInsideRect(adjusted, live.bounds)
    return { windows, targetWindow: live, point: adjusted }
  }
  const hitWindow = findWindowAtPoint(windows, rawPoint.x, rawPoint.y)
  if (hitWindow) assertWindowAllowed(hitWindow, settings, selfPid)
  return { windows, ...(hitWindow ? { targetWindow: hitWindow } : {}), point: rawPoint }
}

/**
 * 按「显式参数 → 最近活动目标 → 最近截帧绑定 → 前台窗口（仅整屏模式）」的优先级解析键盘动作目标窗口。
 * @throws 单窗口模式下缺失可绑定的活动窗口，或目标命中安全黑名单时抛出错误。
 */
export function resolveKeyboardTarget(input: {
  addon: ComputerUseNativeAddon | null
  payload: Record<string, unknown>
  settings: AutomationSettings
  selfPid: number
  activeTarget: ComputerUseWindowInfo | null
  latestCapture: CaptureCoordinateMapping | undefined
}): ComputerUseWindowInfo | undefined {
  const { addon, payload, settings, selfPid, activeTarget, latestCapture } = input
  if (!addon) return undefined
  const explicit = resolveExplicitTargetWindow({ addon, payload, settings, selfPid })
  if (explicit) return explicit

  const windows = listNormalizedWindows(addon)
  const candidates: Array<{ windowId?: number; pid?: number }> = []
  if (activeTarget) {
    candidates.push({ windowId: activeTarget.windowId, pid: activeTarget.pid })
  }
  if (latestCapture) {
    candidates.push({
      ...(latestCapture.windowId !== undefined ? { windowId: latestCapture.windowId } : {}),
      ...(latestCapture.windowPid !== undefined ? { pid: latestCapture.windowPid } : {}),
    })
  }
  for (const candidate of candidates) {
    const live = findWindowByIdOrPid(windows, candidate.windowId, candidate.pid)
    if (live) {
      assertWindowAllowed(live, settings, selfPid)
      return live
    }
  }
  if (settings.computerUse.scope === 'window') {
    throw new Error('当前桌面操控范围为「仅单窗口」，请先针对目标窗口截图或显式指定 window_id/pid')
  }
  const frontmost = windows.find(win => win.isFrontmost)
  if (frontmost) assertWindowAllowed(frontmost, settings, selfPid)
  return frontmost
}

/** 判断当前 macOS 目标窗口是否需要走后台无焦点/微激活复原通道（非前台或已被其他窗口遮挡）。 */
export function shouldUseMacBackground(
  targetWindow: ComputerUseWindowInfo | undefined,
  occluded = false,
): boolean {
  if (process.platform !== 'darwin' || targetWindow === undefined) return false
  return !targetWindow.isFrontmost || occluded
}
