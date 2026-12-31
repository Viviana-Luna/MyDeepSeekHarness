/**
 * 桌面 Computer Use 原生模块加载与跨平台键码适配层：
 * 运行在 Electron 主进程，惰性加载并缓存平台原生模块 `lib/main/computer-use.node`，
 * 将跨平台按键表达式编译为 macOS CoreGraphics 键码或 Windows VK 虚拟键码，并提供系统隐私授权页跳转。
 * 持有进程级原生模块引用缓存，无需显式释放。
 */
import { createRequire } from 'node:module'
import { shell } from 'electron'
import type { ComputerUseWindowInfo, LogicalRect } from './computer-use-policy.ts'

/** 原生无障碍树返回的可交互控件节点。 */
export interface NativeUiElement {
  readonly role: string
  readonly title: string
  readonly value: string
  readonly editable: boolean
  readonly pressable: boolean
  readonly bounds: LogicalRect
}

/** 原生独立窗口截帧（macOS ScreenCaptureKit / Windows PrintWindow+WIC）返回结构。 */
export interface NativeWindowCaptureResult {
  readonly png: Buffer
  readonly bounds: LogicalRect
}

/** macOS（`.m`）与 Windows（`.cc`）原生 N-API 模块统一导出的函数契约。 */
export interface ComputerUseNativeAddon {
  checkPermissions(): { accessibility: boolean; screenRecording: boolean; elevated?: boolean }
  requestPermissions(): { accessibility: boolean; screenRecording: boolean }
  listWindows(): ComputerUseWindowInfo[]
  focusWindow(pid: number, windowId?: number): boolean
  captureWindowPng?(windowId: number, maxLongEdge?: number): NativeWindowCaptureResult | null
  captureWindowPngAsync?(
    windowId: number,
    maxLongEdge?: number,
  ): Promise<NativeWindowCaptureResult | null>
  getUiTree?(pid: number, windowId?: number, maxNodes?: number): NativeUiElement[]
  getUiTreeAsync?(pid: number, windowId?: number, maxNodes?: number): Promise<NativeUiElement[]>
  axPressAt?(pid: number, x: number, y: number): boolean
  axPressAtAsync?(pid: number, x: number, y: number): Promise<boolean>
  axSetTextAt?(pid: number, x: number, y: number, text: string): boolean
  axSetTextAtAsync?(pid: number, x: number, y: number, text: string): Promise<boolean>
  getCursorPosition(): { x: number; y: number }
  mouseMove(x: number, y: number): boolean
  mouseClick(
    x: number,
    y: number,
    buttonCode: number,
    clickCount: number,
    modifierMask: number,
    targetPid?: number,
    targetWindowId?: number,
    restoreFocus?: boolean,
  ): boolean
  mouseClickAsync?(
    x: number,
    y: number,
    buttonCode: number,
    clickCount: number,
    modifierMask: number,
    targetPid?: number,
    targetWindowId?: number,
    restoreFocus?: boolean,
  ): Promise<boolean>
  mouseDrag(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    steps: number,
    targetPid?: number,
    targetWindowId?: number,
    restoreFocus?: boolean,
  ): boolean
  mouseDragAsync?(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    steps: number,
    targetPid?: number,
    targetWindowId?: number,
    restoreFocus?: boolean,
  ): Promise<boolean>
  mouseScroll(
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    targetPid?: number,
    targetWindowId?: number,
    activateIfOccluded?: boolean,
  ): boolean
  mouseScrollAsync?(
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    targetPid?: number,
    targetWindowId?: number,
    activateIfOccluded?: boolean,
  ): Promise<boolean>
  keyTap(keyCode: number, modifierMask: number, targetPid?: number, restoreFocus?: boolean): boolean
  keyTapAsync?(
    keyCode: number,
    modifierMask: number,
    targetPid?: number,
    restoreFocus?: boolean,
  ): Promise<boolean>
  typeText?(text: string, targetPid?: number, restoreFocus?: boolean): boolean
  releaseAllModifiers(): boolean
}

