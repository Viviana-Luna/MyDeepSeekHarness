/**
 * 统一 CDP 输入派发与动作路由辅助：封装底层鼠标/键盘 CDP 命令序列，
 * 并将主进程收到的动作载荷按动作名映射到 `CdpPageEngine`。
 * 纯无状态分发模块，供内置与外置浏览器驱动及桌面操控参数解析共同复用。
 */
import { resolveCdpKey } from './cdp-diagnostics.ts'
import type { CdpPageEngine, CdpTransport } from './cdp-transport.ts'

const MOUSE_BUTTON_MASKS: Readonly<Record<'left' | 'right' | 'middle', number>> = {
  left: 1,
  right: 2,
  middle: 4,
}

const MIN_SNAPSHOT_BYTES = 1024
const MAX_SNAPSHOT_BYTES = 65_536

/** 通过 CDP `Input.dispatchMouseEvent` 依次发送移动、按下与抬起事件序列完成点击。 */
export async function dispatchCdpMouseClick(
  transport: CdpTransport,
  input: {
    x: number
    y: number
    button: 'left' | 'right' | 'middle'
    clickCount: number
    signal?: AbortSignal
  },
): Promise<void> {
  const buttons = MOUSE_BUTTON_MASKS[input.button]
  await transport.sendCommand(
    'Input.dispatchMouseEvent',
    { type: 'mouseMoved', x: input.x, y: input.y, button: 'none', buttons: 0 },
    input.signal,
  )
  // 多次连击必须按严格顺序串行投递按下与抬起，确保页面正确识别双击/三击手势。
  /* oxlint-disable no-await-in-loop */
  for (let click = 1; click <= input.clickCount; click += 1) {
    await transport.sendCommand(
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x: input.x,
        y: input.y,
        button: input.button,
        buttons,
        clickCount: click,
      },
      input.signal,
    )
    await transport.sendCommand(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x: input.x,
        y: input.y,
        button: input.button,
        buttons: 0,
        clickCount: click,
      },
      input.signal,
    )
  }
  /* oxlint-enable no-await-in-loop */
}

/** 通过 CDP `Input.dispatchKeyEvent` 发送单次按键按下与抬起事件，支持修饰键组合。 */
export async function dispatchCdpKeyPress(
  transport: CdpTransport,
  key: string,
  modifiers: readonly string[] = [],
  signal?: AbortSignal,
): Promise<void> {
  const { descriptor, modifierMask } = resolveCdpKey(key, modifiers)
  const common = {
    key: descriptor.key,
    code: descriptor.code,
    windowsVirtualKeyCode: descriptor.keyCode,
    nativeVirtualKeyCode: descriptor.keyCode,
    modifiers: modifierMask,
  }
  await transport.sendCommand(
    'Input.dispatchKeyEvent',
    {
      ...common,
      type: descriptor.text ? 'keyDown' : 'rawKeyDown',
      ...(descriptor.text ? { text: descriptor.text, unmodifiedText: descriptor.text } : {}),
    },
    signal,
  )
  await transport.sendCommand('Input.dispatchKeyEvent', { ...common, type: 'keyUp' }, signal)
}

