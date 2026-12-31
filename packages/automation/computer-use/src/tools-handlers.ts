/**
 * 系统级 Computer Use 8 个工具的执行处理器：串联主会话鉴权、串行执行队列、
 * 严格窗口与截帧作用域归属校验、确认卡授权协商以及急停自动撤权。
 * 运行在后台 Runtime，所有原生截屏与键鼠事件均委派主进程执行。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ensureComputerActionConsent } from './permission-negotiation.ts'
import {
  matchWindowStrict,
  sanitizeUntrustedText,
  type ComputerSessionGrantStore,
  type ComputerUseStatusPayload,
} from './policy.ts'
import {
  analyzeComputerScreenshotWithHelper,
  assertAttachmentsAvailableForComputerUse,
  assertVisionModelForComputerUse,
  saveComputerScreenshotAttachment,
  type ComputerScreenshotToolValue,
} from './screenshot-output.ts'

/** 可序列化 JSON 值联合类型，匹配工具系统的 `type: 'json'` 输出约束。 */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

interface ResolvedActionScope {
  readonly scopeKey: string
  readonly targetLabel: string
  readonly forwardWindow: Record<string, unknown>
}

interface ScreenshotDriverPayload {
  readonly captureId: string
  readonly base64: string
  readonly mediaType: 'image/png' | 'image/jpeg'
  readonly width: number
  readonly height: number
  readonly displayId: number
  readonly scope: 'window' | 'display'
  readonly captureMethod?: string
  readonly logicalOrigin: { readonly x: number; readonly y: number }
  readonly logicalSize: { readonly width: number; readonly height: number }
  readonly elementsCount?: number
  readonly elementsSummary?: string
  readonly window?: {
    readonly windowId: number
    readonly pid: number
    readonly appName: string
    readonly title: string
  }
}

function formatWindowLabel(win: { readonly appName: string; readonly title?: string }): string {
  const safeApp = sanitizeUntrustedText(win.appName, 80, true)
  const safeTitle = win.title ? sanitizeUntrustedText(win.title, 100, true) : ''
  return safeTitle ? `${safeApp}（${safeTitle}）` : safeApp
}

function isEmergencyStopped(error: unknown): boolean {
  return error instanceof Error && error.message.includes('AUTOMATION_STOPPED')
}

async function fetchComputerStatus(
  ctx: Context,
  signal?: AbortSignal,
): Promise<ComputerUseStatusPayload> {
  return ctx.mydshAutomationSystem.call<ComputerUseStatusPayload>(
    'automation.computer.status',
    {},
    signal,
  )
}

async function runSerializedComputerAction<T>(
  ctx: Context,
  exec: ToolRunContext,
  grants: ComputerSessionGrantStore,
  work: (sessionId: string, status: ComputerUseStatusPayload) => Promise<T>,
): Promise<T> {
  const agent = ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  return ctx.mydshConnectionAccess.serializeForConnection(
    agent.id,
    'computer-use',
    async () => {
      // 在串行队列内读取最新桌面权限与可见窗口清单，杜绝排队期间焦点或策略漂移。
      const status = await fetchComputerStatus(ctx, exec.signal)
      try {
        return await work(agent.id, status)
      } catch (error) {
        if (isEmergencyStopped(error)) grants.revokeSession(agent.id)
        throw error
      }
    },
    exec.signal,
  )
}

function resolveDisplayScope(
  status: ComputerUseStatusPayload,
  displayId?: number,
): { readonly scopeKey: string; readonly targetLabel: string } {
  const matched =
    displayId !== undefined
      ? status.displays.find(item => item.id === displayId)
      : (status.displays.find(item => item.primary) ?? status.displays[0])
  const id = matched?.id ?? displayId ?? 'primary'
  const label = matched?.label
    ? `显示器：${sanitizeUntrustedText(matched.label, 80, true)}`
    : `显示器 #${String(id)}`
  return { scopeKey: `display:${String(id)}`, targetLabel: label }
}

function recordCaptureOwnership(
  grants: ComputerSessionGrantStore,
  sessionId: string,
  shot: ScreenshotDriverPayload,
  fallbackLabel: string,
): string {
  const scopeKey = shot.window ? `app:${shot.window.appName}` : `display:${shot.displayId}`
  const label = shot.window ? formatWindowLabel(shot.window) : fallbackLabel
  grants.recordCapture(sessionId, {
    captureId: shot.captureId,
    scopeKey,
    label,
    scope: shot.scope,
    ...(shot.window ? { windowId: shot.window.windowId, pid: shot.window.pid } : {}),
  })
  if (shot.window) {
    grants.setActiveTarget(sessionId, {
      scopeKey,
      label,
      windowId: shot.window.windowId,
      pid: shot.window.pid,
    })
  }
  return label
}