const MODIFIER_BITS: ReadonlyMap<string, number> = new Map([
  ['alt', 1],
  ['option', 1],
  ['ctrl', 2],
  ['control', 2],
  ['meta', 4],
  ['cmd', 4],
  ['command', 4],
  ['win', 4],
  ['super', 4],
  ['shift', 8],
])

// 使用 Map 存储键码表，天然隔离 Object.prototype 属性名（如 constructor / __proto__）。
const DARWIN_KEY_MAP: ReadonlyMap<string, number> = new Map([
  ['a', 0],
  ['s', 1],
  ['d', 2],
  ['f', 3],
  ['h', 4],
  ['g', 5],
  ['z', 6],
  ['x', 7],
  ['c', 8],
  ['v', 9],
  ['b', 11],
  ['q', 12],
  ['w', 13],
  ['e', 14],
  ['r', 15],
  ['y', 16],
  ['t', 17],
  ['1', 18],
  ['2', 19],
  ['3', 20],
  ['4', 21],
  ['6', 22],
  ['5', 23],
  ['=', 24],
  ['9', 25],
  ['7', 26],
  ['-', 27],
  ['8', 28],
  ['0', 29],
  [']', 30],
  ['o', 31],
  ['u', 32],
  ['[', 33],
  ['i', 34],
  ['p', 35],
  ['enter', 36],
  ['return', 36],
  ['l', 37],
  ['j', 38],
  ["'", 39],
  ['k', 40],
  [';', 41],
  ['\\', 42],
  [',', 43],
  ['/', 44],
  ['n', 45],
  ['m', 46],
  ['.', 47],
  ['tab', 48],
  ['space', 49],
  ['`', 50],
  ['backspace', 51],
  ['escape', 53],
  ['esc', 53],
  ['f5', 96],
  ['f6', 97],
  ['f7', 98],
  ['f3', 99],
  ['f8', 100],
  ['f9', 101],
  ['f11', 103],
  ['f10', 109],
  ['f12', 111],
  ['home', 115],
  ['pageup', 116],
  ['delete', 117],
  ['f4', 118],
  ['end', 119],
  ['f2', 120],
  ['pagedown', 121],
  ['f1', 122],
  ['arrowleft', 123],
  ['left', 123],
  ['arrowright', 124],
  ['right', 124],
  ['arrowdown', 125],
  ['down', 125],
  ['arrowup', 126],
  ['up', 126],
])

const WIN32_KEY_MAP: ReadonlyMap<string, number> = new Map([
  ['backspace', 0x08],
  ['tab', 0x09],
  ['enter', 0x0d],
  ['return', 0x0d],
  ['escape', 0x1b],
  ['esc', 0x1b],
  ['space', 0x20],
  ['pageup', 0x21],
  ['pagedown', 0x22],
  ['end', 0x23],
  ['home', 0x24],
  ['arrowleft', 0x25],
  ['left', 0x25],
  ['arrowup', 0x26],
  ['up', 0x26],
  ['arrowright', 0x27],
  ['right', 0x27],
  ['arrowdown', 0x28],
  ['down', 0x28],
  ['delete', 0x2e],
  ['f1', 0x70],
  ['f2', 0x71],
  ['f3', 0x72],
  ['f4', 0x73],
  ['f5', 0x74],
  ['f6', 0x75],
  ['f7', 0x76],
  ['f8', 0x77],
  ['f9', 0x78],
  ['f10', 0x79],
  ['f11', 0x7a],
  ['f12', 0x7b],
  [';', 0xba],
  ['=', 0xbb],
  [',', 0xbc],
  ['-', 0xbd],
  ['.', 0xbe],
  ['/', 0xbf],
  ['`', 0xc0],
  ['[', 0xdb],
  ['\\', 0xdc],
  [']', 0xdd],
  ["'", 0xde],
])

const DARWIN_PRIVACY_URIS: Readonly<Record<'accessibility' | 'screen-recording', string>> = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'screen-recording':
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
}

let cachedNativeAddon: ComputerUseNativeAddon | null | undefined

/**
 * 惰性加载平台原生模块 `../computer-use.node` 并缓存结果。
 * 在不支持的操作系统或尚未编译原生模块时静默返回 `null`，不阻断应用启动。
 */