/** 从载荷对象读取非空字符串字段；缺失或为空时返回 `undefined`。 */
export function readOptionalString(
  payload: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = payload[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** 从载荷对象读取有限数值字段；缺失、非数字或非有限数时返回 `undefined`。 */
export function readOptionalNumber(
  payload: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = payload[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readStringArray(payload: Record<string, unknown>, key: string): string[] {
  const raw = payload[key]
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
}

type ActionHandler = (
  engine: CdpPageEngine,
  payload: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<object> | object

const PAGE_ACTION_HANDLERS: ReadonlyMap<string, ActionHandler> = new Map<string, ActionHandler>([
  [
    'snapshot',
    (engine, payload, signal) => {
      const requested = readOptionalNumber(payload, 'maxBytes')
      const maxBytes =
        requested !== undefined
          ? Math.max(MIN_SNAPSHOT_BYTES, Math.min(MAX_SNAPSHOT_BYTES, Math.round(requested)))
          : undefined
      return engine.snapshot({ ...(maxBytes !== undefined ? { maxBytes } : {}), signal })
    },
  ],
  [
    'screenshot',
    (engine, payload, signal) => {
      const maxLongEdge = readOptionalNumber(payload, 'maxLongEdge')
      return engine.screenshot({
        fullPage: payload.fullPage === true,
        ...(maxLongEdge !== undefined && maxLongEdge > 0 ? { maxLongEdge } : {}),
        signal,
      })
    },
  ],
  [
    'click',
    (engine, payload, signal) => {
      const ref = readOptionalString(payload, 'ref')
      const snapshotId = readOptionalString(payload, 'snapshotId')
      const x = readOptionalNumber(payload, 'x')
      const y = readOptionalNumber(payload, 'y')
      const clickCount = readOptionalNumber(payload, 'clickCount')
      const button =
        payload.button === 'right' || payload.button === 'middle' ? payload.button : 'left'
      return engine.click({
        ...(ref ? { ref } : {}),
        ...(snapshotId ? { snapshotId } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        button,
        ...(clickCount !== undefined ? { clickCount } : {}),
        signal,
      })
    },
  ],
  [
    'type',
    (engine, payload, signal) => {
      const ref = readOptionalString(payload, 'ref')
      const snapshotId = readOptionalString(payload, 'snapshotId')
      return engine.type({
        ...(ref ? { ref } : {}),
        ...(snapshotId ? { snapshotId } : {}),
        text: typeof payload.text === 'string' ? payload.text : '',
        clear: payload.clear === true,
        submit: payload.submit === true,
        signal,
      })
    },
  ],
  [
    'pressKey',
    (engine, payload, signal) =>
      engine.pressKey({
        key: typeof payload.key === 'string' ? payload.key : '',
        modifiers: readStringArray(payload, 'modifiers'),
        signal,
      }),
  ],
  [
    'scroll',
    (engine, payload, signal) => {
      const ref = readOptionalString(payload, 'ref')
      const snapshotId = readOptionalString(payload, 'snapshotId')
      const x = readOptionalNumber(payload, 'x')
      const y = readOptionalNumber(payload, 'y')
      const deltaX = readOptionalNumber(payload, 'deltaX')
      const deltaY = readOptionalNumber(payload, 'deltaY')
      return engine.scroll({
        ...(ref ? { ref } : {}),
        ...(snapshotId ? { snapshotId } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(deltaX !== undefined ? { deltaX } : {}),
        ...(deltaY !== undefined ? { deltaY } : {}),
        signal,
      })
    },
  ],
  [
    'select',
    (engine, payload, signal) => {
      const ref = readOptionalString(payload, 'ref') ?? ''
      const snapshotId = readOptionalString(payload, 'snapshotId')
      const value = readOptionalString(payload, 'value')
      const label = readOptionalString(payload, 'label')
      return engine.select({
        ref,
        ...(snapshotId ? { snapshotId } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(label !== undefined ? { label } : {}),
        signal,
      })
    },
  ],
  [
    'wait',
    (engine, payload, signal) => {
      const timeoutMs = readOptionalNumber(payload, 'timeoutMs')
      const text = readOptionalString(payload, 'text')
      const selector = readOptionalString(payload, 'selector')
      return engine.wait({
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(text ? { text } : {}),
        ...(selector ? { selector } : {}),
        networkIdle: payload.networkIdle === true,
        signal,
      })
    },
  ],
  [
    'diagnostics',
    (engine, payload) => {
      const consoleLimit = readOptionalNumber(payload, 'consoleLimit')
      const networkLimit = readOptionalNumber(payload, 'networkLimit')
      return engine.diagnostics({
        ...(consoleLimit !== undefined ? { consoleLimit } : {}),
        ...(networkLimit !== undefined ? { networkLimit } : {}),
        clear: payload.clear === true,
      })
    },
  ],
])

/**
 * 将单个页面上的统一 CDP 动作分发至页面引擎，并在结果对象上附加当前 `tabId`。
 * @throws 遇到未注册的动作名时抛出中文错误。
 */
export async function dispatchCdpEngineAction(input: {
  engine: CdpPageEngine
  tabId: string
  action: string
  payload: Record<string, unknown>
  signal: AbortSignal
}): Promise<unknown> {
  const handler = PAGE_ACTION_HANDLERS.get(input.action)
  if (!handler) {
    throw new Error(`不支持的浏览器自动化动作：${input.action}`)
  }
  const outcome = await handler(input.engine, input.payload, input.signal)
  return { tabId: input.tabId, ...outcome }
}