function resolvePointerScope(
  grants: ComputerSessionGrantStore,
  sessionId: string,
  captureId: string | undefined,
): ResolvedActionScope {
  if (!captureId) throw new Error('STALE_CAPTURE：指针操作必须提供有效的 capture_id')
  const capture = grants.getCapture(sessionId, captureId)
  if (!capture) {
    throw new Error('STALE_CAPTURE：找不到本会话对应的截图授权归属，请先调用 computer_screenshot')
  }
  return { scopeKey: capture.scopeKey, targetLabel: capture.label, forwardWindow: {} }
}

function resolveKeyboardScope(input: {
  readonly payload: Record<string, unknown>
  readonly sessionId: string
  readonly status: ComputerUseStatusPayload
  readonly grants: ComputerSessionGrantStore
}): ResolvedActionScope {
  const reqWindowId =
    typeof input.payload.windowId === 'number' ? input.payload.windowId : undefined
  const reqPid = typeof input.payload.pid === 'number' ? input.payload.pid : undefined
  if (reqWindowId !== undefined || reqPid !== undefined) {
    const matched = matchWindowStrict(input.status.windows, reqWindowId, reqPid)!
    return {
      scopeKey: `app:${matched.appName}`,
      targetLabel: formatWindowLabel(matched),
      forwardWindow: { windowId: matched.windowId, pid: matched.pid },
    }
  }
  const captureId =
    typeof input.payload.captureId === 'string' ? input.payload.captureId : undefined
  if (captureId) {
    const capture = input.grants.getCapture(input.sessionId, captureId)
    if (!capture) {
      throw new Error('STALE_CAPTURE：找不到本会话对应的截图授权归属，请先调用 computer_screenshot')
    }
    return {
      scopeKey: capture.scopeKey,
      targetLabel: capture.label,
      forwardWindow: {
        ...(capture.windowId !== undefined ? { windowId: capture.windowId } : {}),
        ...(capture.pid !== undefined ? { pid: capture.pid } : {}),
      },
    }
  }
  const active = input.grants.getActiveTarget(input.sessionId)
  if (active) {
    return {
      scopeKey: active.scopeKey,
      targetLabel: active.label,
      forwardWindow: {
        ...(active.windowId !== undefined ? { windowId: active.windowId } : {}),
        ...(active.pid !== undefined ? { pid: active.pid } : {}),
      },
    }
  }
  const frontmost = input.status.windows.find(item => item.isFrontmost)
  if (frontmost) {
    return {
      scopeKey: `app:${frontmost.appName}`,
      targetLabel: formatWindowLabel(frontmost),
      forwardWindow: { windowId: frontmost.windowId, pid: frontmost.pid },
    }
  }
  return { ...resolveDisplayScope(input.status), forwardWindow: {} }
}

/** 读取桌面 Computer Use 平台能力、系统权限、显示器与脱敏后的可见窗口列表。 */
export async function executeComputerStatus(
  ctx: Context,
  exec: ToolRunContext,
): Promise<JsonValue> {
  ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  const status = await fetchComputerStatus(ctx, exec.signal)
  const sanitized = {
    ...status,
    displays: status.displays.map(item => ({
      id: item.id,
      label: sanitizeUntrustedText(item.label, 80, true),
      bounds: item.bounds,
      scaleFactor: item.scaleFactor,
      primary: item.primary,
    })),
    windows: status.windows.map(win => ({
      windowId: win.windowId,
      pid: win.pid,
      appName: sanitizeUntrustedText(win.appName, 80, true),
      bundleId: win.bundleId,
      title: sanitizeUntrustedText(win.title, 160, true),
      bounds: win.bounds,
      isFrontmost: win.isFrontmost,
    })),
  }
  return sanitized as unknown as JsonValue
}

