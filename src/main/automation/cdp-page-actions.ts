/**
 * CDP 页面交互执行器：承接 `cdp-engine.ts` 中的定位滚动、点击、中文输入、滚轮、下拉选择、截图与条件等待。
 * 纯逻辑模块，通过上下文访问引擎状态，自身不持有传输层或定时器生命周期。
 */
import { abortableDelay } from './cdp-diagnostics.ts'
import { dispatchCdpKeyPress, dispatchCdpMouseClick } from './cdp-dispatch.ts'
import {
  buildFallbackInputScript,
  buildInspectPointElementScript,
  buildSelectOptionScript,
  CHECK_ACTIVE_ELEMENT_PASSWORD_SCRIPT,
  isSensitiveSubmitElement,
} from './cdp-snapshot.ts'
import type {
  CdpClickOptions,
  CdpHandoffInfo,
  CdpPoint,
  CdpScreenshotResult,
  CdpScrollOptions,
  CdpSelectOptions,
  CdpSnapshotElement,
  CdpTransport,
  CdpTypeOptions,
  CdpViewportSize,
  CdpWaitOptions,
  ImageScaler,
} from './cdp-transport.ts'

const NETWORK_IDLE_QUIET_MS = 400
const WAIT_POLL_INTERVAL_MS = 150
const DEFAULT_WAIT_TIMEOUT_MS = 5000
const MIN_WAIT_TIMEOUT_MS = 100
const MAX_WAIT_TIMEOUT_MS = 30_000
const DEFAULT_SCROLL_DELTA_Y = 360
const DEFAULT_MAX_LONG_EDGE = 1280

/** 快照元素索引项：记录逻辑元素及文档坐标中心，便于离屏滚动后重算视口点位。 */
export interface IndexedSnapshotElement {
  readonly element: CdpSnapshotElement
  readonly pageCenter: CdpPoint
}

/** 供页面交互执行器消费的引擎受控上下文接口。 */
export interface CdpActionContext {
  readonly transport: CdpTransport
  readonly scaler: ImageScaler
  readonly capturePngOverride?: (options?: {
    fullPage?: boolean
    signal?: AbortSignal
  }) => Promise<Buffer>
  ensureReady(signal?: AbortSignal): Promise<void>
  lookupElement(ref: string, snapshotId?: string): IndexedSnapshotElement
  getViewport(): CdpViewportSize
  getCurrentUrl(): string
  getCurrentTitle(): string
  getInFlightRequests(): number
}

/** 通过 `Runtime.evaluate` 以值拷贝方式执行只读或聚焦脚本并返回结果。 */
export async function evaluatePageExpression<T>(
  transport: CdpTransport,
  expression: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await transport.sendCommand<{
    result?: { value?: T }
    exceptionDetails?: { text?: string; exception?: { description?: string } }
  }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false }, signal)
  if (response.exceptionDetails) {
    const detail =
      response.exceptionDetails.exception?.description ??
      response.exceptionDetails.text ??
      '页面脚本执行失败'
    throw new Error(`页面脚本评估失败：${detail.slice(0, 240)}`)
  }
  return response.result?.value as T
}

async function resolveActionTarget(
  ctx: CdpActionContext,
  input: { ref?: string; snapshotId?: string; x?: number; y?: number; signal?: AbortSignal },
): Promise<{ x: number; y: number; element?: CdpSnapshotElement }> {
  if (input.ref) {
    const entry = ctx.lookupElement(input.ref, input.snapshotId)
    if (entry.element.inViewport) {
      return { x: entry.element.center.x, y: entry.element.center.y, element: entry.element }
    }
    const viewport = ctx.getViewport()
    const scrollX = Math.max(0, Math.round(entry.pageCenter.x - viewport.width / 2))
    const scrollY = Math.max(0, Math.round(entry.pageCenter.y - viewport.height / 2))
    const settled = await evaluatePageExpression<{ x: number; y: number }>(
      ctx.transport,
      `(() => { window.scrollTo(${scrollX}, ${scrollY}); return { x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) }; })()`,
      input.signal,
    )
    return {
      x: Math.max(1, Math.round(entry.pageCenter.x - (settled?.x ?? 0))),
      y: Math.max(1, Math.round(entry.pageCenter.y - (settled?.y ?? 0))),
      element: entry.element,
    }
  }
  if (typeof input.x === 'number' && typeof input.y === 'number') {
    if (!Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.y < 0) {
      throw new Error('点击坐标必须为非负有限数字')
    }
    return { x: Math.round(input.x), y: Math.round(input.y) }
  }
  throw new Error('必须提供元素编号 ref 或逻辑坐标 (x, y)')
}