export function loadComputerUseNativeAddon(): ComputerUseNativeAddon | null {
  if (cachedNativeAddon !== undefined) return cachedNativeAddon
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    cachedNativeAddon = null
    return null
  }
  try {
    const requireNative = createRequire(import.meta.url)
    cachedNativeAddon = requireNative('../computer-use.node') as ComputerUseNativeAddon
  } catch {
    cachedNativeAddon = null
  }
  return cachedNativeAddon
}

/** 将修饰键名称数组编码为原生模块约定的位掩码（Alt=1, Control=2, Meta=4, Shift=8）。 */
export function encodeModifierMask(modifiers: readonly string[]): number {
  let mask = 0
  for (const name of modifiers) {
    const bit = MODIFIER_BITS.get(name.trim().toLowerCase())
    if (bit !== undefined) mask |= bit
  }
  return mask
}

function splitKeyChord(rawKey: string): { mainKey: string; modifiers: string[] } {
  const cleaned = rawKey.trim()
  if (!cleaned) throw new Error('按键表达式不能为空')
  if (cleaned === '+') return { mainKey: '+', modifiers: [] }
  // 单独识别末尾 `++`（如 `Command++`），防止按 `+` 拆分时丢失主键 `+`。
  if (cleaned.endsWith('++')) {
    const modifiers = cleaned
      .slice(0, -2)
      .split('+')
      .map(part => part.trim())
      .filter(Boolean)
    return { mainKey: '+', modifiers }
  }
  const tokens = cleaned
    .split('+')
    .map(part => part.trim())
    .filter(Boolean)
  if (tokens.length === 0) throw new Error('按键表达式不能为空')
  return {
    mainKey: (tokens.at(-1) ?? '').toLowerCase(),
    modifiers: tokens.slice(0, -1),
  }
}

function lookupWin32KeyCode(key: string): number | undefined {
  if (key.length === 1 && /^[a-z0-9]$/u.test(key)) {
    return key.toUpperCase().charCodeAt(0)
  }
  return WIN32_KEY_MAP.get(key)
}

/**
 * 将按键表达式（如 `Command+V`、`Control+Shift+Z`、`Command++`、`Enter`）解析为目标平台虚拟键码与修饰掩码。
 * @throws 当前平台不支持系统级键盘模拟或按键名未收录时抛出中文错误。
 */
export function resolvePlatformKey(
  rawKey: string,
  extraModifiers: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): { keyCode: number; modifierMask: number } {
  const chord = splitKeyChord(rawKey)
  const isPlusKey = chord.mainKey === '+' || chord.mainKey === 'plus'
  const canonicalKey = isPlusKey ? '=' : chord.mainKey
  const allModifiers = [...extraModifiers, ...chord.modifiers, ...(isPlusKey ? ['shift'] : [])]
  const modifierMask = encodeModifierMask(allModifiers)

  if (platform === 'darwin') {
    const keyCode = DARWIN_KEY_MAP.get(canonicalKey)
    if (keyCode === undefined) throw new Error(`macOS 暂不支持该按键名称：${rawKey}`)
    return { keyCode, modifierMask }
  }
  if (platform === 'win32') {
    const keyCode = lookupWin32KeyCode(canonicalKey)
    if (keyCode === undefined) throw new Error(`Windows 暂不支持该按键名称：${rawKey}`)
    return { keyCode, modifierMask }
  }
  throw new Error('当前平台不支持系统级键盘模拟')
}

/**
 * 打开操作系统隐私授权设置页（macOS 辅助功能/屏幕录制或 Windows 隐私页）。
 * macOS 下会先尝试触发一次系统授权登记弹窗，再跳转至对应设置面板。
 */
export async function openSystemPermissionSettings(
  kind: 'accessibility' | 'screen-recording',
): Promise<boolean> {
  if (process.platform === 'darwin') {
    const addon = loadComputerUseNativeAddon()
    if (addon) {
      try {
        addon.requestPermissions()
      } catch {
        // 触发系统权限登记失败不影响后续直接打开系统设置页。
      }
    }
    await shell.openExternal(DARWIN_PRIVACY_URIS[kind])
    return true
  }
  if (process.platform === 'win32') {
    await shell.openExternal('ms-settings:privacy')
    return true
  }
  return false
}