/** 截取已授权桌面显示器或目标窗口画面，并绑定 `capture_id` 的作用域归属防止跨应用复用。 */
export async function executeComputerScreenshot(
  ctx: Context,
  exec: ToolRunContext,
  grants: ComputerSessionGrantStore,
  args: { display_id?: number; window_id?: number; pid?: number },
): Promise<ComputerScreenshotToolValue> {
  ctx.mydshConnectionAccess.assertMainAgent(exec.agent)
  assertAttachmentsAvailableForComputerUse(ctx)
  const visionMode = await assertVisionModelForComputerUse(ctx, exec)
  return runSerializedComputerAction(ctx, exec, grants, async (sessionId, status) => {
    const matchedWindow = matchWindowStrict(status.windows, args.window_id, args.pid)
    if (!matchedWindow && status.scope === 'window') {
      throw new Error('当前桌面操控范围为「仅单窗口」，请先指定目标 window_id 或 pid 后再截图')
    }
    // 未指定窗口时的整屏截图按 display:* 作用域独立审批，防止借单应用授权越权截全屏。
    const scope = matchedWindow
      ? { scopeKey: `app:${matchedWindow.appName}`, targetLabel: formatWindowLabel(matchedWindow) }
      : resolveDisplayScope(status, args.display_id)
    await ensureComputerActionConsent(ctx, exec, grants, {
      status,
      scopeKey: scope.scopeKey,
      targetLabel: scope.targetLabel,
      actionSummary: matchedWindow
        ? `截取窗口画面：${scope.targetLabel}`
        : `截取整屏画面（${scope.targetLabel}）`,
    })
    const shot = await ctx.mydshAutomationSystem.call<ScreenshotDriverPayload>(
      'automation.computer.screenshot',
      {
        sessionId,
        targetLabel: scope.targetLabel,
        ...(args.display_id !== undefined ? { displayId: args.display_id } : {}),
        ...(matchedWindow ? { windowId: matchedWindow.windowId, pid: matchedWindow.pid } : {}),
      },
      exec.signal,
    )
    const captureLabel = recordCaptureOwnership(grants, sessionId, shot, scope.targetLabel)
    const extension = shot.mediaType === 'image/jpeg' ? 'jpg' : 'png'
    const image = await saveComputerScreenshotAttachment(ctx, {
      base64: shot.base64,
      mediaType: shot.mediaType,
      name: `computer-${shot.captureId}.${extension}`,
    })
    const visionAnalysis =
      visionMode === 'vision-helper'
        ? await analyzeComputerScreenshotWithHelper(ctx, image, exec.signal, sessionId)
        : undefined
    return {
      capture_id: shot.captureId,
      scope: shot.scope,
      display_id: shot.displayId,
      logical_origin: shot.logicalOrigin,
      logical_size: shot.logicalSize,
      target_label: captureLabel,
      ...(shot.captureMethod ? { capture_method: shot.captureMethod } : {}),
      ...(shot.elementsCount !== undefined ? { elements_count: shot.elementsCount } : {}),
      ...(shot.elementsSummary ? { elements: shot.elementsSummary } : {}),
      image,
      ...(visionAnalysis ? { vision_analysis: visionAnalysis } : {}),
    }
  })
}

/** 将指定桌面应用窗口置前并设为当前操控目标，切换到未授权应用时触发确认卡协商。 */
export async function executeComputerFocusWindow(
  ctx: Context,
  exec: ToolRunContext,
  grants: ComputerSessionGrantStore,
  args: { window_id?: number; pid?: number },
): Promise<JsonValue> {
  if (args.window_id === undefined && args.pid === undefined) {
    throw new Error('切换焦点必须提供 window_id 或 pid 之一')
  }
  return runSerializedComputerAction(ctx, exec, grants, async (sessionId, status) => {
    const matched = matchWindowStrict(status.windows, args.window_id, args.pid)
    if (!matched) throw new Error('未找到指定的桌面窗口')
    const targetLabel = formatWindowLabel(matched)
    const authorization = await ensureComputerActionConsent(ctx, exec, grants, {
      status,
      scopeKey: `app:${matched.appName}`,
      targetLabel,
      actionSummary: `切换并聚焦窗口：${targetLabel}`,
    })
    const result = await ctx.mydshAutomationSystem.call<{
      readonly ok: boolean
      readonly window?: {
        readonly windowId: number
        readonly pid: number
        readonly appName: string
        readonly title: string
      }
    }>(
      'automation.computer.focus_window',
      { sessionId, targetLabel, windowId: matched.windowId, pid: matched.pid },
      exec.signal,
    )
    if (result.window) {
      grants.setActiveTarget(sessionId, {
        scopeKey: `app:${result.window.appName}`,
        label: formatWindowLabel(result.window),
        windowId: result.window.windowId,
        pid: result.window.pid,
      })
    }
    return { ...result, authorization } as unknown as JsonValue
  })
}

/** 执行受控桌面键鼠动作（click / drag / scroll / type / key），按绑定作用域校验并协商授权。 */
export async function executeComputerInputAction(
  ctx: Context,
  exec: ToolRunContext,
  grants: ComputerSessionGrantStore,
  input: {
    action: 'click' | 'drag' | 'scroll' | 'type' | 'key'
    summary: string
    payload: Record<string, unknown>
    forcePerCall?: boolean
  },
): Promise<JsonValue> {
  return runSerializedComputerAction(ctx, exec, grants, async (sessionId, status) => {
    const isPointer =
      input.action === 'click' || input.action === 'drag' || input.action === 'scroll'
    const captureId =
      typeof input.payload.captureId === 'string' ? input.payload.captureId : undefined
    const resolved = isPointer
      ? resolvePointerScope(grants, sessionId, captureId)
      : resolveKeyboardScope({ payload: input.payload, sessionId, status, grants })

    const authorization = await ensureComputerActionConsent(ctx, exec, grants, {
      status,
      scopeKey: resolved.scopeKey,
      targetLabel: resolved.targetLabel,
      actionSummary: input.summary,
      ...(input.forcePerCall ? { forcePerCall: true } : {}),
    })
    const { windowId: _ignoredWid, pid: _ignoredPid, ...cleanPayload } = input.payload
    const result = await ctx.mydshAutomationSystem.call<Record<string, JsonValue>>(
      `automation.computer.${input.action}`,
      {
        sessionId,
        targetLabel: resolved.targetLabel,
        ...cleanPayload,
        ...resolved.forwardWindow,
      },
      exec.signal,
    )
    return { ...result, authorization } as JsonValue
  })
}