/** 执行页面点击并在点击前复核敏感支付/密码控件，命中时返回人工接管信号而不触发点击。 */
export async function executeClickAction(
  ctx: CdpActionContext,
  opts: CdpClickOptions,
): Promise<{ ok: boolean; x: number; y: number; handoff?: CdpHandoffInfo }> {
  await ctx.ensureReady(opts.signal)
  const target = await resolveActionTarget(ctx, opts)
  const inspected =
    target.element ??
    (await evaluatePageExpression<{
      tag: string
      role: string
      name: string
      inputType?: string
    } | null>(ctx.transport, buildInspectPointElementScript(target.x, target.y), opts.signal).catch(
      () => null,
    ))

  if (inspected && isSensitiveSubmitElement(inspected)) {
    return {
      ok: false,
      x: target.x,
      y: target.y,
      handoff: {
        required: true,
        category: inspected.inputType === 'password' ? 'auth' : 'payment',
        reason: `即将点击敏感控件「${inspected.name || inspected.tag}」，必须由用户手动确认与操作。`,
        url: ctx.getCurrentUrl(),
      },
    }
  }
  await dispatchCdpMouseClick(ctx.transport, {
    x: target.x,
    y: target.y,
    button: opts.button ?? 'left',
    clickCount: Math.max(1, Math.min(3, opts.clickCount ?? 1)),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  return { ok: true, x: target.x, y: target.y }
}

type TypeFocusPreparation =
  { blocked: CdpHandoffInfo } | { focusHint: string | null; focusPoint: CdpPoint | null }

async function prepareTypeFocus(
  ctx: CdpActionContext,
  opts: CdpTypeOptions,
): Promise<TypeFocusPreparation> {
  if (!opts.ref) {
    // 无 ref 直接输入前复核当前页面焦点，防止先用坐标或 Tab 聚焦密码框后再灌入密码。
    const activeIsPassword = await evaluatePageExpression<boolean>(
      ctx.transport,
      CHECK_ACTIVE_ELEMENT_PASSWORD_SCRIPT,
      opts.signal,
    ).catch(() => false)
    if (activeIsPassword) {
      return {
        blocked: {
          required: true,
          category: 'auth',
          reason: '检测到当前焦点为密码输入框，禁止由模型自动填写密码，请由用户手动输入。',
          url: ctx.getCurrentUrl(),
        },
      }
    }
    return { focusHint: null, focusPoint: null }
  }
  const target = await resolveActionTarget(ctx, {
    ref: opts.ref,
    ...(opts.snapshotId ? { snapshotId: opts.snapshotId } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  if (target.element?.inputType === 'password') {
    return {
      blocked: {
        required: true,
        category: 'auth',
        reason: '检测到目标为密码输入框，禁止由模型自动填写密码，请由用户手动输入。',
        url: ctx.getCurrentUrl(),
      },
    }
  }
  const focusHint = target.element?.selectorHint ?? null
  await dispatchCdpMouseClick(ctx.transport, {
    x: target.x,
    y: target.y,
    button: 'left',
    clickCount: 1,
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  await evaluatePageExpression<boolean>(
    ctx.transport,
    `(() => {
      const hint = ${JSON.stringify(focusHint)};
      const node = (hint && document.querySelector(hint)) || document.elementFromPoint(${target.x}, ${target.y});
      if (node && typeof node.focus === 'function') { node.focus(); return true; }
      return false;
    })()`,
    opts.signal,
  ).catch(() => false)
  return { focusHint, focusPoint: { x: target.x, y: target.y } }
}

/** 执行页面文本输入（支持中文 `Input.insertText` 与后台未聚焦视图补写），并阻止填写密码框。 */
export async function executeTypeAction(
  ctx: CdpActionContext,
  opts: CdpTypeOptions,
): Promise<{ ok: boolean; typedLength: number; handoff?: CdpHandoffInfo }> {
  await ctx.ensureReady(opts.signal)
  const focus = await prepareTypeFocus(ctx, opts)
  if ('blocked' in focus) {
    return { ok: false, typedLength: 0, handoff: focus.blocked }
  }
  if (opts.clear) {
    const selectAllModifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    await dispatchCdpKeyPress(ctx.transport, 'a', [selectAllModifier], opts.signal)
    await dispatchCdpKeyPress(ctx.transport, 'Backspace', [], opts.signal)
  }
  if (opts.text.length > 0) {
    await ctx.transport.sendCommand('Input.insertText', { text: opts.text }, opts.signal)
    if (focus.focusPoint) {
      // 未获焦的后台 WebContentsView 可能忽略 Input.insertText，必要时通过原生 setter 补齐输入值。
      await evaluatePageExpression<void>(
        ctx.transport,
        buildFallbackInputScript({
          hint: focus.focusHint,
          x: focus.focusPoint.x,
          y: focus.focusPoint.y,
          text: opts.text,
          clear: opts.clear === true,
        }),
        opts.signal,
      ).catch(() => {})
    }
  }
  if (opts.submit) {
    await dispatchCdpKeyPress(ctx.transport, 'Enter', [], opts.signal)
  }
  return { ok: true, typedLength: opts.text.length }
}

/** 在指定元素或视口中心派发滚轮滚动事件。 */
export async function executeScrollAction(
  ctx: CdpActionContext,
  opts: CdpScrollOptions,
): Promise<{ ok: true }> {
  await ctx.ensureReady(opts.signal)
  const viewport = ctx.getViewport()
  let x = opts.x ?? Math.round(viewport.width / 2)
  let y = opts.y ?? Math.round(viewport.height / 2)
  if (opts.ref) {
    const target = await resolveActionTarget(ctx, {
      ref: opts.ref,
      ...(opts.snapshotId ? { snapshotId: opts.snapshotId } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    })
    x = target.x
    y = target.y
  }
  await ctx.transport.sendCommand(
    'Input.dispatchMouseEvent',
    {
      type: 'mouseWheel',
      x,
      y,
      deltaX: Math.round(opts.deltaX ?? 0),
      deltaY: Math.round(opts.deltaY ?? DEFAULT_SCROLL_DELTA_Y),
    },
    opts.signal,
  )
  return { ok: true }
}

/** 在目标 `<select>` 元素上按 value 或展示文本切换选中项。 */
export async function executeSelectAction(
  ctx: CdpActionContext,
  opts: CdpSelectOptions,
): Promise<{ ok: true; selectedValue: string; selectedLabel: string }> {
  await ctx.ensureReady(opts.signal)
  const target = await resolveActionTarget(ctx, {
    ref: opts.ref,
    ...(opts.snapshotId ? { snapshotId: opts.snapshotId } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  const result = await evaluatePageExpression<{
    ok: boolean
    error?: string
    selectedValue?: string
    selectedLabel?: string
  }>(
    ctx.transport,
    buildSelectOptionScript({
      hint: target.element?.selectorHint ?? null,
      x: target.x,
      y: target.y,
      ...(opts.value !== undefined ? { value: opts.value } : {}),
      ...(opts.label !== undefined ? { label: opts.label } : {}),
    }),
    opts.signal,
  )
  if (!result?.ok) throw new Error(result?.error ?? '下拉框选项设置失败')
  return {
    ok: true,
    selectedValue: result.selectedValue ?? '',
    selectedLabel: result.selectedLabel ?? '',
  }
}

/** 截取页面画面并通过注入的缩放器压缩为适合模型消费的尺寸与体积。 */
export async function executeScreenshotAction(
  ctx: CdpActionContext,
  options?: { fullPage?: boolean; maxLongEdge?: number; signal?: AbortSignal },
): Promise<CdpScreenshotResult> {
  await ctx.ensureReady(options?.signal)
  const fallbackViewport = ctx.getViewport()
  const meta = await evaluatePageExpression<{
    url: string
    title: string
    width: number
    height: number
  }>(
    ctx.transport,
    `({ url: location.href, title: document.title || '', width: Math.max(1, window.innerWidth || 1280), height: Math.max(1, window.innerHeight || 800) })`,
    options?.signal,
  ).catch(() => ({
    url: ctx.getCurrentUrl(),
    title: ctx.getCurrentTitle(),
    width: fallbackViewport.width,
    height: fallbackViewport.height,
  }))
  const rawPng = await captureRawPng(ctx, options)
  const scaled = ctx.scaler(rawPng, options?.maxLongEdge ?? DEFAULT_MAX_LONG_EDGE)
  return {
    base64: scaled.buffer.toString('base64'),
    mediaType: scaled.mediaType,
    width: scaled.width,
    height: scaled.height,
    viewportWidth: meta.width,
    viewportHeight: meta.height,
    bytes: scaled.buffer.byteLength,
    url: meta.url || ctx.getCurrentUrl(),
    title: meta.title || ctx.getCurrentTitle(),
  }
}

async function captureRawPng(
  ctx: CdpActionContext,
  options?: { fullPage?: boolean; signal?: AbortSignal },
): Promise<Buffer> {
  if (ctx.capturePngOverride) {
    return ctx.capturePngOverride({
      ...(options?.fullPage ? { fullPage: true } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    })
  }
  const captured = await ctx.transport.sendCommand<{ data?: string }>(
    'Page.captureScreenshot',
    {
      format: 'png',
      fromSurface: true,
      ...(options?.fullPage ? { captureBeyondViewport: true } : {}),
    },
    options?.signal,
  )
  if (typeof captured?.data !== 'string' || !captured.data) {
    throw new Error('浏览器未返回有效截图数据')
  }
  return Buffer.from(captured.data, 'base64')
}

async function probeWaitCondition(
  ctx: CdpActionContext,
  opts: CdpWaitOptions,
  idleTracker: { quietSince: number },
): Promise<string | null> {
  if (opts.text) {
    const matched = await evaluatePageExpression<boolean>(
      ctx.transport,
      `Boolean(document.body && document.body.innerText && document.body.innerText.includes(${JSON.stringify(opts.text)}))`,
      opts.signal,
    )
    return matched ? `text:${opts.text}` : null
  }
  if (opts.selector) {
    const matched = await evaluatePageExpression<boolean>(
      ctx.transport,
      `Boolean(document.querySelector(${JSON.stringify(opts.selector)}))`,
      opts.signal,
    )
    return matched ? `selector:${opts.selector}` : null
  }
  if (opts.networkIdle) {
    if (ctx.getInFlightRequests() === 0) {
      if (idleTracker.quietSince === 0) idleTracker.quietSince = Date.now()
      if (Date.now() - idleTracker.quietSince >= NETWORK_IDLE_QUIET_MS) {
        return 'networkidle'
      }
    } else {
      idleTracker.quietSince = 0
    }
  }
  return null
}

/** 按指定文本、CSS 选择器、网络空闲或纯延时等待页面状态收敛，超时抛出 `WAIT_TIMEOUT`。 */
export async function executeWaitAction(
  ctx: CdpActionContext,
  opts: CdpWaitOptions,
): Promise<{ ok: true; waitedMs: number; condition: string }> {
  await ctx.ensureReady(opts.signal)
  const timeoutMs = Math.max(
    MIN_WAIT_TIMEOUT_MS,
    Math.min(MAX_WAIT_TIMEOUT_MS, Math.round(opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)),
  )
  const startedAt = Date.now()
  if (!opts.text && !opts.selector && !opts.networkIdle) {
    await abortableDelay(timeoutMs, opts.signal)
    return { ok: true, waitedMs: Date.now() - startedAt, condition: `delay:${timeoutMs}ms` }
  }
  const idleTracker = { quietSince: 0 }
  /* oxlint-disable no-await-in-loop -- 轮询条件必须按时间片串行探测，避免无界并发评估脚本。 */
  while (Date.now() - startedAt <= timeoutMs) {
    opts.signal?.throwIfAborted()
    const satisfied = await probeWaitCondition(ctx, opts, idleTracker)
    if (satisfied !== null) {
      return { ok: true, waitedMs: Date.now() - startedAt, condition: satisfied }
    }
    const remaining = timeoutMs - (Date.now() - startedAt)
    if (remaining <= 0) break
    await abortableDelay(Math.min(WAIT_POLL_INTERVAL_MS, remaining), opts.signal)
  }
  /* oxlint-enable no-await-in-loop */
  throw new Error(`WAIT_TIMEOUT：在 ${timeoutMs}ms 内未满足等待条件`)
}
